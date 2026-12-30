import crypto from "crypto";
import mongoose from "mongoose";
import BillboardBooking from "../models/BillboardBooking.js";
import User from "../models/User.js";
import { sendEmail } from "./email.service.js";
import { createNotification } from "./notification.service.js";
import { escapeHtml } from "../utils/registration.js";

/* =====================================================
   TOP-OF-PAGE BILLBOARD — paid adverts on public pages
   Plans, booking checks, payment, review and the daily
   life of a campaign. The pop-up ad (Ad model) is separate.
===================================================== */

const FRONTEND = () => process.env.FRONTEND_URL || "https://www.tictify.ng";
const DAY_MS = 24 * 60 * 60 * 1000;

/* Every benefit listed here is something the system does. */
const SHARED_BENEFITS = [
  "Billboard across the top of every public Tictify page: home, events, event pages, tickets, on phones and computers",
  "Your image shown large, with your headline, short message and a button to your link",
  "Private results page with times shown and clicks, updated as they happen",
  "Checked by our team before it goes live, with an email the moment it starts",
  "Final results emailed when your campaign ends",
  "Runs alongside the Tictify pop-up ad: it never replaces or blocks it",
];
const AUDIENCE_BENEFIT = {
  organizer: "Link straight to your Tictify event page so viewers can buy tickets in one tap",
  business: "Send viewers to your website, shop, Instagram or WhatsApp",
};
/* Airtime follows payment: every ₦25,000 paid is one share of the
   rotation, so ₦200,000 gets 8 shares and ₦50,000 gets 2. */
export const AIRTIME_UNIT = 25000;
export const airtimeShares = (amount) => Math.max(1, Math.round(Number(amount || 0) / AIRTIME_UNIT));

function airtimeLine(price) {
  const times = airtimeShares(price) / airtimeShares(50000);
  return times === 1
    ? "Shown in proportion to what you paid: the base airtime share"
    : `Shown in proportion to what you paid: ${times}× the airtime of a ₦50,000 booking`;
}

const TIER = {
  1: { leads: false, weeklyReport: false, changesAllowed: 0, extras: [] },
  2: { leads: false, weeklyReport: false, changesAllowed: 1, extras: ["One free change to your headline, message or link during the run"] },
  3: { leads: true, weeklyReport: true, changesAllowed: 2, extras: ["Top payment, so it leads the rotation: the first billboard visitors see when a page opens", "Results emailed to you every week", "Two free changes to your headline, message or link during the run"] },
};

function plan(audience, key, name, price, days, level) {
  const tier = TIER[level];
  return {
    key, name, price, days, weight: airtimeShares(price),
    leads: tier.leads, weeklyReport: tier.weeklyReport, changesAllowed: tier.changesAllowed,
    highlights: [`${days} days on the billboard`, airtimeLine(price), ...tier.extras, AUDIENCE_BENEFIT[audience]],
  };
}

export const BILLBOARD_PLANS = {
  organizer: {
    label: "Event organizers",
    shared: SHARED_BENEFITS,
    plans: [
      plan("organizer", "org-basic", "Basic", 75000, 7, 1),
      plan("organizer", "org-standard", "Standard", 125000, 14, 2),
      plan("organizer", "org-premium", "Premium", 200000, 30, 3),
    ],
  },
  business: {
    label: "Businesses & brands",
    shared: SHARED_BENEFITS,
    plans: [
      plan("business", "biz-starter", "Starter", 50000, 7, 1),
      plan("business", "biz-growth", "Growth", 100000, 14, 2),
      plan("business", "biz-premium", "Premium", 200000, 30, 3),
    ],
  },
};

/* What the advertiser's business does; required for businesses & brands */
export const INDUSTRIES = [
  "Events & entertainment", "Food & drink", "Fashion & beauty", "Retail & e-commerce", "Technology",
  "Banking & finance", "Telecoms", "Education", "Health & fitness", "Travel & hospitality",
  "Real estate", "Media & creative", "Automotive", "Non-profit", "Government", "Other",
];

