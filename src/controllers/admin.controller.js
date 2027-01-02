import User from "../models/User.js";
import Event from "../models/Event.js";
import Ticket from "../models/Ticket.js";
import Payment from "../models/Payment.js";
import { computeAvailability } from "../utils/availability.js";
import { findEventByIdOrSlug } from "../utils/resolveEvent.js";
import { reconcileEventSold } from "../services/soldReconcile.service.js";
import { GUEST_DOCUMENT_FIELDS, buildGuestDocument, guestFilter } from "../utils/guestList.js";
import mongoose from "mongoose";
import { getOrganizersMoney, getOrganizerMoneyRecords } from "../services/organizerMoney.service.js";
import { recordManualPayout, reconcileUnconfirmedWithdrawal } from "../services/payoutGuard.service.js";

export const getAdminOrganizers = async (req, res) => {
  try {
    const organizers = await User.find({ role: "organizer" });

    /* Money + counts are database truth, from SUCCESS Payments and
       quantity-aware — a qty-3 order counts as 3 tickets, not 1. Two
       aggregations feed the whole list instead of 2 queries per
       organizer (the old Ticket.find undercounted every group order and
       drew revenue from a per-document field). */
    const [salesRows, eventRows] = await Promise.all([
      Payment.aggregate([
        { $match: { status: "SUCCESS" } },
        {
          $group: {
            _id: { $ifNull: ["$salesOrganizer", "$organizer"] },
            ticketsSold: {
              $sum: {
                $cond: [
                  { $ne: ["$countsAsTicketSale", false] },
                  { $ifNull: ["$quantity", 1] },
                  0,
                ],
              },
            },
            organizerAmount: {
              $sum: {
                $cond: [
                  { $ne: ["$countsAsTicketSale", false] },
                  { $ifNull: ["$organizerAmount", 0] },
                  0,
                ],
              },
            }, // owed to organizer
            grossRevenue: { $sum: "$amount" }, // everything guests paid
            platformFees: { $sum: "$platformFee" }, // Tictify's cut
          },
        },
      ]),
      Event.aggregate([
        { $group: { _id: { $ifNull: ["$salesOrganizer", "$organizer"] }, count: { $sum: 1 } } },
      ]),
    ]);

    const moneyByOrg = await getOrganizersMoney(organizers.map((o) => o._id));
    const salesByOrg = new Map(salesRows.map((r) => [String(r._id), r]));
    const eventsByOrg = new Map(eventRows.map((r) => [String(r._id), r.count]));

    const data = organizers.map((org) => {
      const s = salesByOrg.get(String(org._id)) || {};
      const organizerAmount = s.organizerAmount || 0;
      return {
        _id: org._id,
        name: org.name,
        email: org.email,
        events: eventsByOrg.get(String(org._id)) || 0,
        ticketsSold: s.ticketsSold || 0,
        /* `revenue` keeps its key for the UI but now means the organizer's
           own take (organizerAmount); gross + fees exposed separately so
           the two are never confused. */
        revenue: organizerAmount,
        organizerAmount,
        grossRevenue: s.grossRevenue || 0,
        platformFees: s.platformFees || 0,
        /* made / withdrawn / left — see services/organizerMoney.service.js */
        money: moneyByOrg.get(String(org._id)),
      };
    });

    // sort by the organizer's take DESC
    data.sort((a, b) => b.revenue - a.revenue);

    res.json(data);
  } catch (err) {
    console.error("ADMIN ORGANIZERS ERROR:", err);
    res.status(500).json({ message: "Failed to load organizers" });
  }
};
/* GET /api/admin/organizers/:id/money — every record behind one organizer's
   made / withdrawn / left figures. */
export const getAdminOrganizerMoney = async (req, res) => {
  try {
    if (!mongoose.isValidObjectId(req.params.id)) return res.status(400).json({ message: "Invalid organizer id" });
    const organizer = await User.findById(req.params.id).select("name email role").lean();
    if (!organizer) return res.status(404).json({ message: "Organizer not found" });
    const records = await getOrganizerMoneyRecords(organizer._id);
    res.json({ organizer: { _id: organizer._id, name: organizer.name, email: organizer.email }, generatedAt: new Date().toISOString(), ...records });
  } catch (err) {
    console.error("ADMIN ORGANIZER MONEY ERROR:", err);
    res.status(500).json({ message: "Failed to load this organizer's money records" });
  }
};

