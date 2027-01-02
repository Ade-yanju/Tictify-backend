import mongoose from "mongoose";
import { safeImageUrl } from "../utils/imageUpload.js";
import Event from "../models/Event.js";
import Payment from "../models/Payment.js";
import { computeAvailability, hideCounts, publicAvailability } from "../utils/availability.js";
import { buildEventSlug, findEventByIdOrSlug } from "../utils/resolveEvent.js";
import { reconcileEventSold } from "../services/soldReconcile.service.js";
import { sanitizeQuestions } from "../utils/registration.js";

/* =====================================================
   SALES WINDOW — the single source of truth for "can
   this event still sell a ticket?".

   Defaults to endDate: sales run until the event ENDS,
   which is what the event page has always promised and
   what lets organizers sell at the door. Organizers can
   close sales earlier by setting salesEndAt.

   NOTE: this governs SELLING only. The event lifecycle
   (LIVE → ENDED) stays keyed to endDate.
===================================================== */
export function salesCloseAt(event) {
  return event.salesEndAt || event.endDate;
}

/* Shared validation for a proposed salesEndAt against the event's
   end time. Returns an error message, or null when valid. */
function validateSalesEndAt(salesEndAt, endDate, now = new Date()) {
  const when = new Date(salesEndAt);
  if (isNaN(when.getTime())) {
    return "Invalid ticket sales close time";
  }
  if (when > new Date(endDate)) {
    return "Ticket sales must close by the time the event ends";
  }
  if (when <= now) {
    return "Ticket sales must close in the future";
  }
  return null;
}

/* Guest-registration & guest-management settings shared by create and
   update. Only keys present in the body are touched. Returns an error
   message, or null when everything applied. */
function applyGuestSettings(target, body = {}) {
  const has = (key) => Object.prototype.hasOwnProperty.call(body, key);
  if (has("registrationQuestions")) {
    const { questions, error } = sanitizeQuestions(body.registrationQuestions);
    if (error) return error;
    target.registrationQuestions = questions;
  }
  if (has("ticketEmailMessage")) {
    target.ticketEmailMessage = String(body.ticketEmailMessage || "").trim().slice(0, 2000);
  }
  if (has("allowReentry")) target.allowReentry = Boolean(body.allowReentry);
  if (has("oneTicketPerEmail")) target.oneTicketPerEmail = Boolean(body.oneTicketPerEmail);
  if (has("inviteAllocations") && body.inviteAllocations && typeof body.inviteAllocations === "object") {
    const current = target.inviteAllocations || {};
    const next = {
      invite: Number(current.invite) || 0,
      complimentary: Number(current.complimentary) || 0,
      partner: Number(current.partner) || 0,
    };
    for (const key of ["invite", "complimentary", "partner"]) {
      if (body.inviteAllocations[key] != null) {
        const n = parseInt(body.inviteAllocations[key], 10);
        if (!Number.isInteger(n) || n < 0 || n > 100000) return "Allocations must be whole numbers (0 = no limit)";
        next[key] = n;
      }
    }
    target.inviteAllocations = next;
  }
  return null;
}

/* Fields that must never reach public event pages. */
const PRIVATE_EVENT_FIELDS = ["inviteAllocations", "ticketEmailMessage"];

/* ================= CREATE EVENT ================= */

