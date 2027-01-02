// controllers/admin.analytics.controller.js
import Ticket from "../models/Ticket.js";
import Event from "../models/Event.js";
import Payment from "../models/Payment.js";
import { getPaystackAccountSnapshot } from "../services/paystack.service.js";
import { PAID_OUT_WITHDRAWAL_FILTER } from "../utils/withdrawalStatus.js";

/* Analytics are reported in Lagos time (UTC+1, no daylight saving), so a
   payment at 00:30 on 1 January lands in the new year, as the organizer
   and admin see it on the calendar. */
const TIME_ZONE = "Africa/Lagos";
const LAGOS_OFFSET = "+01:00";

/* Tickets sold, quantity-aware; an installment counts once, on the
   payment that completes it. Same rule as the finance view. */
const SOLD_QTY = {
  $cond: [
    { $or: [
      { $ne: ["$paymentType", "INSTALLMENT"] },
      { $eq: ["$countsAsTicketSale", true] },
    ] },
    { $ifNull: ["$quantity", 1] },
    0,
  ],
};

export function lagosYear(date = new Date()) {
  return Number(
    new Intl.DateTimeFormat("en-GB", { timeZone: TIME_ZONE, year: "numeric" }).format(date),
  );
}

/* ?year=2026 → that calendar year in Lagos time; ?year=all → everything.
   Anything else falls back to the current year. */
export function analyticsRange(raw, now = new Date()) {
  const value = String(raw ?? "").trim().toLowerCase();
  if (value === "all") return { year: "all", createdAt: null };
  const year = /^\d{4}$/.test(value) ? Number(value) : lagosYear(now);
  return {
    year,
    createdAt: {
      $gte: new Date(`${year}-01-01T00:00:00${LAGOS_OFFSET}`),
      $lt: new Date(`${year + 1}-01-01T00:00:00${LAGOS_OFFSET}`),
    },
  };
}

const byYearMonth = {
  y: { $year: { date: "$createdAt", timezone: TIME_ZONE } },
  m: { $month: { date: "$createdAt", timezone: TIME_ZONE } },
};

/* Month rows keep the old shape (_id = month number) for a single year,
   and add year/month/key so multi-year ("all") rows stay distinct. */
function monthRows(rows, allYears) {
  return rows
    .map((r) => ({
      ...r,
      _id: allYears ? `${r._id.y}-${String(r._id.m).padStart(2, "0")}` : r._id.m,
      year: r._id.y,
      month: r._id.m,
      key: `${r._id.y}-${String(r._id.m).padStart(2, "0")}`,
    }))
    .sort((a, b) => a.key.localeCompare(b.key));
}