/* POST /api/admin/organizers/:id/manual-payout — record a payout made
   outside Paystack. Debits the wallet atomically and shows on the
   organizer's account as a completed withdrawal. */
export const postAdminManualPayout = async (req, res) => {
  try {
    if (!mongoose.isValidObjectId(req.params.id)) return res.status(400).json({ message: "Invalid organizer id" });
    const organizer = await User.findById(req.params.id).select("_id name").lean();
    if (!organizer) return res.status(404).json({ message: "Organizer not found" });
    const { amount, paidAt, bankName, accountLast4, note } = req.body || {};
    const { withdrawal, balanceAfter } = await recordManualPayout({ organizerId: organizer._id, amount, paidAt, bankName, accountLast4, note, adminId: req.user._id });
    console.log(`🧾 Manual payout recorded: ₦${withdrawal.amount} for ${organizer._id} by ${req.user._id}`);
    res.status(201).json({ message: "Payout recorded and deducted from the wallet", withdrawalId: withdrawal._id, balanceAfter });
  } catch (err) {
    if (err.httpStatus) return res.status(err.httpStatus).json({ message: err.message });
    console.error("ADMIN MANUAL PAYOUT ERROR:", err);
    res.status(500).json({ message: "Failed to record the payout — nothing was changed" });
  }
};

/* POST /api/admin/withdrawals/:id/reconcile — settle a withdrawal the
   money check couldn't confirm: { decision: "paid" | "not_paid", note }. */
export const postAdminReconcileWithdrawal = async (req, res) => {
  try {
    const { decision, note } = req.body || {};
    const result = await reconcileUnconfirmedWithdrawal({ withdrawalId: req.params.id, decision, note, adminId: req.user._id });
    console.log(`🧾 Withdrawal ${req.params.id} reconciled as ${decision} by ${req.user._id}`);
    res.json({ message: decision === "paid" ? "Recorded as paid and deducted from the wallet" : "Closed as not paid — the wallet was not changed", ...result });
  } catch (err) {
    if (err.httpStatus) return res.status(err.httpStatus).json({ message: err.message });
    console.error("ADMIN RECONCILE WITHDRAWAL ERROR:", err);
    res.status(500).json({ message: "Failed to settle this withdrawal — nothing was changed" });
  }
};

export const getAdminEvents = async (req, res) => {
  try {
    const events = await Event.find()
      .populate("organizer", "name email")
      .sort("-createdAt");

    /* ONE aggregation for the whole page: quantity-aware sold per event
       from SUCCESS Payments — the same authoritative source availability.js
       and the reconcile sweep use. A qty-3 order counts as 3. This replaces
       the old per-event Ticket.countDocuments, which counted Ticket
       DOCUMENTS (one per order) and so undercounted every group order and
       disagreed with availability.totalSold on the same row. */
    const soldRows = await Payment.aggregate([
      { $match: { status: "SUCCESS", countsAsTicketSale: { $ne: false } } },
      {
        $group: {
          _id: "$event",
          ticketsSold: { $sum: { $ifNull: ["$quantity", 1] } },
        },
      },
    ]);
    const soldByEvent = new Map(
      soldRows.map((r) => [String(r._id), r.ticketsSold]),
    );

    const data = await Promise.all(
      events.map(async (e) => {
        /* Low-traffic admin page: recount against SUCCESS payments so
           the figures below are database truth, not a drifted counter.
           A recount failure degrades to the stored counters rather
           than failing the whole listing. */
        await reconcileEventSold(e).catch((err) =>
          console.error("ADMIN RECONCILE:", err?.message || err),
        );

        /* After the reconcile above, tier counters equal the SUCCESS
           payment sums, so this equals computeAvailability(e).totalSold. */
        const ticketsSold = soldByEvent.get(String(e._id)) || 0;

        return {
          _id: e._id,
          slug: e.slug || null,
          title: e.title,
          date: e.date,
          capacity: e.capacity,
          ticketsSold,
          status: e.status,
          organizerName: e.organizer?.name || "Unknown",
          organizerEmail: e.organizer?.email || "",
          /* Quantity-aware sold above (SUCCESS Payments). availability
             mirrors the checkout guards on the event's own tier counters;
             both now derive from the same source and agree. */
          availability: computeAvailability(e),
        };
      }),
    );

    res.json(data);
  } catch (err) {
    console.error("ADMIN EVENTS ERROR:", err);
    res.status(500).json({ message: "Failed to load events" });
  }
};
/* =====================================================
   ADMIN: GUEST LIST DOCUMENT FOR ANY EVENT
   The same document the organizer downloads: every guest's
   name, email, phone and ticket.
   GET /api/admin/events/:id/guests/document
===================================================== */
export const adminGuestDocument = async (req, res) => {
  try {
    const event = await findEventByIdOrSlug(req.params.id);
    if (!event) return res.status(404).json({ message: "Event not found" });
    const tickets = await Ticket.find(guestFilter(event._id, req.query)).select(GUEST_DOCUMENT_FIELDS).lean();
    const organizer = await User.findById(event.organizer).select("name").lean();
    const filters = { kind: req.query.kind || "", status: req.query.status || "", q: req.query.q || "", answer: req.query.answer || "", ticketType: req.query.ticketType || "" };
    res.setHeader("Cache-Control", "no-store");
    return res.json(buildGuestDocument({ event, organizerName: organizer?.name || "", tickets, filters }));
  } catch (err) {
    console.error("ADMIN GUEST DOCUMENT ERROR:", err);
    return res.status(500).json({ message: "Could not build the guest list" });
  }
};