export const createEvent = async (req, res) => {
  try {
    const {
      title,
      description,
      location,
      date, // start time
      endDate, // end time
      salesEndAt, // when ticket sales stop (defaults to endDate)
      capacity,
      ticketTypes,
      status = "DRAFT",
      banner,
      installmentsEnabled = false,
      installmentMinimumPercent = 30,
      installmentDueAt,
    } = req.body;

    if (!req.user) {
      return res.status(401).json({ message: "Unauthorized" });
    }

    if (!title?.trim() || !description?.trim() || !location?.trim()) {
      return res.status(400).json({
        message: "Event title, description, and location are required",
      });
    }

    if (!banner) {
      return res.status(400).json({ message: "Event banner is required" });
    }
    const safeBanner = safeImageUrl(banner, { allowPath: true });
    if (!safeBanner) {
      return res.status(400).json({ message: "The banner must be an uploaded image (an https link)" });
    }

    if (!date || !endDate || isNaN(new Date(date)) || isNaN(new Date(endDate))) {
      return res
        .status(400)
        .json({ message: "Enter valid event start and end times" });
    }

    if (new Date(endDate) <= new Date(date)) {
      return res
        .status(400)
        .json({ message: "Event end time must be after start time" });
    }

    const allowInstallments = Boolean(installmentsEnabled) &&
      ticketTypes?.some((t) => Number(t?.price) > 0);
    const minimumPercent = Math.min(90, Math.max(10, parseInt(installmentMinimumPercent) || 30));
    let installmentDeadline = null;
    if (allowInstallments) {
      installmentDeadline = installmentDueAt
        ? new Date(installmentDueAt)
        : new Date(new Date(date).getTime() - 24 * 60 * 60 * 1000);
      if (isNaN(installmentDeadline.getTime()) || installmentDeadline <= new Date()) {
        return res.status(400).json({ message: "Installment deadline must be in the future" });
      }
      if (installmentDeadline > new Date(date)) {
        return res.status(400).json({ message: "Installment deadline must be before the event starts" });
      }
    }

    /* Sales window — absent means "sell until the event ends" */
    let salesClose = new Date(endDate);
    if (salesEndAt != null && salesEndAt !== "") {
      const err = validateSalesEndAt(salesEndAt, endDate);
      if (err) return res.status(400).json({ message: err });
      salesClose = new Date(salesEndAt);
    }

    /* The slug needs the _id, so mint the _id first and write the
       document once — no save-then-patch-then-save round trip. */
    const _id = new mongoose.Types.ObjectId();

    const guestSettings = {};
    const guestSettingsError = applyGuestSettings(guestSettings, req.body);
    if (guestSettingsError) return res.status(400).json({ message: guestSettingsError });

    if (!Array.isArray(ticketTypes) || ticketTypes.length === 0) {
      return res.status(400).json({ message: "At least one ticket type is required" });
    }

    if (ticketTypes.some((t) => !t?.name?.trim() || !Number.isFinite(Number(t.quantity)) || Number(t.quantity) <= 0 || !Number.isFinite(Number(t.price)) || Number(t.price) < 0)) {
      return res.status(400).json({ message: "Each ticket needs a valid name, positive quantity, and non-negative price" });
    }

    /* Keep older clients/templates compatible with the current category enum. */
    const categoryAliases = {
      Music: "Concert",
      Conference: "Workshop",
      Lifestyle: "Nightlife",
    };

    const event = await Event.create({
      _id,
      slug: buildEventSlug(title, _id),
      organizer: req.user._id,
      title,
      description,
      location,
      date: new Date(date),
      endDate: new Date(endDate),
      salesEndAt: salesClose,
      capacity,
      ticketTypes: ticketTypes.map((t) => ({
        ...t,
        sold: 0,
        reserved: 0,
      })),
      reservedTickets: 0,
      status,
      banner: safeBanner,
      category: categoryAliases[req.body.category] || req.body.category || "Other",
      city: String(req.body.city || "").trim(),
      bannerFit: req.body.bannerFit === "contain" ? "contain" : "cover",
      affiliatesEnabled: Boolean(req.body.affiliatesEnabled),
      affiliatePercent: Math.min(50, Math.max(1, parseInt(req.body.affiliatePercent) || 15)),
      hideSoldCount: Boolean(req.body.hideSoldCount),
      installmentsEnabled: allowInstallments,
      installmentMinimumPercent: minimumPercent,
      installmentDueAt: installmentDeadline,
      ...guestSettings,
    });

    // 🔔 New LIVE event → push alert to subscribed guests (fire-and-forget)
    if (event.status === "LIVE") {
      import("../services/push.service.js")
        .then(({ notifyNewEvent }) => notifyNewEvent(event))
        .catch((err) => console.error("Push notify failed:", err.message));
    }

    res.status(201).json(event);
  } catch (err) {
    console.error("CREATE EVENT ERROR:", err);
    if (err.name === "ValidationError") {
      return res.status(400).json({ message: "Please check the event details and try again" });
    }
    res.status(500).json({ message: "Failed to create event" });
  }
};