/* CAC numbers: RC (company), BN (business name), IT (incorporated trustees),
   LP/LLP; digits only also accepted. Returns "" when empty, null when invalid. */
export function cacNumber(value) {
  const raw = String(value || "").toUpperCase().replace(/[\s.\-:]/g, "");
  if (!raw) return "";
  const m = raw.match(/^(RC|BN|IT|LLP|LP)?(\d{3,8})$/);
  return m ? `${m[1] || "RC"}${m[2]}` : null;
}

export const CTA_LABELS = ["Get tickets", "Learn more", "Shop now", "Book now", "Visit website", "Chat on WhatsApp"];

export function findPlan(audience, key) {
  return BILLBOARD_PLANS[audience]?.plans.find((p) => p.key === key) || null;
}

/* ---------- checks ---------- */
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const text = (v, max) => String(v ?? "").replace(/\s+/g, " ").trim().slice(0, max);

export function safeLink(value) {
  const raw = String(value || "").trim();
  if (!raw) return "";
  if (raw.startsWith("/") && !raw.startsWith("//")) return raw.slice(0, 300);
  try {
    const url = new URL(/^[a-z][a-z0-9+.-]*:/i.test(raw) ? raw : `https://${raw}`);
    return ["http:", "https:"].includes(url.protocol) && url.hostname.includes(".") ? url.toString().slice(0, 500) : "";
  } catch {
    return "";
  }
}

function optionalDate(value) {
  if (!value) return null;
  const d = new Date(value);
  return Number.isNaN(d.getTime()) ? undefined : d;
}

/* Reads the booking form. Returns { data, errors }. */
export function readBookingForm(body = {}, now = new Date()) {
  const errors = [];
  const audience = body.audience === "business" ? "business" : body.audience === "organizer" ? "organizer" : "";
  if (!audience) errors.push("Choose who the advert is for");
  const chosen = audience ? findPlan(audience, String(body.plan || "")) : null;
  if (audience && !chosen) errors.push("Choose a plan");

  const contact = {
    name: text(body.name, 80),
    email: text(body.email, 120).toLowerCase(),
    phone: String(body.phone || "").replace(/[^\d+]/g, "").slice(0, 20),
    company: text(body.company, 80),
  };
  if (contact.name.length < 2) errors.push("Enter your name");
  if (!EMAIL_RE.test(contact.email)) errors.push("Enter a valid email address");
  if (contact.phone.replace(/\D/g, "").length < 7) errors.push("Enter a phone or WhatsApp number");
  if (contact.company.length < 2) errors.push(audience === "organizer" ? "Enter your organizer or brand name" : "Enter your business or brand name");

  // Company details (outside brands): website, industry, CAC number, billing address
  const websiteRaw = text(body.website, 300);
  contact.website = websiteRaw ? safeLink(websiteRaw) : "";
  if (websiteRaw && (!contact.website || contact.website.startsWith("/"))) { errors.push("Enter a valid company website, like mybrand.ng"); contact.website = ""; }
  contact.industry = INDUSTRIES.includes(body.industry) ? body.industry : "";
  if (body.industry && !contact.industry) errors.push("Choose an industry from the list");
  if (audience === "business" && !contact.industry) errors.push("Choose your industry");
  const rc = cacNumber(body.rcNumber);
  if (rc === null) errors.push("The CAC number should look like RC 1234567 or BN 1234567");
  contact.rcNumber = rc || "";
  contact.address = text(body.address, 200);

  const creative = {
    headline: text(body.headline, 60),
    message: text(body.message, 110),
    ctaLabel: CTA_LABELS.includes(body.ctaLabel) ? body.ctaLabel : audience === "organizer" ? "Get tickets" : "Learn more",
    linkUrl: safeLink(body.linkUrl),
  };
  if (creative.headline.length < 3) errors.push("Write a headline (at least 3 characters)");
  if (!creative.linkUrl) errors.push("Add the link people should visit (your event page or website)");

  const eventDetails = { name: "", date: null, venue: "" };
  if (audience === "organizer") {
    eventDetails.name = text(body.eventName, 120);
    eventDetails.venue = text(body.eventVenue, 160);
    const d = optionalDate(body.eventDate);
    if (d === undefined) errors.push("Event date is not a valid date");
    else eventDetails.date = d;
    if (eventDetails.name.length < 2) errors.push("Enter the event name");
  }

  const preferredStart = optionalDate(body.preferredStart);
  if (preferredStart === undefined) errors.push("Start date is not a valid date");
  else if (preferredStart) {
    const today = new Date(now); today.setHours(0, 0, 0, 0);
    if (preferredStart < today) errors.push("Start date can't be in the past");
    if (preferredStart.getTime() > now.getTime() + 90 * DAY_MS) errors.push("Start date must be within the next 90 days");
  }

  const agreed = body.agree === true || body.agree === "true" || body.agree === "on";
  if (!agreed) errors.push("Please accept the advertising terms");

  return {
    errors,
    data: chosen && {
      audience,
      plan: {
        key: chosen.key, name: chosen.name, price: chosen.price, days: chosen.days, weight: chosen.weight,
        leads: chosen.leads, weeklyReport: chosen.weeklyReport, changesAllowed: chosen.changesAllowed,
      },
      amount: chosen.price,
      contact,
      creative,
      eventDetails,
      notes: text(body.notes, 600),
      preferredStart: preferredStart || null,
    },
  };
}

