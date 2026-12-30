import crypto from "crypto";
import User from "../models/User.js";
import Withdrawal from "../models/Withdrawal.js";
import WhatsAppSession from "../models/WhatsAppSession.js";
import { sendEmail } from "./email.service.js";
import { sendCodeTemplate, sendText } from "./whatsapp.service.js";
import { normalizeWhatsApp } from "../utils/phone.js";

/* =====================================================
   WITHDRAWAL CONFIRMATION CODES — email AND WhatsApp

   Every code goes to the account email and, when the organizer has a
   VERIFIED WhatsApp number, to WhatsApp as well, so one failing channel
   (e.g. email out of quota) never blocks a payout.

   Only a verified number receives codes. "Verified" means the number was
   linked through the bot with a code sent to the account email, so it
   proves control of both the email and the handset. A number typed on
   the website is never trusted with codes (changing it there clears the
   verified stamp — see auth.controller updateProfile).

   WhatsApp delivery, in order:
     1. the approved authentication template (works any time), if set up;
     2. a normal chat message, only when the organizer messaged the bot in
        the last 23 hours (Meta drops free-form messages outside 24h);
     3. otherwise the organizer can send CODE to the bot, which replies
        with a fresh code (allowed because they messaged first).
===================================================== */

export const CODE_TTL_MS = 10 * 60 * 1000;
export const MAX_CODE_RESENDS = 3;
const CHANNEL_TIMEOUT_MS = 15_000;
const CHAT_WINDOW_MS = 23 * 60 * 60 * 1000;

export function newCode() {
  return String(crypto.randomInt(100000, 1000000));
}

export function hashCode(code) {
  return crypto.createHash("sha256").update(String(code)).digest("hex");
}

/* The number codes may go to, or null if the account has no verified one */
export function verifiedWhatsApp(user) {
  if (!user?.whatsappVerifiedAt) return null;
  return normalizeWhatsApp(user.whatsapp) || null;
}

export function maskEmail(email) {
  return String(email || "").replace(/^(..).*(@.*)$/, "$1•••$2");
}

export function maskPhone(phone) {
  const digits = String(phone || "").replace(/\D/g, "");
  return digits ? `····${digits.slice(-4)}` : "";
}

function withTimeout(promise, fallback) {
  let timer;
  return Promise.race([
    promise.finally(() => clearTimeout(timer)),
    new Promise((resolve) => {
      timer = setTimeout(() => resolve(fallback), CHANNEL_TIMEOUT_MS);
      timer.unref?.();
    }),
  ]);
}

export function codeEmailHtml({ code, netAmount, bankDetails = {}, usedBefore }) {
  const last4 = String(bankDetails.accountNumber || "").slice(-4);
  return `
    <div style="font-family:sans-serif;max-width:600px;margin:auto;padding:30px;background:#f9fafb;border-radius:16px;">
      <h2 style="color:#1a1a1a;margin-top:0;">Confirm your withdrawal</h2>
      <p style="color:#555;line-height:1.7;">You (or someone using your account) requested a payout:</p>
      <div style="background:#fff;padding:18px 22px;border-radius:12px;border-left:4px solid #E8C96A;margin:16px 0;">
        <p style="margin:4px 0;"><strong>You receive:</strong> ₦${Number(netAmount || 0).toLocaleString()} <span style="color:#888;">(₦50 stamp duty + ₦50 platform fee)</span></p>
        <p style="margin:4px 0;"><strong>To:</strong> ${bankDetails.bankName || "Bank"} ····${last4} (${bankDetails.accountName || ""})</p>
      </div>
      ${usedBefore ? "" : `<p style="color:#B00020;font-weight:bold;">⚠️ This bank account has never been used on your Tictify account before.</p>`}
      <div style="text-align:center;background:#fff;padding:18px;border-radius:12px;margin:16px 0;">
        <p style="margin:0 0 6px;color:#888;font-size:12px;">YOUR CONFIRMATION CODE (expires in 10 minutes)</p>
        <p style="margin:0;font-size:32px;font-weight:800;letter-spacing:8px;color:#1a1a1a;">${code}</p>
      </div>
      <p style="color:#B00020;font-size:13px;line-height:1.7;"><strong>Didn't request this?</strong> Do NOT share this code. Change your password immediately (Forgot password on the login page) and contact tictify@gmail.com — no money leaves your wallet without this code.</p>
    </div>
  `;
}

export function codeChatText({ code, netAmount, bankDetails = {}, usedBefore }) {
  const last4 = String(bankDetails.accountNumber || "").slice(-4);
  return (
    `🔐 *Tictify withdrawal code: ${code}*\n\n` +
    `You receive ₦${Number(netAmount || 0).toLocaleString()} in ${bankDetails.bankName || "your bank"} ····${last4}` +
    `${bankDetails.accountName ? ` (${bankDetails.accountName})` : ""}.\n` +
    `${usedBefore ? "" : "⚠️ This bank account has never been used on your account before.\n"}` +
    `The code expires in 10 minutes.\n\n` +
    `*Never share this code.* Tictify staff will never ask for it. ` +
    `Didn't request this? Change your password now.`
  );
}

/* Template first; chat message only inside Meta's 24-hour window */
export async function sendCodeOnWhatsApp(phone, code, text) {
  const template = await sendCodeTemplate(phone, code);
  if (template.success) return { sent: true, via: "template" };

  const session = await WhatsAppSession.findOne({ phone }).select("updatedAt").lean();
  const recent = session?.updatedAt && Date.now() - new Date(session.updatedAt).getTime() < CHAT_WINDOW_MS;
  if (!recent) return { sent: false, reason: "no recent chat and no template" };

  const chat = await sendText(phone, text);
  return chat.success ? { sent: true, via: "chat" } : { sent: false, reason: chat.message || "chat send failed" };
}