/* Start a new draft from an organizer's previous event. */
export const duplicateEvent = async (req, res) => {
  try {
    const source = await Event.findOne({ _id: req.params.id, organizer: req.user._id }).lean();
    if (!source) return res.status(404).json({ message: "Event not found" });
    const id = new mongoose.Types.ObjectId();
    const start = new Date(Date.now() + 86400000); const end = new Date(Date.now() + 90000000);
    const event = await Event.create({ ...source, _id: id, slug: buildEventSlug(`${source.title} Copy`, id), title: `${source.title} Copy`, status: "DRAFT", date: start, endDate: end, salesEndAt: end, installmentsEnabled: false, installmentDueAt: undefined, reservedTickets: 0, coHosts: [], ticketTypes: (source.ticketTypes || []).map(t => ({ ...t, sold: 0, reserved: 0 })) });
    res.status(201).json(event);
  } catch (err) { console.error("DUPLICATE EVENT ERROR:", err); res.status(500).json({ message: "Could not duplicate event" }); }
};

/* ================= ORGANIZER EVENTS ================= */
export const getOrganizerEvents = async (req, res) => {
  try {
    const now = new Date();

    // 🔥 Auto-end expired events for THIS organizer
    await Event.updateMany(
      {
        organizer: req.user._id,
        status: "LIVE",
        endDate: { $lte: now },
      },
      { status: "ENDED" },
    );

    const events = await Event.find({
      $or: [
        { organizer: req.user._id },
        { coHosts: { $elemMatch: { organizer: req.user._id, status: "ACCEPTED" } } },
      ],
    }).sort("-createdAt");

    /* Low-traffic, accuracy-critical page: recount each event's tiers
       against its SUCCESS payments before reporting availability, so
       an organizer never plans around a drifted counter. A recount
       failure must not take the whole listing down. */
    await Promise.all(
      events.map((event) =>
        reconcileEventSold(event).catch((err) =>
          console.error("ORGANIZER RECONCILE:", err?.message || err),
        ),
      ),
    );

    /* Organizers get the full per-tier breakdown on the listing —
       additive, every existing field is preserved (incl. slug). */
    res.json(
      events.map((event) => ({
        ...event.toObject(),
        organizerRole: String(event.organizer) === String(req.user._id) ? "OWNER" : "CO_HOST",
        coHosts: undefined,
        availability: computeAvailability(event),
      })),
    );
  } catch (err) {
    console.error("GET ORGANIZER EVENTS ERROR:", err);
    res.status(500).json({ message: "Unable to load events" });
  }
};

/* ================= PUBLIC EVENTS ================= */
export const getPublicEvents = async (_, res) => {
  try {
    const now = new Date();

    /**
     * 1️⃣ FORCE DATABASE CONSISTENCY
     * Any event past endDate is ENDED — permanently
     */
    await Event.updateMany(
      {
        endDate: { $lte: now },
        /* a cancelled event stays cancelled after its date */
        status: { $nin: ["ENDED", "CANCELLED"] },
      },
      { status: "ENDED" },
    );

    /**
     * 2️⃣ ONLY FETCH VALID EVENTS
     * ❌ ENDED EVENTS NEVER COME BACK
     */
    const events = await Event.find({
      status: "LIVE",
      endDate: { $gt: now },
    }).populate("organizer", "name avatar").sort("date");

    /**
     * 3️⃣ REMOVE SOLD-OUT EVENTS
     */
    const availableEvents = events.filter((event) => !computeAvailability(event).soldOut);

    /* Cards show availability inline — attach sold/remaining here so the
       list never needs an N+1 fetch per event. Additive: every existing
       field is preserved. */
    res.json(
      availableEvents.map((event) => {
        const a = computeAvailability(event);
        const publicEvent = event.toObject();
        for (const field of PRIVATE_EVENT_FIELDS) delete publicEvent[field];
        if (event.hideSoldCount) {
          // The organizer hides counts: no sold / remaining numbers at all.
          const pa = publicAvailability(event, a);
          return { ...hideCounts(publicEvent), coHosts: undefined, lowStock: pa.tiers.some((t) => t.lowStock) && pa.tiers.every((t) => t.soldOut || t.lowStock) };
        }
        return { ...publicEvent, coHosts: undefined, sold: a.totalSold, reserved: a.totalReserved, remaining: a.remaining };
      }),
    );
  } catch (err) {
    console.error("GET PUBLIC EVENTS ERROR:", err);
    res.status(500).json({ message: "Unable to load events" });
  }
};

