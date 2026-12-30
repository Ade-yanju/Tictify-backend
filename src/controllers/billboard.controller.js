import mongoose from "mongoose";
import BillboardBooking from "../models/BillboardBooking.js";
import { cloudinaryConfigured } from "../config/cloudinary.js";
import { singleImage, uploadSafeImage } from "../utils/imageUpload.js";
import { invalidateRevenueCache } from "../services/paystackRevenue.service.js";
import { advertRevenueReport, lagosDay } from "../services/advertRevenue.service.js";
import {
  BILLBOARD_PLANS, CTA_LABELS, INDUSTRIES, readBookingForm, newReference, newAccessToken, hashToken, tokenMatches,
  bookingLink, markBookingPaid, verifyWithPaystack, requestRefund, scheduleFor, publicCard, advertiserView,
  statusLabel, isLive, emailAdvertiser, safeLink,
} from "../services/billboard.service.js";

const FRONTEND = () => process.env.FRONTEND_URL || "https://www.tictify.ng";
const BACKEND = () => process.env.BACKEND_URL || "https://tictify-backend.onrender.com";

/* Optional image; real JPEG/PNG/WebP/GIF only (see utils/imageUpload.js) */
export const billboardImageUpload = singleImage("image");

/* GET /api/billboard/plans */
export const getPlans = (req, res) => {
  res.set("Cache-Control", "public, max-age=300");
  return res.json({ audiences: BILLBOARD_PLANS, ctaLabels: CTA_LABELS, industries: INDUSTRIES });
};