/* ---------- private link ---------- */
export const newReference = () => `TFAD-${crypto.randomBytes(8).toString("hex").toUpperCase()}`;
export const newAccessToken = () => crypto.randomBytes(24).toString("base64url");
export const hashToken = (t) => crypto.createHash("sha256").update(String(t || "")).digest("hex");

export function tokenMatches(booking, token) {
  if (!booking?.accessTokenHash || !token) return false;
  const a = Buffer.from(booking.accessTokenHash, "hex");
  const b = Buffer.from(hashToken(token), "hex");
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

export const bookingLink = (reference, token) =>
  `${FRONTEND()}/advertise/booking/${encodeURIComponent(reference)}${token ? `?t=${encodeURIComponent(token)}` : ""}`;

/* ---------- state ---------- */
export function isLive(b, now = new Date()) {
  return b?.status === "APPROVED" && !b.paused && b.startsAt && b.endsAt && b.startsAt <= now && now < b.endsAt;
}

export function statusLabel(b, now = new Date()) {
  switch (b?.status) {
    case "PENDING_PAYMENT": return "Waiting for payment";
    case "PAID": return "Paid, in review";
    case "UNDERPAID": return "Payment incomplete";
    case "REJECTED": return "Not approved";
    case "ENDED": return "Finished";
    case "APPROVED":
      if (b.paused) return "Paused";
      if (b.startsAt && b.startsAt > now) return "Scheduled";
      if (b.endsAt && b.endsAt <= now) return "Finished";
      return "Live";
    default: return b?.status || "";
  }
}

/* When an approved run starts and ends: never before now, the
   preferred date if it's later, a full `days` either way. */
export function scheduleFor(booking, requestedStart, now = new Date()) {
  const wanted = requestedStart || booking.preferredStart || now;
  const start = new Date(Math.max(now.getTime(), new Date(wanted).getTime()));
  return { startsAt: start, endsAt: new Date(start.getTime() + booking.plan.days * DAY_MS) };
}

/* What the billboard on public pages receives */
export function publicCard(b) {
  return {
    id: String(b._id),
    headline: b.creative?.headline || "",
    message: b.creative?.message || "",
    ctaLabel: b.creative?.ctaLabel || "Learn more",
    linkUrl: b.creative?.linkUrl || "",
    imageUrl: b.creative?.imageUrl || "",
    brand: b.contact?.company || "",
    // share of the rotation comes from what was actually charged
    weight: airtimeShares(b.amount || b.plan?.price),
    leads: Boolean(b.plan?.leads),
  };
}

/* What the advertiser's private page receives */
export function advertiserView(b, now = new Date()) {
  return {
    reference: b.reference,
    status: b.status,
    statusLabel: statusLabel(b, now),
    live: isLive(b, now),
    audience: b.audience,
    plan: { name: b.plan.name, days: b.plan.days, price: b.plan.price, changesAllowed: b.plan.changesAllowed || 0 },
    amount: b.amount,
    company: b.contact?.company || "",
    contactEmail: b.contact?.email || "",
    // For the payment receipt (only the advertiser's own link token reaches this)
    contact: {
      name: b.contact?.name || "", email: b.contact?.email || "", phone: b.contact?.phone || "", company: b.contact?.company || "",
      website: b.contact?.website || "", industry: b.contact?.industry || "", rcNumber: b.contact?.rcNumber || "", address: b.contact?.address || "",
    },
    payment: { amountKobo: b.payment?.amountKobo || 0, currency: b.payment?.currency || "", channel: b.payment?.channel || "", transactionId: b.payment?.transactionId || "" },
    creative: b.creative,
    preferredStart: b.preferredStart,
    paidAt: b.paidAt,
    startsAt: b.startsAt,
    endsAt: b.endsAt,
    paused: Boolean(b.paused),
    rejectedReason: b.status === "REJECTED" ? b.rejectedReason : "",
    refundStatus: b.refund?.status || "",
    changesUsed: b.changesUsed || 0,
    impressions: b.impressions || 0,
    clicks: b.clicks || 0,
    createdAt: b.createdAt,
  };
}

/* ---------- emails ---------- */
const naira = (n) => `₦${Number(n || 0).toLocaleString("en-NG")}`;
const day = (d) => (d ? new Date(d).toLocaleString("en-NG", { dateStyle: "medium", timeStyle: "short", timeZone: "Africa/Lagos" }) : "—");

function shell(title, body, link, linkLabel = "Open your advert page") {
  return `<div style="font-family:Arial,sans-serif;max-width:600px;margin:0 auto;padding:28px;background:#f6f2fb;border-radius:16px;color:#160f22">
    <p style="margin:0 0 6px;font-size:12px;letter-spacing:2px;color:#6320ae;font-weight:700">TICTIFY BILLBOARD</p>
    <h2 style="margin:0 0 16px">${escapeHtml(title)}</h2>
    ${body}
    ${link ? `<p style="margin:22px 0"><a href="${escapeHtml(link)}" style="background:#6320ae;color:#fff;padding:12px 20px;border-radius:10px;text-decoration:none;font-weight:700">${escapeHtml(linkLabel)}</a></p>` : ""}
    <p style="font-size:12px;color:#6b6080">Questions? Reply to tictify@gmail.com and quote your reference.</p>
  </div>`;
}

const statsHtml = (b) => {
  const rate = b.impressions ? ((b.clicks / b.impressions) * 100).toFixed(1) : "0.0";
  return `<table style="width:100%;border-collapse:collapse;background:#fff;border-radius:12px;margin:12px 0">
    <tr><td style="padding:12px">Times shown</td><td style="padding:12px;text-align:right;font-weight:700">${Number(b.impressions || 0).toLocaleString("en-NG")}</td></tr>
    <tr><td style="padding:12px">Clicks</td><td style="padding:12px;text-align:right;font-weight:700">${Number(b.clicks || 0).toLocaleString("en-NG")}</td></tr>
    <tr><td style="padding:12px">Click rate</td><td style="padding:12px;text-align:right;font-weight:700">${rate}%</td></tr>
  </table>`;
};

export function emailAdvertiser(b, kind, extra = {}) {
  const link = bookingLink(b.reference, extra.token);
  const ref = `<p>Reference: <strong>${escapeHtml(b.reference)}</strong></p>`;
  const plans = `<p>${escapeHtml(b.plan.name)} plan · ${b.plan.days} days · ${naira(b.amount)}</p>`;
  const messages = {
    paid: [`Payment received: ${b.reference}`, "We've received your payment",
      `${plans}${ref}<p>Our team will check your advert, usually within one working day. You'll get an email the moment it goes live. Your ${b.plan.days} days start when it goes live, not before.</p><p>Keep this email: the button below is your private advert page with live results.</p>`],
    approved: [`Your billboard is approved`, "Your advert is approved",
      `${ref}<p>It runs from <strong>${day(b.startsAt)}</strong> to <strong>${day(b.endsAt)}</strong>. We'll email you when it starts.</p>`],
    live: [`Your billboard is live`, "Your advert is live on Tictify",
      `${ref}<p>It now appears at the top of every public Tictify page until <strong>${day(b.endsAt)}</strong>.</p>`],
    weekly: [`Weekly results: ${b.creative.headline}`, "Your weekly results",
      `${ref}${statsHtml(b)}<p>Runs until ${day(b.endsAt)}.</p>`],
    ended: [`Final results: ${b.creative.headline}`, "Your campaign has finished",
      `${ref}<p>${day(b.startsAt)} → ${day(b.endsAt)}</p>${statsHtml(b)}<p>Thank you for advertising with Tictify. Book again any time at ${escapeHtml(FRONTEND())}/advertise.</p>`],
    rejected: [`About your Tictify advert ${b.reference}`, "We couldn't approve your advert",
      `${ref}<p>${escapeHtml(b.rejectedReason || "It doesn't meet our advertising terms.")}</p><p>${b.refund?.status && b.refund.status !== "failed" ? "Your payment is being refunded to the card or account you paid with. Paystack refunds can take up to 10 working days to show." : "We'll contact you about your refund."}</p>`],
  };
  const [subject, title, body] = messages[kind];
  return sendEmail({ to: b.contact.email, subject, html: shell(title, body, link) })
    .catch((e) => ({ success: false, error: e.message }));
}

export async function noticeAdmins(subject, message) {
  try {
    const admins = await User.find({ role: "admin" }).select("_id email").lean();
    const html = shell(subject, `<p>${escapeHtml(message)}</p>`, `${FRONTEND()}/admin/billboard`, "Review in admin");
    await Promise.allSettled(admins.flatMap((a) => [
      a.email ? sendEmail({ to: a.email, subject, html }) : null,
      createNotification({ recipientId: a._id, type: "SYSTEM", title: subject.slice(0, 120), message: message.slice(0, 500), href: "/admin/billboard" }),
    ].filter(Boolean)));
  } catch (err) {
    console.error("BILLBOARD ADMIN NOTICE FAILED:", err?.message || err);
  }
}

/* ---------- payment ---------- */
/* Called by the Paystack callback and the webhook. Safe to call twice:
   only the first call moves the booking to PAID and sends emails. */
export async function markBookingPaid(reference, tx = {}) {
  const booking = await BillboardBooking.findOne({ reference });
  if (!booking) return { ok: false, reason: "not-found" };
  if (!["PENDING_PAYMENT", "UNDERPAID"].includes(booking.status)) return { ok: true, already: true, booking };

  const amountKobo = Number(tx.amountKobo || 0);
  const currency = String(tx.currency || "NGN").toUpperCase();
  const payment = {
    amountKobo, currency, channel: String(tx.channel || ""), transactionId: String(tx.transactionId || ""),
  };
  if (currency !== "NGN" || amountKobo < booking.amount * 100) {
    await BillboardBooking.updateOne({ _id: booking._id }, { $set: { status: "UNDERPAID", payment } });
    noticeAdmins("Billboard payment is short", `${reference}: Paystack reported ${currency} ${(amountKobo / 100).toLocaleString("en-NG")} for a ${naira(booking.amount)} plan. Check Paystack before approving.`);
    return { ok: false, reason: "amount" };
  }

  const updated = await BillboardBooking.findOneAndUpdate(
    { _id: booking._id, status: { $in: ["PENDING_PAYMENT", "UNDERPAID"] } },
    { $set: { status: "PAID", payment, paidAt: tx.paidAt ? new Date(tx.paidAt) : new Date() } },
    { new: true },
  );
  if (!updated) return { ok: true, already: true, booking };

  emailAdvertiser(updated, "paid");
  noticeAdmins(
    `New billboard booking: ${updated.contact.company}`,
    `${updated.plan.name} (${updated.audience === "organizer" ? "event organizer" : "business"}) · ${naira(updated.amount)} paid · "${updated.creative.headline}". Review it before it goes live.`,
  );
  return { ok: true, booking: updated };
}

const PAYSTACK = "https://api.paystack.co";
const paystackHeaders = () => ({ Authorization: `Bearer ${process.env.PAYSTACK_SECRET_KEY}`, "Content-Type": "application/json" });

export async function verifyWithPaystack(reference) {
  const r = await fetch(`${PAYSTACK}/transaction/verify/${encodeURIComponent(reference)}`, { headers: paystackHeaders() });
  const v = await r.json().catch(() => ({}));
  const d = v?.data || {};
  return {
    paid: Boolean(v.status && d.status === "success"),
    amountKobo: Number(d.amount || 0), currency: d.currency || "NGN", channel: d.channel || "",
    transactionId: d.id ?? "", paidAt: d.paid_at || d.paidAt || null,
  };
}

export async function requestRefund(reference) {
  try {
    const r = await fetch(`${PAYSTACK}/refund`, { method: "POST", headers: paystackHeaders(), body: JSON.stringify({ transaction: reference }) });
    const v = await r.json().catch(() => ({}));
    if (!r.ok || !v.status) return { status: "failed", message: v.message || `Paystack ${r.status}` };
    return { status: String(v.data?.status || "pending").toLowerCase(), message: v.message || "" };
  } catch (err) {
    return { status: "failed", message: err.message };
  }
}

/* ---------- campaign life (runs on a timer) ---------- */
export async function runBillboardSweep(now = new Date()) {
  if (mongoose.connection.readyState !== 1) return { skipped: true };
  const result = { started: 0, ended: 0, weekly: 0 };

  // Scheduled runs that have now started
  const starting = await BillboardBooking.find({ status: "APPROVED", paused: false, liveEmailSentAt: null, startsAt: { $lte: now }, endsAt: { $gt: now } }).limit(50);
  for (const b of starting) {
    const claimed = await BillboardBooking.updateOne({ _id: b._id, liveEmailSentAt: null }, { $set: { liveEmailSentAt: now } });
    if (claimed.modifiedCount) { emailAdvertiser(b, "live"); result.started += 1; }
  }

  // Finished runs: close them and send the final results once
  const ending = await BillboardBooking.find({ status: "APPROVED", paused: false, endsAt: { $lte: now } }).limit(50);
  for (const b of ending) {
    const closed = await BillboardBooking.findOneAndUpdate(
      { _id: b._id, status: "APPROVED", paused: false },
      { $set: { status: "ENDED", finalReportSentAt: now } },
      { new: true },
    );
    if (closed) { emailAdvertiser(closed, "ended"); result.ended += 1; }
  }

  // Weekly results for plans that include them
  const weekAgo = new Date(now.getTime() - 7 * DAY_MS);
  const due = await BillboardBooking.find({
    status: "APPROVED", "plan.weeklyReport": true, startsAt: { $lte: weekAgo }, endsAt: { $gt: now },
    $or: [{ lastReportAt: null }, { lastReportAt: { $lte: weekAgo } }],
  }).limit(50);
  for (const b of due) {
    const claimed = await BillboardBooking.updateOne(
      { _id: b._id, $or: [{ lastReportAt: null }, { lastReportAt: { $lte: weekAgo } }] },
      { $set: { lastReportAt: now } },
    );
    if (claimed.modifiedCount) { emailAdvertiser(b, "weekly"); result.weekly += 1; }
  }
  return result;
}