/* ================= SINGLE EVENT ================= */
export const getEventById = async (req, res) => {
  try {
    const now = new Date();

    /* Accepts the pretty slug, a stale slug, or the raw ObjectId every
       link shared before slugs existed still carries. */
    const event = await findEventByIdOrSlug(req.params.id);
    if (event) await event.populate("organizer", "name avatar");
    if (!event) {
      return res.status(404).json({ message: "Event not found" });
    }

    // 🔥 Auto-end if expired
    if (event.status === "LIVE" && now >= event.endDate) {
      event.status = "ENDED";
      await event.save();
    }

    const availability = computeAvailability(event);
    const closeAt = salesCloseAt(event);

    const publicEvent = hideCounts(event.toObject());
    for (const field of PRIVATE_EVENT_FIELDS) delete publicEvent[field];

    res.json({
      ...publicEvent,
      coHosts: undefined,
      isSoldOut: availability.soldOut,
      /* Matches createPaymentSession's guard exactly — the page never
         promises a sale the checkout will refuse. */
      isSelling: event.status === "LIVE" && now < closeAt && !availability.soldOut,
      salesEndAt: closeAt,
      salesClosed: now >= closeAt,
      /* Sold/remaining per tier AND for the event, computed with the
         exact same arithmetic createPaymentSession uses to refuse a
         purchase — so the page can never promise what checkout denies.
         Without numbers when the organizer hides sold counts. */
      availability: publicAvailability(event, availability),
    });
  } catch (err) {
    console.error("GET EVENT ERROR:", err);
    res.status(500).json({ message: "Unable to load event" });
  }
};

/* ================= STATUS ================= */
export const publishEvent = async (req, res) => {
  try {
    const now = new Date();

    const event = await findEventByIdOrSlug(req.params.id);
    if (!event) {
      return res.status(404).json({ message: "Event not found" });
    }

    // ❌ Cannot publish expired event
    if (now >= event.endDate) {
      event.status = "ENDED";
      await event.save();
      return res
        .status(400)
        .json({ message: "Cannot publish an event that has ended" });
    }

    event.status = "LIVE";
    await event.save();

    res.json({ message: "Event published" });
  } catch (err) {
    console.error("PUBLISH EVENT ERROR:", err);
    res.status(500).json({ message: "Unable to publish event" });
  }
};

export const endEvent = async (req, res) => {
  try {
    const event = await findEventByIdOrSlug(req.params.id);
    /* Only the event's own organizer can end it */
    if (!event || String(event.organizer) !== String(req.user?._id)) {
      return res.status(404).json({ message: "Event not found" });
    }
    if (event.status === "CANCELLED") {
      return res.status(400).json({ message: "A cancelled event can't be ended" });
    }
    event.status = "ENDED";
    event.endedManually = true;
    await event.save();
    res.json({ message: "Event ended" });
  } catch (err) {
    console.error("END EVENT ERROR:", err);
    res.status(500).json({ message: "Unable to end event" });
  }
};