/* Sends one code on every channel the account has, at the same time */
export async function deliverWithdrawalCode({ user, code, withdrawal, usedBefore }) {
  const details = { code, netAmount: withdrawal.netAmount, bankDetails: withdrawal.bankDetails, usedBefore };
  const phone = verifiedWhatsApp(user);

  const [email, whatsapp] = await Promise.all([
    user?.email
      ? withTimeout(
          sendEmail({
            to: user.email,
            subject: `Confirm your withdrawal — code ${code}`,
            html: codeEmailHtml(details),
            priority: true, // may use the daily emails kept for withdrawal codes
          }).then((r) => r?.success !== false).catch(() => false),
          false,
        )
      : Promise.resolve(false),
    phone
      ? withTimeout(
          sendCodeOnWhatsApp(phone, code, codeChatText(details)).then((r) => r.sent).catch(() => false),
          false,
        )
      : Promise.resolve(false),
  ]);

  if (!email && !whatsapp) {
    console.error(`WITHDRAWAL CODE NOT DELIVERED: withdrawal ${withdrawal._id} (whatsapp linked: ${Boolean(phone)})`);
  }
  return {
    email,
    whatsapp,
    whatsappLinked: Boolean(phone),
    emailMasked: maskEmail(user?.email),
    phoneMasked: maskPhone(phone),
  };
}

/* What to tell the organizer about where the code went */
export function deliveryMessage(d) {
  if (d.email && d.whatsapp) {
    return `We sent a 6-digit code to your email (${d.emailMasked}) and WhatsApp (${d.phoneMasked}). Enter it to release the payout.`;
  }
  if (d.whatsapp) {
    return `We sent your 6-digit code to WhatsApp (${d.phoneMasked}). Email is unavailable right now. Enter the code to release the payout.`;
  }
  if (d.email) {
    return d.whatsappLinked
      ? `We sent a 6-digit code to ${d.emailMasked}. No email? Send CODE to Tictify on WhatsApp from ${d.phoneMasked} and we'll reply with it.`
      : `We sent a 6-digit code to ${d.emailMasked}. Enter it to release the payout.`;
  }
  return d.whatsappLinked
    ? `We couldn't deliver your code automatically. Send CODE to Tictify on WhatsApp from ${d.phoneMasked} and we'll reply with it straight away.`
    : `We couldn't email your code right now. Try "Resend code" in a few minutes, or link your WhatsApp in the Tictify bot to receive codes there.`;
}

/* Puts a fresh code on a withdrawal that is still waiting for one.
   Returns { ok, code?, withdrawal?, status?, message? }. */
export async function refreshWithdrawalCode({ organizerId, withdrawalId }) {
  const filter = { organizer: organizerId, status: "AWAITING_OTP" };
  if (withdrawalId) filter._id = withdrawalId;
  const withdrawal = await Withdrawal.findOne(filter).sort({ createdAt: -1 }).select("+otpExpires");
  if (!withdrawal) {
    return { ok: false, status: 404, message: "No withdrawal is waiting for a code. Start a new withdrawal." };
  }
  if ((withdrawal.otpResends || 0) >= MAX_CODE_RESENDS) {
    return { ok: false, status: 429, message: "Too many codes for this withdrawal. Start a new withdrawal." };
  }

  const code = newCode();
  const updated = await Withdrawal.findOneAndUpdate(
    { _id: withdrawal._id, status: "AWAITING_OTP", otpResends: { $lt: MAX_CODE_RESENDS } },
    {
      $set: { otpHash: hashCode(code), otpExpires: new Date(Date.now() + CODE_TTL_MS), otpAttempts: 0 },
      $inc: { otpResends: 1 },
    },
    { new: true },
  ).select("+otpExpires");
  if (!updated) {
    return { ok: false, status: 409, message: "That withdrawal changed. Please start again." };
  }
  return { ok: true, code, withdrawal: updated };
}

/* "CODE" sent to the bot: reply with a fresh code, but only to the
   organizer's verified number. Returns the text to send back. */
export async function codeReplyForWhatsApp(phone) {
  const normalized = normalizeWhatsApp(phone);
  const user = normalized
    ? await User.findOne({
        whatsapp: normalized,
        whatsappVerifiedAt: { $ne: null },
        isActive: true,
      }).select("_id")
    : null;
  if (!user) {
    return (
      "🔐 Withdrawal codes are only sent to the WhatsApp number linked to your Tictify account.\n\n" +
      "To link this number, type *menu* and choose the organizer option."
    );
  }

  const result = await refreshWithdrawalCode({ organizerId: user._id });
  if (!result.ok) return `🔐 ${result.message}`;

  const usedBefore = await Withdrawal.exists({
    organizer: user._id,
    _id: { $ne: result.withdrawal._id },
    status: { $in: ["PENDING", "PROCESSING", "APPROVED", "SUCCESS", "PAID"] },
    "bankDetails.accountNumber": result.withdrawal.bankDetails?.accountNumber,
  });
  console.warn(`WITHDRAWAL CODE: issued on WhatsApp for withdrawal ${result.withdrawal._id}`);
  return codeChatText({
    code: result.code,
    netAmount: result.withdrawal.netAmount,
    bankDetails: result.withdrawal.bankDetails,
    usedBefore: Boolean(usedBefore),
  });
}
