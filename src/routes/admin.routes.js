import express from "express";
import { authenticate } from "../middlewares/auth.middleware.js";
import { adminOnly } from "../middlewares/admin.middleware.js";

import { adminDashboard } from "../controllers/admin.dashboard.controller.js";
import { adminAnalytics, adminFinance, adminReconcilePending } from "../controllers/admin.analytics.controller.js";
import { adminDailyReport } from "../controllers/admin.dailyReport.controller.js";
import { adminPaystackActivity, adminPaystackRevenue, adminPaystackRevenueEvidence, adminPaystackSettlementTransactions, adminPaystackSummary } from "../controllers/admin.paystack.controller.js";
import {
  adminListAds,
  adminCreateAd,
  adminUpdateAd,
  adminDeleteAd,
  adminUploadAdImage,
  adUploadMiddleware,
} from "../controllers/ad.controller.js";
import {
  adminList as adminListBillboard,
  adminApprove as adminApproveBillboard,
  adminReject as adminRejectBillboard,
  adminUpdate as adminUpdateBillboard,
  adminRecheckPayment as adminRecheckBillboard,
  adminRevenue as adminAdvertRevenue,
} from "../controllers/billboard.controller.js";
import {
  getAdminOrganizers,
  getAdminOrganizerMoney,
  postAdminManualPayout,
  postAdminReconcileWithdrawal,
  getAdminEvents,
  adminRecountEvent,
  adminGuestDocument,
} from "../controllers/admin.controller.js";
import {
  getAdminAffiliates,
  toggleAdminAffiliate,
} from "../controllers/admin.affiliates.controller.js";
import { adminCancelEvent } from "../controllers/event.controller.js";
import {
  getUnattributedSales,
  relinkSale,
} from "../controllers/admin.repair.controller.js";
import {
  getBroadcastRecipients,
  sendBroadcast,
} from "../controllers/admin.broadcast.controller.js";

const router = express.Router();

/* ================= ADMIN DASHBOARD ================= */
router.get("/dashboard", authenticate, adminOnly, adminDashboard);

/* ================= ANALYTICS ================= */
router.get("/analytics", authenticate, adminOnly, adminAnalytics);
router.get("/finance", authenticate, adminOnly, adminFinance);
router.get("/daily-report", authenticate, adminOnly, adminDailyReport);
router.get("/paystack-activity", authenticate, adminOnly, adminPaystackActivity);
router.get("/paystack-activity/summary", authenticate, adminOnly, adminPaystackSummary);
router.get("/paystack-activity/revenue", authenticate, adminOnly, adminPaystackRevenue);
router.get("/paystack-activity/revenue/evidence", authenticate, adminOnly, adminPaystackRevenueEvidence);
router.get("/paystack-activity/settlements/:id/transactions", authenticate, adminOnly, adminPaystackSettlementTransactions);

/* ================= ADS (pop-up adverts) ================= */
router.get("/ads", authenticate, adminOnly, adminListAds);
router.post("/ads", authenticate, adminOnly, adminCreateAd);
router.post("/ads/upload", authenticate, adminOnly, adUploadMiddleware, adminUploadAdImage);
router.patch("/ads/:id", authenticate, adminOnly, adminUpdateAd);
router.delete("/ads/:id", authenticate, adminOnly, adminDeleteAd);

/* Paid top-of-page billboard bookings */
router.get("/billboard", authenticate, adminOnly, adminListBillboard);
router.get("/billboard/revenue", authenticate, adminOnly, adminAdvertRevenue);
router.post("/billboard/:id/approve", authenticate, adminOnly, adminApproveBillboard);
router.post("/billboard/:id/reject", authenticate, adminOnly, adminRejectBillboard);
router.post("/billboard/:id/recheck", authenticate, adminOnly, adminRecheckBillboard);
router.patch("/billboard/:id", authenticate, adminOnly, adminUpdateBillboard);
router.post("/reconcile-pending", authenticate, adminOnly, adminReconcilePending);

/* ================= ORGANIZERS ================= */
router.get("/organizers", authenticate, adminOnly, getAdminOrganizers);
router.get("/organizers/:id/money", authenticate, adminOnly, getAdminOrganizerMoney);
router.post("/organizers/:id/manual-payout", authenticate, adminOnly, postAdminManualPayout);
router.post("/withdrawals/:id/reconcile", authenticate, adminOnly, postAdminReconcileWithdrawal);

/* ================= EVENTS ================= */
router.get("/events", authenticate, adminOnly, getAdminEvents);
router.patch("/events/:id/cancel", authenticate, adminOnly, adminCancelEvent);
/* Force an immediate Payment-derived recount of one event's tiers */
router.post("/events/:id/recount", authenticate, adminOnly, adminRecountEvent);
router.get("/events/:id/guests/document", authenticate, adminOnly, adminGuestDocument);

/* Repair sales that point at a stale event id (event still exists,
   payment.event drifted) — relist + relink to the right live event */
router.get("/unattributed-sales", authenticate, adminOnly, getUnattributedSales);
router.post(
  "/unattributed-sales/:paymentId/relink",
  authenticate,
  adminOnly,
  relinkSale,
);

/* ================= BROADCAST (email all organizers) ================= */
router.get("/broadcast/recipients", authenticate, adminOnly, getBroadcastRecipients);
router.post("/broadcast/send", authenticate, adminOnly, sendBroadcast);

/* ================= AFFILIATES ================= */
router.get("/affiliates", authenticate, adminOnly, getAdminAffiliates);
router.patch("/affiliates/:id/toggle", authenticate, adminOnly, toggleAdminAffiliate);

/* NOTE: /withdrawals (read-only log) lives in
   admin.withdrawal.routes.js — do not redefine it here.
   A duplicate GET /withdrawals previously shadowed the real
   admin controller with the organizer-scoped one, so the
   admin panel always showed an empty list. */

export default router;