/* ================= DELETE EVENT ================= */
export const deleteEvent = async (req, res) => {
  try {
    const now = new Date();

    const event = await findEventByIdOrSlug(req.params.id);
    if (!event) {
      return res.status(404).json({ message: "Event not found" });
    }

    // Owner check
    if (event.organizer.toString() !== req.user._id.toString()) {
      return res.status(403).json({ message: "Not authorized" });
    }

    // 🔥 AUTO-END IF TIME HAS PASSED
    if (event.status === "LIVE" && now >= event.endDate) {
      event.status = "ENDED";
      await event.save();
    }

    if (event.status !== "ENDED") {
      return res
        .status(400)
        .json({ message: "Only ended events can be deleted" });
    }

    /* An event with real sales must NOT be deleted — doing so orphans
       its payments (money made, guests holding tickets, but the sale
       no longer attributable to any event) and breaks the admin
       revenue reconciliation. The financial record has to be kept. */
    const soldCount = await Payment.countDocuments({
      event: event._id,
      status: "SUCCESS",
    });
    if (soldCount > 0) {
      return res.status(400).json({
        message:
          "This event has ticket sales and can't be deleted — its records must be kept for accounting. You can leave it ended.",
      });
    }

    await event.deleteOne();
    res.json({ message: "Event deleted successfully" });
  } catch (err) {
    console.error("DELETE EVENT ERROR:", err);
    res.status(500).json({ message: "Unable to delete event" });
  }
};

/* =====================================================
   ADMIN: CANCEL EVENT
   - blocks further sales (status guard) and gate scans
   - claws back this event's revenue from the organizer's
     wallet (up to their current balance) so refunds can
     be honoured; every kobo is audit-logged
===================================================== */
export const adminCancelEvent = async (req, res) => {
  try {
    const target = await findEventByIdOrSlug(req.params.id);
    /* Still an atomic claim on the _id — resolving the slug first only
       tells us WHICH document to claim. */
    const event = target
      ? await Event.findOneAndUpdate(
          { _id: target._id, status: { $in: ["LIVE", "DRAFT"] } },
          {
            status: "CANCELLED",
            cancelledAt: new Date(),
            cancelReason: String(req.body?.reason || "").slice(0, 300),
          },
          { new: true },
        )
      : null;
    if (!event) {
      return res
        .status(400)
        .json({ message: "Event not found or already ended/cancelled" });
    }

    const [{ default: Payment }, { default: Wallet }, { default: WalletTransaction }, { default: InstallmentPlan }, { releasePlanReservation }] =
      await Promise.all([
        import("../models/Payment.js"),
        import("../models/Wallet.js"),
        import("../models/WalletTransaction.js"),
        import("../models/InstallmentPlan.js"),
        import("../services/installment.service.js"),
      ]);

    const activePlans = await InstallmentPlan.find({
      event: event._id,
      status: { $in: ["RESERVED", "PARTIALLY_PAID"] },
    });
    for (const plan of activePlans) {
      await releasePlanReservation(plan);
      plan.status = "CANCELLED";
      plan.reservationReleasedAt = new Date();
      await plan.save();
    }

    /* Revenue this event put into the organizer's wallet */
    const agg = await Payment.aggregate([
      { $match: { event: event._id, status: "SUCCESS" } },
      { $group: { _id: null, revenue: { $sum: "$organizerAmount" } } },
    ]);
    const revenue = agg[0]?.revenue || 0;

    let frozen = 0;
    if (revenue > 0) {
      /* Atomic: never push the wallet negative — claw back what's there */
      const wallet = await Wallet.findOne({ organizer: event.organizer });
      frozen = Math.min(wallet?.balance || 0, revenue);
      if (frozen > 0) {
        await Wallet.updateOne(
          { organizer: event.organizer, balance: { $gte: frozen } },
          { $inc: { balance: -frozen } },
        );
        await WalletTransaction.create({
          organizer: event.organizer,
          type: "DEBIT",
          amount: frozen,
          reference: `CANCEL-${event._id}`,
          description: `Event "${event.title}" cancelled — ₦${frozen.toLocaleString()} held for guest refunds`,
        });
      }
    }

    /* 💳 Automated Paystack refunds (fire-and-forget; each guest's
       card is refunded the full amount they paid, incl. fees) */
    (async () => {
      try {
        const key = process.env.PAYSTACK_SECRET_KEY;
        if (!key || !key.startsWith("sk_")) return;
        const payments = await Payment.find({
          event: event._id,
          status: "SUCCESS",
          provider: "PAYSTACK",
        });
        for (const pmt of payments) {
          try {
            const r = await fetch("https://api.paystack.co/refund", {
              method: "POST",
              headers: {
                Authorization: `Bearer ${key}`,
                "Content-Type": "application/json",
              },
              body: JSON.stringify({ transaction: pmt.reference }),
            });
            const data = await r.json();
            if (data.status) {
              pmt.status = "REFUNDED";
              await pmt.save();
              console.log(`↩️ Refunded ${pmt.reference}`);
            } else {
              console.error(`Refund failed ${pmt.reference}: ${data.message}`);
            }
          } catch (e) {
            console.error(`Refund error ${pmt.reference}:`, e.message);
          }
        }
      } catch (e) {
        console.error("REFUND SWEEP ERROR:", e.message);
      }
    })();

    return res.json({
      message: `Event cancelled. ₦${frozen.toLocaleString()} of ₦${revenue.toLocaleString()} revenue held; Paystack refunds started automatically.`,
      revenue,
      frozen,
    });
  } catch (err) {
    console.error("CANCEL EVENT ERROR:", err);
    return res.status(500).json({ message: "Cancellation failed" });
  }
};