export const adminAnalytics = async (req, res) => {
  try {
    const range = analyticsRange(req.query?.year);
    const allYears = range.year === "all";
    const inRange = range.createdAt ? { createdAt: range.createdAt } : {};
    /* Payment is the financial source of truth. Ticket rows can be absent
       for pending or failed checkouts, while successful payments are what
       the admin KPIs and finance view reconcile against. */
    const saleMatch = { status: "SUCCESS", ...inRange };

    const [paymentsByMonth, ticketsByMonthRaw, eventsByMonthRaw, yearRows] = await Promise.all([
      Payment.aggregate([
        { $match: saleMatch },
        {
          $group: {
            _id: byYearMonth,
            total: { $sum: { $ifNull: ["$amount", 0] } },
            platformFees: { $sum: { $ifNull: ["$platformFee", 0] } },
          },
        },
      ]),
      Ticket.aggregate([
        { $match: inRange },
        { $group: { _id: byYearMonth, count: { $sum: 1 } } },
      ]),
      Event.aggregate([
        { $match: inRange },
        { $group: { _id: byYearMonth, count: { $sum: 1 } } },
      ]),
      /* Every year with sales, whatever year is selected — the year
         picker and the year-by-year comparison read this. */
      Payment.aggregate([
        { $match: { status: "SUCCESS" } },
        {
          $group: {
            _id: { $year: { date: "$createdAt", timezone: TIME_ZONE } },
            revenue: { $sum: { $ifNull: ["$amount", 0] } },
            platformFees: { $sum: { $ifNull: ["$platformFee", 0] } },
            organizerRevenue: { $sum: { $ifNull: ["$organizerAmount", 0] } },
            ticketsSold: { $sum: SOLD_QTY },
            orders: { $sum: 1 },
          },
        },
        { $sort: { _id: -1 } },
      ]),
    ]);

    const months = monthRows(paymentsByMonth, allYears);
    const revenueByMonth = months.map((r) => ({
      _id: r._id, year: r.year, month: r.month, key: r.key,
      total: r.total, totalRevenue: r.total,
    }));
    const platformFeesByMonth = months.map((r) => ({
      _id: r._id, year: r.year, month: r.month, key: r.key,
      total: r.platformFees, platformFees: r.platformFees,
    }));
    const monthlyRevenue = months.map((r) => ({
      _id: r._id, year: r.year, month: r.month, key: r.key,
      totalRevenue: r.total, platformFees: r.platformFees,
    }));
    const ticketsByMonth = monthRows(ticketsByMonthRaw, allYears);
    const eventsByMonth = monthRows(eventsByMonthRaw, allYears);

    const thisYear = lagosYear();
    const years = yearRows.map((r) => ({
      year: r._id,
      revenue: r.revenue,
      platformFees: r.platformFees,
      organizerRevenue: r.organizerRevenue,
      ticketsSold: r.ticketsSold,
      orders: r.orders,
      inProgress: r._id === thisYear, // the current year isn't complete yet
    }));
    if (!years.some((y) => y.year === thisYear)) {
      years.unshift({ year: thisYear, revenue: 0, platformFees: 0, organizerRevenue: 0, ticketsSold: 0, orders: 0, inProgress: true });
    }

    /* Leaderboards the analytics page reads (e.event.title / e.sold /
       e.revenue and o.organizer.name / o.sold / o.revenue). Built off
       SUCCESS Payments and quantity-aware — a qty-3 order counts as 3 —
       so they agree with the rest of the admin area. Previously these
       keys were never returned, so both tables always rendered empty. */
    const [topEvents, topOrganizers] = await Promise.all([
      Payment.aggregate([
        { $match: saleMatch },
        {
          $group: {
            _id: "$event",
            revenue: { $sum: "$amount" },
            sold: {
              $sum: {
                $cond: [
                  { $or: [
                    { $ne: ["$paymentType", "INSTALLMENT"] },
                    { $eq: ["$countsAsTicketSale", true] },
                  ] },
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
      ]),
      Payment.aggregate([
        { $match: saleMatch },
        {
          $group: {
            _id: { $ifNull: ["$salesOrganizer", "$organizer"] },
            revenue: { $sum: "$amount" },
            sold: {
              $sum: {
                $cond: [
                  { $or: [
                    { $ne: ["$paymentType", "INSTALLMENT"] },
                    { $eq: ["$countsAsTicketSale", true] },
                  ] },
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
      ]),
    ]);

    res.json({
      year: range.year, // selected year, or "all"
      years, // every year with sales, newest first
      revenueByMonth,
      monthlyRevenue,
      ticketsByMonth,
      eventsByMonth,
      platformFeesByMonth, // ✅ NEW (non-breaking)
      topEvents, // qty-aware, SUCCESS Payments
      topOrganizers, // qty-aware, SUCCESS Payments
    });
  } catch (err) {
    console.error("ADMIN ANALYTICS ERROR:", err);
    res.status(500).json({ message: "Analytics failed" });
  }
};

/* =====================================================
   💰 PLATFORM FINANCE — every naira on the platform
===================================================== */
export const adminFinance = async (req, res) => {
  try {
    const [{ default: Payment }, { default: WalletTransaction }, { default: Wallet },
           { default: Withdrawal }, { default: AffiliateSignup }] = await Promise.all([
      import("../models/Payment.js"),
      import("../models/WalletTransaction.js"),
      import("../models/Wallet.js"),
      import("../models/Withdrawal.js"),
      import("../models/AffiliateSignup.js"),
    ]);

    const [sales, refunded, affCommission, ambCommission, joinFees, wdFees, liabilities, paystack, recentSettlements] =
      await Promise.all([
        Payment.aggregate([
          { $match: { status: "SUCCESS" } },
          { $group: {
              _id: null,
              grossVolume: { $sum: "$amount" },
              ticketRevenue: { $sum: "$organizerAmount" },
              platformFees: { $sum: "$platformFee" },
              processingFees: { $sum: "$processingFee" },
              discountsGiven: { $sum: "$discountAmount" },
              ticketsSold: {
                $sum: {
                  $cond: [
                    { $or: [
                      { $ne: ["$paymentType", "INSTALLMENT"] },
                      { $eq: ["$countsAsTicketSale", true] },
                    ] },
                    { $ifNull: ["$quantity", 1] },
                    0,
                  ],
                },
              },
              orders: { $sum: 1 },
          } },
        ]),
        Payment.aggregate([
          { $match: { status: "REFUNDED" } },
          { $group: { _id: null, amount: { $sum: "$amount" }, count: { $sum: 1 } } },
        ]),
        WalletTransaction.aggregate([
          { $match: { type: "CREDIT", reference: /^AFF-.*-IN$/ } },
          { $group: { _id: null, total: { $sum: "$amount" }, count: { $sum: 1 } } },
        ]),
        WalletTransaction.aggregate([
          { $match: { type: "CREDIT", reference: /^COMM-/ } },
          { $group: { _id: null, total: { $sum: "$amount" }, count: { $sum: 1 } } },
        ]),
        AffiliateSignup.aggregate([
          { $match: { status: "PAID" } },
          { $group: { _id: null, total: { $sum: "$amount" }, count: { $sum: 1 } } },
        ]),
        Withdrawal.aggregate([
          { $match: PAID_OUT_WITHDRAWAL_FILTER },
          { $group: {
              _id: null,
              fees: { $sum: { $ifNull: ["$transferFee", 0] } },
              paidOut: { $sum: { $ifNull: ["$netAmount", "$amount"] } },
              count: { $sum: 1 },
          } },
        ]),
        Wallet.aggregate([
          { $group: { _id: null, total: { $sum: "$balance" } } },
        ]),
        getPaystackAccountSnapshot(),
        Withdrawal.find({
          status: { $in: ["APPROVED", "PAID", "SUCCESS", "FAILED"] },
        })
          .sort({ updatedAt: -1 })
          .limit(8)
          .select("amount transferFee netAmount status bankDetails paystackReference approvedAt failureReason createdAt updatedAt")
          .lean(),
      ]);

    const s = sales[0] || {};
    const platformFees = s.platformFees || 0;
    const memberships = joinFees[0]?.total || 0;
    const withdrawalFeeMargin = wdFees[0]?.fees || 0;
    const ambPaid = ambCommission[0]?.total || 0;

    return res.json({
      sales: {
        grossVolume: s.grossVolume || 0,       // everything guests paid
        ticketRevenue: s.ticketRevenue || 0,   // organizers' share
        platformFees,                          // Tictify's % on ticket sales
        processingFees: s.processingFees || 0, // Paystack's cut (guest-paid)
        discountsGiven: s.discountsGiven || 0,
        ticketsSold: s.ticketsSold || 0,
        orders: s.orders || 0,
      },
      commissions: {
        affiliatePaid: affCommission[0]?.total || 0,   // organizer-funded
        affiliatePayments: affCommission[0]?.count || 0,
        ambassadorPaid: ambPaid,                        // platform-funded
        ambassadorPayments: ambCommission[0]?.count || 0,
      },
      memberships: {
        affiliateJoinRevenue: memberships,
        affiliatesJoined: joinFees[0]?.count || 0,
      },
      withdrawals: {
        paidOut: wdFees[0]?.paidOut || 0,
        transferFeeMargin: withdrawalFeeMargin,
        processed: wdFees[0]?.count || 0,
      },
      refunds: {
        amount: refunded[0]?.amount || 0,
        count: refunded[0]?.count || 0,
      },
      walletLiabilities: liabilities[0]?.total || 0,   // owed to organizers/partners
      /* What Tictify actually keeps */
      netPlatformRevenue:
        platformFees + memberships + withdrawalFeeMargin - ambPaid,
      /* Database totals provide the all-time Tictify audit trail. The live
         Paystack snapshot below is the actual available account balance plus
         the provider's most recent pay-in/pay-out ledger entries. */
      cashFlow: {
        moneyIn: (s.grossVolume || 0) + memberships,
        moneyOut: (wdFees[0]?.paidOut || 0) + (refunded[0]?.amount || 0),
        netRecorded:
          (s.grossVolume || 0) +
          memberships -
          (wdFees[0]?.paidOut || 0) -
          (refunded[0]?.amount || 0),
      },
      paystack,
      settlements: (recentSettlements || []).map((settlement) => ({
        id: settlement._id,
        requestedAmount: settlement.amount || 0,
        transferFee: settlement.transferFee || 0,
        amountToBank: settlement.netAmount ?? settlement.amount ?? 0,
        status: settlement.status,
        bankName: settlement.bankDetails?.bankName || "",
        accountName: settlement.bankDetails?.accountName || "",
        accountLast4: String(settlement.bankDetails?.accountNumber || "").slice(-4),
        paystackReference: settlement.paystackReference || "",
        approvedAt: settlement.approvedAt || settlement.updatedAt || settlement.createdAt,
        failureReason: settlement.failureReason || "",
      })),
    });
  } catch (err) {
    console.error("ADMIN FINANCE ERROR:", err);
    return res.status(500).json({ message: "Failed to load finance data" });
  }
};


/* =====================================================
   🔄 RECONCILE PENDING PAYMENTS
   Verifies every PENDING Paystack payment older than
   10 minutes against Paystack and completes the paid
   ones (ticket + QR + wallet + email) by replaying the
   callback path. Safe: unpaid refs are left untouched.
===================================================== */
export const adminReconcilePending = async (req, res) => {
  try {
    const { default: Payment } = await import("../models/Payment.js");
    const BACKEND =
      process.env.BACKEND_URL || "https://tictify-backend.onrender.com";

    const pending = await Payment.find({
      status: "PENDING",
      provider: "PAYSTACK",
      createdAt: { $lt: new Date(Date.now() - 10 * 60 * 1000) },
    })
      .sort("-createdAt")
      .limit(100);

    const results = [];
    for (const pmt of pending) {
      try {
        const r = await fetch(
          `${BACKEND}/api/payments/callback?reference=${pmt.reference}`,
          { redirect: "manual" },
        );
        const dest = r.headers.get("location") || "";
        results.push({
          reference: pmt.reference,
          email: pmt.email,
          amount: pmt.amount,
          recovered: dest.includes("/success/"),
        });
      } catch (e) {
        results.push({ reference: pmt.reference, recovered: false, error: e.message });
      }
    }

    const recovered = results.filter((x) => x.recovered).length;
    return res.json({
      checked: results.length,
      recovered,
      stillUnpaid: results.length - recovered,
      results,
    });
  } catch (err) {
    console.error("RECONCILE ERROR:", err);
    return res.status(500).json({ message: "Reconcile failed" });
  }
};
