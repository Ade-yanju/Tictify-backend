import mongoose from "mongoose";
import EmailUsage from "../models/EmailUsage.js";

/* =====================================================
   DAILY EMAIL ALLOWANCE WITH A WITHDRAWAL RESERVE
   Free email plans stop sending after a fixed number of
   emails a day. Ordinary mail (tickets, receipts, notices)
   may use a provider only up to (daily limit − reserve).
   The last WITHDRAWAL_EMAIL_RESERVE sends (default 10) are
   kept for priority mail: withdrawal codes and the code
   that links an organizer's WhatsApp.

   The reserve applies only to providers whose daily limit
   is known: from EMAIL_DAILY_LIMITS ("smtp=300,mailjet=200")
   or the published free-plan limits below.
===================================================== */

const DEFAULT_RESERVE = 10;

/* Published free-plan daily limits:
   - Brevo free plan: 300 emails a day (Brevo help centre)
   - Mailjet free plan: 200 emails a day (Mailjet pricing) */
function knownLimit(key) {
  if (key === "smtp" && /brevo|sendinblue/i.test(process.env.SMTP_HOST || "")) return 300;
  if (key === "mailjet") return 200;
  return null;
}

export function withdrawalReserve() {
  const raw = process.env.WITHDRAWAL_EMAIL_RESERVE;
  if (raw === undefined || raw === "") return DEFAULT_RESERVE;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : DEFAULT_RESERVE;
}

export function dailyLimit(key) {
  const list = String(process.env.EMAIL_DAILY_LIMITS || "");
  for (const part of list.split(",")) {
    const [k, v] = part.split(/[=:]/).map((s) => s && s.trim().toLowerCase());
    if (k === key) {
      const n = Number(v);
      if (Number.isFinite(n) && n > 0) return Math.floor(n);
      if (v === "none" || v === "0") return null; // explicitly unlimited
    }
  }
  return knownLimit(key);
}

export function dayKey(date = new Date()) {
  const timeZone = process.env.EMAIL_QUOTA_TIMEZONE || "UTC";
  try {
    return new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" }).format(date);
  } catch {
    return date.toISOString().slice(0, 10);
  }
}

const dbReady = () => mongoose.connection.readyState === 1;

const withTimeout = (promise, ms) =>
  Promise.race([promise, new Promise((_, reject) => setTimeout(() => reject(new Error("quota check timed out")), ms))]);

/* Takes one send from today's allowance for this provider.
   { ok:false } means ordinary mail must skip this provider.
   When the count can't be checked (no limit known, database
   down or slow) the email goes out: never block on the counter. */
export async function claimSlot(providerKey, { priority = false } = {}) {
  const limit = dailyLimit(providerKey);
  if (!limit || !dbReady()) return { ok: true, counted: false };

  const reserve = Math.min(withdrawalReserve(), limit);
  const cap = priority ? limit : limit - reserve;
  if (cap <= 0) return { ok: false, limit, cap, reserve };

  const day = dayKey();
  try {
    const doc = await withTimeout(
      EmailUsage.findOneAndUpdate(
        { day, provider: providerKey, count: { $lt: cap } },
        { $inc: { count: 1 } },
        { upsert: true, new: true, setDefaultsOnInsert: true },
      ),
      3000,
    );
    return { ok: true, counted: true, day, count: doc?.count, limit, cap };
  } catch (err) {
    // Duplicate key = today's row exists but is already at the cap
    if (err?.code === 11000) return { ok: false, limit, cap, reserve };
    console.error(`Email quota check failed for ${providerKey} (sending anyway):`, err.message);
    return { ok: true, counted: false };
  }
}

/* Gives a send back when the provider didn't actually send it */
export async function releaseSlot(providerKey, day) {
  if (!day || !dbReady()) return;
  try {
    await EmailUsage.updateOne({ day, provider: providerKey, count: { $gt: 0 } }, { $inc: { count: -1 } });
  } catch (err) {
    console.error(`Email quota release failed for ${providerKey}:`, err.message);
  }
}