/* =====================================================
   ORGANIZER: EDIT EVENT (safe fields only)
   - basics anytime before the event ends
   - capacity can't drop below tickets already sold
   - tier price/quantity/early-bird editable; quantity
     can't drop below that tier's sold count
===================================================== */
export const updateEvent = async (req, res) => {
  try {
    const event = await findEventByIdOrSlug(req.params.id);
    if (!event || String(event.organizer) !== String(req.user._id)) {
      return res.status(404).json({ message: "Event not found" });
    }
    if (["ENDED", "CANCELLED"].includes(event.status)) {
      return res
        .status(400)
        .json({ message: `A ${event.status.toLowerCase()} event can't be edited` });
    }

    const b = req.body || {};
    const previousTitle = event.title;
    if (b.banner != null && String(b.banner).trim()) {
      const safeBanner = safeImageUrl(b.banner, { allowPath: true });
      if (!safeBanner) return res.status(400).json({ message: "The banner must be an uploaded image (an https link)" });
      b.banner = safeBanner;
    }
    for (const f of ["title", "description", "location", "city", "banner"]) {
      if (b[f] != null && String(b[f]).trim()) event[f] = String(b[f]).trim();
    }

    /* Retitled => a fresh slug. The id suffix is unchanged, so every
       link already shared under the OLD slug still resolves
       (findEventByIdOrSlug falls back to the suffix). Also mints the
       slug for a pre-slug event the sweep hasn't reached yet. */
    if (event.title !== previousTitle || !event.slug) {
      event.slug = buildEventSlug(event.title, event._id);
    }
    if (b.category) event.category = b.category;
    const guestSettingsError = applyGuestSettings(event, b);
    if (guestSettingsError) return res.status(400).json({ message: guestSettingsError });
    if (b.bannerFit) event.bannerFit = b.bannerFit === "contain" ? "contain" : "cover";
    if (b.affiliatesEnabled != null) event.affiliatesEnabled = Boolean(b.affiliatesEnabled);
    if (b.hideSoldCount != null) event.hideSoldCount = Boolean(b.hideSoldCount);
    if (b.affiliatePercent != null) {
      event.affiliatePercent = Math.min(50, Math.max(1, parseInt(b.affiliatePercent) || 15));
    }
    if (b.installmentsEnabled != null) {
      const wantsInstallments = Boolean(b.installmentsEnabled) &&
        event.ticketTypes.some((t) => Number(t.price) > 0);
      event.installmentsEnabled = wantsInstallments;
    }
    if (b.installmentMinimumPercent != null) {
      event.installmentMinimumPercent = Math.min(90, Math.max(10, parseInt(b.installmentMinimumPercent) || 30));
    }
    if (b.date) event.date = new Date(b.date);
    if (b.endDate) event.endDate = new Date(b.endDate);
    if (event.endDate <= event.date) {
      return res.status(400).json({ message: "End time must be after start time" });
    }
    if (b.installmentDueAt != null) {
      if (b.installmentDueAt === "") {
        event.installmentDueAt = undefined;
      } else {
        const deadline = new Date(b.installmentDueAt);
        if (isNaN(deadline.getTime()) || deadline <= new Date() || deadline > event.date) {
          return res.status(400).json({ message: "Installment deadline must be in the future and before the event starts" });
        }
        event.installmentDueAt = deadline;
      }
    }
    if (event.installmentsEnabled && event.ticketTypes.every((t) => Number(t.price) <= 0)) {
      event.installmentsEnabled = false;
      event.installmentDueAt = undefined;
    }
    if (event.installmentsEnabled && !event.installmentDueAt) {
      const fallbackDeadline = new Date(event.date.getTime() - 24 * 60 * 60 * 1000);
      if (fallbackDeadline <= new Date()) {
        return res.status(400).json({ message: "Set an installment deadline before enabling installments" });
      }
      event.installmentDueAt = fallbackDeadline;
    }

    /* Sales window — validated against the endDate as it stands AFTER
       this request, so start/end/sales edits land atomically. Setting a
       future time REOPENS sales on an event whose window already passed. */
    if (b.salesEndAt != null) {
      if (b.salesEndAt === "") {
        event.salesEndAt = undefined; // back to "sell until the event ends"
      } else {
        const err = validateSalesEndAt(b.salesEndAt, event.endDate);
        if (err) return res.status(400).json({ message: err });
        event.salesEndAt = new Date(b.salesEndAt);
      }
    }

    const totalSold = event.ticketTypes.reduce((s, t) => s + (t.sold || 0), 0);
    const totalReserved = event.ticketTypes.reduce((s, t) => s + (t.reserved || 0), 0);
    if (b.capacity != null) {
      const cap = parseInt(b.capacity);
      if (!Number.isInteger(cap) || cap < Math.max(1, totalSold + totalReserved)) {
        return res.status(400).json({
          message: `Capacity can't be below tickets already sold or reserved (${totalSold + totalReserved})`,
        });
      }
      event.capacity = cap;
    }

    /* Per-tier edits, matched by name. Works on a LIVE event: a quantity
       can go up any time, and down to what is already sold or held. */
    if (Array.isArray(b.ticketTypes)) {
      for (const edit of b.ticketTypes) {
        const tier = event.ticketTypes.find((t) => t.name === edit.name);
        if (!tier) continue;
        if (edit.price != null && Number(edit.price) >= 0) tier.price = Number(edit.price);
        if (edit.quantity != null && edit.quantity !== "") {
          const q = Number(edit.quantity);
          const taken = (tier.sold || 0) + (tier.reserved || 0);
          if (!Number.isInteger(q) || q < 1) {
            return res.status(400).json({ message: `Enter a whole number of tickets for ${tier.name}` });
          }
          if (q < taken) {
            return res.status(400).json({ message: `${tier.name} can't go below ${taken} — that many are already sold or held` });
          }
          tier.quantity = q;
        }
        if (edit.earlyBirdPrice === "" || edit.earlyBirdPrice === null) {
          tier.earlyBirdPrice = undefined;
          tier.earlyBirdUntil = undefined;
        } else if (edit.earlyBirdPrice != null && Number(edit.earlyBirdPrice) >= 0) {
          tier.earlyBirdPrice = Number(edit.earlyBirdPrice);
          if (edit.earlyBirdUntil) tier.earlyBirdUntil = new Date(edit.earlyBirdUntil);
        }
      }
    }

    if (event.installmentsEnabled && event.ticketTypes.every((t) => Number(t.price) <= 0)) {
      event.installmentsEnabled = false;
      event.installmentDueAt = undefined;
    }

    await event.save();
    return res.json({ message: "Event updated", event });
  } catch (err) {
    console.error("UPDATE EVENT ERROR:", err);
    return res.status(500).json({ message: "Update failed" });
  }
};