/* =====================================================
   ADMIN: FORCE A RECOUNT OF ONE EVENT
   Runs the same Payment-derived reconciliation the 15-minute
   sweep runs, but on demand — so an admin who suspects a
   drifted counter doesn't have to wait for the next tick.
===================================================== */
export const adminRecountEvent = async (req, res) => {
  try {
    const event = await findEventByIdOrSlug(req.params.id);
    if (!event) return res.status(404).json({ message: "Event not found" });

    const { changed, drifts } = await reconcileEventSold(event);

    return res.json({
      changed,
      drifts,
      availability: computeAvailability(event),
    });
  } catch (err) {
    console.error("ADMIN RECOUNT ERROR:", err);
    return res.status(500).json({ message: "Recount failed" });
  }
};

/* ================= ADMIN ANALYTICS ================= */
export const getAdminAnalytics = async (_, res) => {
  const revenueByMonth = await Ticket.aggregate([
    {
      $group: {
        _id: { $month: "$createdAt" },
        total: { $sum: "$amountPaid" },
      },
    },
    { $sort: { _id: 1 } },
  ]);

  const ticketsByMonth = await Ticket.aggregate([
    {
      $group: {
        _id: { $month: "$createdAt" },
        count: { $sum: 1 },
      },
    },
    { $sort: { _id: 1 } },
  ]);

  /* Quantity-aware, from SUCCESS Payments (money truth) — not one row
     per Ticket document. Shape preserved: { event, sold, revenue } and
     { organizer, sold, revenue }. */
  const topEvents = await Payment.aggregate([
    { $match: { status: "SUCCESS" } },
    {
      $group: {
        _id: "$event",
        revenue: { $sum: "$amount" },
        sold: {
          $sum: {
            $cond: [
              { $ne: ["$countsAsTicketSale", false] },
              { $ifNull: ["$quantity", 1] },
              0,
            ],
          },
        },
      },
    },
    { $sort: { revenue: -1 } },
    { $limit: 5 },
    {
      $lookup: {
        from: "events",
        localField: "_id",
        foreignField: "_id",
        as: "event",
      },
    },
    { $unwind: "$event" },
  ]);

  const topOrganizers = await Payment.aggregate([
    { $match: { status: "SUCCESS" } },
    {
      $group: {
        _id: { $ifNull: ["$salesOrganizer", "$organizer"] },
        revenue: { $sum: "$amount" },
        sold: {
          $sum: {
            $cond: [
              { $ne: ["$countsAsTicketSale", false] },
              { $ifNull: ["$quantity", 1] },
              0,
            ],
          },
        },
      },
    },
    { $sort: { revenue: -1 } },
    { $limit: 5 },
    {
      $lookup: {
        from: "users",
        localField: "_id",
        foreignField: "_id",
        as: "organizer",
      },
    },
    { $unwind: "$organizer" },
  ]);

  res.json({
    revenueByMonth,
    ticketsByMonth,
    topEvents,
    topOrganizers,
  });
};
