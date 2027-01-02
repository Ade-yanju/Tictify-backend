import express from "express";
import rateLimit from "express-rate-limit";
import { authenticate, authorize } from "../middlewares/auth.middleware.js";
import { requireWhatsApp } from "../middlewares/requireWhatsApp.js";
import {
  requestWithdrawal,
  confirmWithdrawal,
  resendWithdrawalCode,
  getAllWithdrawals, // Added this back so you can still view history
  getWithdrawalStatus,
  getWithdrawalBanks,
  cancelWithdrawal,
} from "../controllers/withdrawal.controller.js";

const router = express.Router();

const withdrawalRequestLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 5,
  standardHeaders: true,
  legacyHeaders: false,
  message: { message: "Too many withdrawal requests. Please try again later." },
});

const withdrawalOtpLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 15,
  standardHeaders: true,
  legacyHeaders: false,
  message: { message: "Too many confirmation attempts. Please try again later." },
});

/* New codes: each one goes out on email and WhatsApp, so keep it tight */
const withdrawalResendLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 5,
  standardHeaders: true,
  legacyHeaders: false,
  message: { message: "Too many new codes requested. Please wait a few minutes." },
});

/* ===== ORGANIZER ===== */
router.get(
  "/banks",
  authenticate,
  authorize("organizer", "ambassador", "affiliate"),
  getWithdrawalBanks,
);

// This now handles the full instant Paystack transfer
router.post(
  "/request",
  withdrawalRequestLimiter,
  authenticate,
  authorize("organizer", "ambassador", "affiliate"), // partners & affiliates withdraw too
  requireWhatsApp, // payouts need a reachable number on file
  requestWithdrawal,
);

/* A fresh code (email + verified WhatsApp) for a withdrawal still waiting */
router.post(
  "/:withdrawalId/resend-code",
  withdrawalResendLimiter,
  authenticate,
  authorize("organizer", "ambassador", "affiliate"),
  resendWithdrawalCode,
);

/* Step 2: enter the 6-digit code (email or WhatsApp) — only then does money move */
router.post(
  "/:withdrawalId/confirm",
  withdrawalOtpLimiter,
  authenticate,
  authorize("organizer", "ambassador", "affiliate"),
  confirmWithdrawal,
);

/* The organizer's own cancel: while waiting for the code, or queued and
   not yet sent to Paystack (funds go back to the wallet) */
router.post(
  "/:withdrawalId/cancel",
  withdrawalOtpLimiter,
  authenticate,
  authorize("organizer", "ambassador", "affiliate"),
  cancelWithdrawal,
);

router.get(
  "/:withdrawalId/status",
  authenticate,
  authorize("organizer", "ambassador", "affiliate"),
  getWithdrawalStatus,
);

/* ===== ORGANIZER HISTORY ===== */
// The admin list is mounted separately under /api/admin/withdrawals.
router.get(
  "/all",
  authenticate,
  authorize("organizer", "ambassador", "affiliate"),
  getAllWithdrawals,
);

export default router;