/* POST /api/billboard/bookings (multipart: fields + optional image) */
export const createBooking = async (req, res) => {
  const { data, errors } = readBookingForm(req.body);
  if (errors.length) return res.status(400).json({ message: errors.join(". "), errors });
  if (!process.env.PAYSTACK_SECRET_KEY) return res.status(503).json({ message: "Payments are not available right now. Please try again later." });

  try {
    if (req.file) {
      if (!cloudinaryConfigured) return res.status(503).json({ message: "Image uploads are not available right now. Remove the image or try later." });
      try {
        data.creative.imageUrl = await uploadSafeImage(req.file.buffer, "tictify/billboard");
      } catch (err) {
        console.error("BILLBOARD IMAGE UPLOAD ERROR:", err.message);
        return res.status(502).json({ message: "We couldn't upload your image. Please try again." });
      }
    }

    const reference = newReference();
    const token = newAccessToken();
    const booking = await BillboardBooking.create({ ...data, reference, accessTokenHash: hashToken(token) });

    const init = await fetch("https://api.paystack.co/transaction/initialize", {
      method: "POST",
      headers: { Authorization: `Bearer ${process.env.PAYSTACK_SECRET_KEY}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        email: booking.contact.email,
        amount: booking.amount * 100,
        currency: "NGN",
        reference,
        callback_url: `${BACKEND()}/api/billboard/callback`,
        metadata: { purpose: "billboard_ad", bookingId: String(booking._id), plan: booking.plan.key },
      }),
    });
    const paystack = await init.json().catch(() => ({}));
    if (!paystack.status || !paystack.data?.authorization_url) {
      console.error("BILLBOARD PAYSTACK INIT FAILED:", paystack.message);
      return res.status(502).json({ message: "We couldn't start the payment. Please try again." });
    }

    return res.status(201).json({
      reference,
      token,
      paymentUrl: paystack.data.authorization_url,
      bookingUrl: bookingLink(reference, token),
    });
  } catch (err) {
    console.error("BILLBOARD BOOKING ERROR:", err);
    return res.status(500).json({ message: "We couldn't save your booking. Please try again." });
  }
};

/* GET /api/billboard/callback?reference= — Paystack sends the browser here */
export const paystackCallback = async (req, res) => {
  const reference = String(req.query.reference || req.query.trxref || "");
  const page = `${FRONTEND()}/advertise/booking/${encodeURIComponent(reference)}`;
  if (!/^TFAD-[A-F0-9]{16}$/.test(reference)) return res.redirect(`${FRONTEND()}/advertise`);
  try {
    const tx = await verifyWithPaystack(reference);
    if (tx.paid) {
      await markBookingPaid(reference, tx);
      invalidateRevenueCache();
      return res.redirect(`${page}?paid=1`);
    }
    return res.redirect(`${page}?paid=0`);
  } catch (err) {
    console.error("BILLBOARD CALLBACK ERROR:", err.message);
    return res.redirect(`${page}?paid=check`);
  }
};

/* GET /api/billboard/bookings/:reference?t= — the advertiser's private page */
export const getBooking = async (req, res) => {
  const reference = String(req.params.reference || "");
  const token = String(req.query.t || req.get("x-booking-token") || "");
  try {
    const booking = await BillboardBooking.findOne({ reference }).lean();
    if (!booking || !tokenMatches(booking, token)) return res.status(404).json({ message: "We couldn't find that advert. Open the link from your email." });

    // Paid but the callback never arrived (closed tab, in-app browser): ask Paystack once
    if (booking.status === "PENDING_PAYMENT" && process.env.PAYSTACK_SECRET_KEY && Date.now() - new Date(booking.createdAt) < 7 * 24 * 3600 * 1000) {
      const tx = await verifyWithPaystack(reference).catch(() => null);
      if (tx?.paid) {
        const marked = await markBookingPaid(reference, tx);
        if (marked.booking) return res.json({ booking: advertiserView(marked.booking.toObject ? marked.booking.toObject() : marked.booking) });
      }
    }
    return res.json({ booking: advertiserView(booking) });
  } catch (err) {
    console.error("BILLBOARD GET ERROR:", err);
    return res.status(500).json({ message: "Couldn't load your advert" });
  }
};

/* GET /api/billboard/live — the cards the public billboard rotates */
export const getLive = async (req, res) => {
  try {
    const now = new Date();
    const rows = await BillboardBooking.find({ status: "APPROVED", paused: false, startsAt: { $lte: now }, endsAt: { $gt: now } })
      .select("creative contact.company amount plan.price plan.leads")
      .sort({ amount: -1, startsAt: 1 })
      .limit(30)
      .lean();
    res.set("Cache-Control", "public, max-age=60");
    return res.json({ ads: rows.map(publicCard) });
  } catch (err) {
    console.error("BILLBOARD LIVE ERROR:", err.message);
    return res.json({ ads: [] });
  }
};

/* POST /api/billboard/track { views: {id: n}, clicks: {id: n} } — batched counters */
export const track = async (req, res) => {
  try {
    const body = typeof req.body === "string" ? JSON.parse(req.body || "{}") : req.body || {};
    const ops = [];
    for (const [field, key] of [["impressions", "views"], ["clicks", "clicks"]]) {
      const entries = Object.entries(body[key] || {}).slice(0, 40);
      for (const [id, raw] of entries) {
        const n = Math.min(Math.max(Math.floor(Number(raw) || 0), 0), field === "clicks" ? 5 : 30);
        if (n && mongoose.isValidObjectId(id)) {
          ops.push({ updateOne: { filter: { _id: id, status: "APPROVED", paused: false }, update: { $inc: { [field]: n } } } });
        }
      }
    }
    if (ops.length) await BillboardBooking.bulkWrite(ops, { ordered: false });
  } catch (err) {
    console.error("BILLBOARD TRACK ERROR:", err.message);
  }
  return res.status(204).end();
};

/* ================= ADMIN ================= */
const STATUSES = ["PENDING_PAYMENT", "PAID", "APPROVED", "ENDED", "REJECTED", "UNDERPAID"];

function adminRow(b, now = new Date()) {
  return {
    _id: b._id, reference: b.reference, status: b.status, statusLabel: statusLabel(b, now), live: isLive(b, now),
    audience: b.audience, plan: b.plan, amount: b.amount, contact: b.contact, eventDetails: b.eventDetails,
    notes: b.notes, creative: b.creative, preferredStart: b.preferredStart, paidAt: b.paidAt, payment: b.payment,
    startsAt: b.startsAt, endsAt: b.endsAt, paused: b.paused, approvedAt: b.approvedAt, rejectedReason: b.rejectedReason,
    refund: b.refund, changesUsed: b.changesUsed, impressions: b.impressions, clicks: b.clicks, createdAt: b.createdAt,
  };
}

/* GET /api/admin/billboard?status=&page=&perPage= */
export const adminList = async (req, res) => {
  try {
    const page = Math.max(1, Number.parseInt(req.query.page, 10) || 1);
    const perPage = Math.min(50, Math.max(1, Number.parseInt(req.query.perPage, 10) || 10));
    const view = String(req.query.status || "review");
    const now = new Date();
    const filters = {
      review: { status: { $in: ["PAID", "UNDERPAID"] } },
      live: { status: "APPROVED", paused: false, startsAt: { $lte: now }, endsAt: { $gt: now } },
      scheduled: { status: "APPROVED", $or: [{ startsAt: { $gt: now } }, { paused: true }] },
      ended: { status: "ENDED" },
      rejected: { status: "REJECTED" },
      unpaid: { status: "PENDING_PAYMENT" },
      all: {},
    };
    const filter = filters[view] || filters.review;
    const [rows, total, counts] = await Promise.all([
      BillboardBooking.find(filter).sort({ paidAt: -1, createdAt: -1 }).skip((page - 1) * perPage).limit(perPage).lean(),
      BillboardBooking.countDocuments(filter),
      Promise.all(Object.entries(filters).filter(([k]) => k !== "all").map(async ([k, f]) => [k, await BillboardBooking.countDocuments(f)])),
    ]);
    const revenue = await BillboardBooking.aggregate([
      { $match: { status: { $in: ["PAID", "APPROVED", "ENDED"] } } },
      { $group: { _id: null, total: { $sum: "$amount" }, count: { $sum: 1 } } },
    ]);
    return res.json({
      bookings: rows.map((b) => adminRow(b, now)),
      counts: Object.fromEntries(counts),
      revenue: { total: revenue[0]?.total || 0, count: revenue[0]?.count || 0 },
      meta: { total, page, perPage, pageCount: Math.ceil(total / perPage) },
      statuses: STATUSES,
    });
  } catch (err) {
    console.error("ADMIN BILLBOARD LIST ERROR:", err);
    return res.status(500).json({ message: "Unable to load billboard bookings" });
  }
};

/* GET /api/admin/billboard/revenue?from=YYYY-MM-DD&to=YYYY-MM-DD
   Advert money received, from what Paystack confirmed on each booking.
   Dates are Lagos days; "to" is included. Both are optional. */
export const adminRevenue = async (req, res) => {
  try {
    const from = req.query.from ? lagosDay(req.query.from) : null;
    const to = req.query.to ? lagosDay(req.query.to, true) : null;
    if ((req.query.from && !from) || (req.query.to && !to)) return res.status(400).json({ message: "Dates must look like 2026-12-31" });
    if (from && to && from >= to) return res.status(400).json({ message: "The start date must be before the end date" });

    const [bookings, unpaid] = await Promise.all([
      BillboardBooking.find({ "payment.amountKobo": { $gt: 0 } })
        .select("reference status audience plan amount contact.company payment paidAt refund impressions clicks createdAt updatedAt")
        .lean(),
      BillboardBooking.aggregate([
        { $match: { status: "PENDING_PAYMENT", ...(from || to ? { createdAt: { ...(from ? { $gte: from } : {}), ...(to ? { $lt: to } : {}) } } : {}) } },
        { $group: { _id: null, count: { $sum: 1 }, value: { $sum: "$amount" } } },
      ]),
    ]);
    res.set("Cache-Control", "no-store");
    return res.json(advertRevenueReport(bookings, { from, to, unpaid: { count: unpaid[0]?.count || 0, value: unpaid[0]?.value || 0 } }));
  } catch (err) {
    console.error("ADMIN ADVERT REVENUE ERROR:", err);
    return res.status(500).json({ message: "Unable to load advert revenue" });
  }
};

async function loadForAdmin(req, res) {
  if (!mongoose.isValidObjectId(req.params.id)) { res.status(404).json({ message: "Booking not found" }); return null; }
  const booking = await BillboardBooking.findById(req.params.id);
  if (!booking) { res.status(404).json({ message: "Booking not found" }); return null; }
  return booking;
}

/* POST /api/admin/billboard/:id/approve { startsAt? } */
export const adminApprove = async (req, res) => {
  try {
    const booking = await loadForAdmin(req, res);
    if (!booking) return undefined;
    if (booking.status !== "PAID") return res.status(409).json({ message: `Only paid bookings in review can be approved (this one is ${statusLabel(booking).toLowerCase()})` });
    let requested = null;
    if (req.body?.startsAt) {
      requested = new Date(req.body.startsAt);
      if (Number.isNaN(requested.getTime())) return res.status(400).json({ message: "Start date is not valid" });
    }
    const now = new Date();
    const { startsAt, endsAt } = scheduleFor(booking, requested, now);
    const startsNow = startsAt.getTime() <= now.getTime() + 60 * 1000;
    const updated = await BillboardBooking.findOneAndUpdate(
      { _id: booking._id, status: "PAID" },
      { $set: { status: "APPROVED", startsAt, endsAt, approvedAt: now, approvedBy: req.user?._id || req.user?.id, paused: false, ...(startsNow ? { liveEmailSentAt: now } : {}) } },
      { new: true },
    );
    if (!updated) return res.status(409).json({ message: "This booking changed. Reload and try again." });
    emailAdvertiser(updated, startsNow ? "live" : "approved");
    return res.json({ booking: adminRow(updated.toObject()) });
  } catch (err) {
    console.error("ADMIN BILLBOARD APPROVE ERROR:", err);
    return res.status(500).json({ message: "Unable to approve" });
  }
};

/* POST /api/admin/billboard/:id/reject { reason, refund } */
export const adminReject = async (req, res) => {
  try {
    const booking = await loadForAdmin(req, res);
    if (!booking) return undefined;
    if (!["PAID", "UNDERPAID", "APPROVED"].includes(booking.status)) return res.status(409).json({ message: "This booking can't be rejected now" });
    if (booking.status === "APPROVED" && booking.startsAt && booking.startsAt <= new Date()) {
      return res.status(409).json({ message: "This advert has already started. Pause it instead, and refund in Paystack if needed." });
    }
    const reason = String(req.body?.reason || "").trim().slice(0, 400);
    if (reason.length < 5) return res.status(400).json({ message: "Write the reason the advertiser will see" });

    const refund = req.body?.refund
      ? { ...(await requestRefund(booking.reference)), requestedAt: new Date() }
      : { status: "manual", message: "Refund handled outside Tictify", requestedAt: new Date() };
    const updated = await BillboardBooking.findOneAndUpdate(
      { _id: booking._id, status: booking.status },
      { $set: { status: "REJECTED", rejectedAt: new Date(), rejectedReason: reason, refund } },
      { new: true },
    );
    if (!updated) return res.status(409).json({ message: "This booking changed. Reload and try again." });
    emailAdvertiser(updated, "rejected");
    return res.json({ booking: adminRow(updated.toObject()), refund });
  } catch (err) {
    console.error("ADMIN BILLBOARD REJECT ERROR:", err);
    return res.status(500).json({ message: "Unable to reject" });
  }
};

/* PATCH /api/admin/billboard/:id { paused?, headline?, message?, ctaLabel?, linkUrl?, countChange? } */
export const adminUpdate = async (req, res) => {
  try {
    const booking = await loadForAdmin(req, res);
    if (!booking) return undefined;
    const body = req.body || {};
    const now = new Date();
    const set = {};
    const inc = {};

    if (typeof body.paused === "boolean" && body.paused !== booking.paused) {
      if (booking.status !== "APPROVED") return res.status(409).json({ message: "Only approved adverts can be paused" });
      if (body.paused) {
        Object.assign(set, { paused: true, pausedAt: now });
      } else {
        // Give back the paused time so the advertiser still gets every day they paid for
        const pausedFor = booking.pausedAt ? Math.max(0, now - booking.pausedAt) : 0;
        Object.assign(set, { paused: false, pausedAt: null, endsAt: new Date(booking.endsAt.getTime() + pausedFor) });
      }
    }

    const creative = {};
    if (body.headline !== undefined) creative.headline = String(body.headline).replace(/\s+/g, " ").trim().slice(0, 60);
    if (body.message !== undefined) creative.message = String(body.message).replace(/\s+/g, " ").trim().slice(0, 110);
    if (body.ctaLabel !== undefined && CTA_LABELS.includes(body.ctaLabel)) creative.ctaLabel = body.ctaLabel;
    if (body.linkUrl !== undefined) {
      creative.linkUrl = safeLink(body.linkUrl);
      if (!creative.linkUrl) return res.status(400).json({ message: "Link must be a web address or a Tictify page" });
    }
    if (creative.headline !== undefined && creative.headline.length < 3) return res.status(400).json({ message: "Headline is too short" });
    for (const [k, v] of Object.entries(creative)) set[`creative.${k}`] = v;
    if (Object.keys(creative).length && body.countChange) inc.changesUsed = 1;

    if (!Object.keys(set).length) return res.status(400).json({ message: "Nothing to change" });
    const updated = await BillboardBooking.findByIdAndUpdate(booking._id, { $set: set, ...(Object.keys(inc).length ? { $inc: inc } : {}) }, { new: true });
    return res.json({ booking: adminRow(updated.toObject()) });
  } catch (err) {
    console.error("ADMIN BILLBOARD UPDATE ERROR:", err);
    return res.status(500).json({ message: "Unable to update" });
  }
};

/* POST /api/admin/billboard/:id/recheck — ask Paystack again (unpaid / short bookings) */
export const adminRecheckPayment = async (req, res) => {
  try {
    const booking = await loadForAdmin(req, res);
    if (!booking) return undefined;
    if (!["PENDING_PAYMENT", "UNDERPAID"].includes(booking.status)) return res.json({ booking: adminRow(booking.toObject()), message: "Already paid" });
    const tx = await verifyWithPaystack(booking.reference);
    if (!tx.paid) return res.json({ booking: adminRow(booking.toObject()), message: "Paystack has no successful payment for this booking" });
    const result = await markBookingPaid(booking.reference, tx);
    invalidateRevenueCache();
    const fresh = await BillboardBooking.findById(booking._id).lean();
    return res.json({ booking: adminRow(fresh), message: result.ok ? "Payment confirmed" : "Paystack amount is lower than the plan price" });
  } catch (err) {
    console.error("ADMIN BILLBOARD RECHECK ERROR:", err);
    return res.status(500).json({ message: "Unable to check Paystack" });
  }
};
