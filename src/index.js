/* Load .env before any imported service reads provider configuration. In ESM,
   static imports are evaluated before the index module body runs. */
import "dotenv/config";

import express from "express";
import mongoose from "mongoose";
import cors from "cors";
import { queryGuard } from "./middlewares/queryGuard.middleware.js";
import { securityHeaders, overallLimiter } from "./middlewares/security.middleware.js";

import authRoutes from "./routes/auth.routes.js";
import dashboardRoutes from "./routes/dashboard.routes.js";
import ticketRoutes from "./routes/ticket.routes.js";
import eventRoutes from "./routes/event.routes.js";
import paymentRoutes from "./routes/payment.routes.js";
import webhookRoutes from "./routes/webhook.routes.js";
import salesRoutes from "./routes/sales.routes.js";
import withdrawalRoutes from "./routes/withdrawal.routes.js";
import organizerRoutes from "./routes/organizer.routes.js";
import adminRoutes from "./routes/admin.routes.js";
import adminWithdrawalRoutes from "./routes/admin.withdrawal.routes.js";
import walletRoutes from "./routes/wallet.routes.js";
import notificationRoutes from "./routes/notification.routes.js";
import ambassadorRoutes from "./routes/ambassador.routes.js";
import uploadRoutes from "./routes/upload.routes.js";
import discountRoutes from "./routes/discount.routes.js";
import affiliateRoutes from "./routes/affiliate.routes.js";
import feedbackRoutes from "./routes/feedback.routes.js";
import cronRoutes from "./routes/cron.routes.js";
import whatsappRoutes from "./routes/whatsapp.routes.js";
import installmentRoutes from "./routes/installment.routes.js";
import pageVisitRoutes from "./routes/pageVisit.routes.js";
import gateRoutes from "./routes/gate.routes.js";
import adRoutes from "./routes/ad.routes.js";
import invitationRoutes from "./routes/invitation.routes.js";
import billboardRoutes from "./routes/billboard.routes.js";
import { runBillboardSweep } from "./services/billboard.service.js";
import PageVisit from "./models/PageVisit.js";
import Feedback from "./models/Feedback.js";
import { processPendingPayouts } from "./services/payoutQueue.service.js";
import { reconcileAllSold } from "./services/soldReconcile.service.js";
import { sendUpcomingEventReminders } from "./services/eventReminder.service.js";
import { reopenSoldOutEvents } from "./utils/eventStatus.js";
import {
  expireInstallmentPlans,
  sendInstallmentReminders,
} from "./services/installment.service.js";

const app = express();

/* Render/Heroku sit behind a reverse proxy — without this,
   express-rate-limit throws ERR_ERL_UNEXPECTED_X_FORWARDED_FOR
   on every rate-limited route (breaking register/login in prod)
   and counts all users as one IP. */
app.set("trust proxy", 1);
app.disable("x-powered-by");
app.use(securityHeaders);

/* ================= CORS ================= */
const allowedOrigins = [
  "https://tictify.vercel.app",
  "https://tictify.ng",
  "https://www.tictify.ng",
];
// Any localhost/127.0.0.1 port is allowed in development
const localhostRegex = /^http:\/\/(localhost|127\.0\.0\.1):\d+$/;

app.use(
  cors({
    origin: (origin, callback) => {
      if (!origin) return callback(null, true);
      if (localhostRegex.test(origin) || allowedOrigins.includes(origin)) {
        return callback(null, true);
      }
      // Disallow without throwing — the browser blocks it, the server stays quiet
      return callback(null, false);
    },
    credentials: true,
  }),
);
/* Overall flood limit, after CORS so a refusal still reaches the page
   with a readable message (see security.middleware) */
app.use(overallLimiter);

/* Webhooks need the RAW body for HMAC signature verification —
   this must be registered BEFORE express.json() or the signature
   check receives a parsed object and always fails. */
app.use("/api/webhooks", express.raw({ type: "application/json" }));
app.use("/api/payments/webhook", express.raw({ type: "application/json" }));
app.use("/api/whatsapp/webhook", express.raw({ type: "application/json" }));

app.use(express.json({ limit: "1mb" }));
/* Strip database operators ("$" keys) from every body and query string */
app.use(queryGuard);

/* Version-stamped health check — proves which build is serving */
app.get("/api/health", (req, res) =>
  res.json({ ok: true, version: "broadcast-v1" }),
);

/* ================= ROUTES ================= */
app.use("/api/auth", authRoutes);
app.use("/api/dashboard", dashboardRoutes);
app.use("/api/tickets", ticketRoutes);
app.use("/api/events", eventRoutes);
app.use("/api/sales", salesRoutes);
app.use("/api/withdrawals", withdrawalRoutes);
app.use("/api/payments", paymentRoutes);
app.use("/api/installments", installmentRoutes);
app.use("/api/webhooks", webhookRoutes);
app.use("/api/organizer", organizerRoutes);
app.use("/api/admin", adminRoutes);
app.use("/api/admin", adminWithdrawalRoutes);
app.use("/api/organizer/wallet", walletRoutes);
app.use("/api/notifications", notificationRoutes);
app.use("/api/ambassadors", ambassadorRoutes);
app.use("/api/uploads", uploadRoutes);
app.use("/api/discounts", discountRoutes);
app.use("/api/affiliates", affiliateRoutes);
app.use("/api/feedback", feedbackRoutes);
app.use("/api/cron", cronRoutes);
app.use("/api/whatsapp", whatsappRoutes);
app.use("/api/page-visits", pageVisitRoutes);
app.use("/api/gate", gateRoutes);
app.use("/api/ads", adRoutes);
app.use("/api/invitations", invitationRoutes);
app.use("/api/billboard", billboardRoutes);

/* ================= SERVER ================= */
const PORT = process.env.PORT || 5000;

await mongoose.connect(process.env.MONGO_URI);
console.log("MongoDB connected");
// Apply the daily route+IP counter index if this collection was created by
// an earlier page-only version of the tracker.
await Promise.all([PageVisit.syncIndexes(), Feedback.syncIndexes()]);
// Events that were marked ENDED only because they sold out go back to LIVE
// while their end time is still ahead. Safe to run on every start.
reopenSoldOutEvents()
  .then((n) => n && console.log(`Reopened ${n} sold-out event(s) that had not ended yet`))
  .catch((e) => console.error("REOPEN SOLD-OUT EVENTS:", e));

// Bind explicitly to 0.0.0.0 so Render's port scanner always sees us
app.listen(PORT, "0.0.0.0", () => {
  console.log(`Server running on port ${PORT}`);
});

/* Self-driving payouts: withdrawals whose instant transfer couldn't
   fire (T+1 settlement gap, transient Paystack errors) are paid
   automatically as soon as the settled balance covers them — no admin
   needed. Runs in-process to stay on Render's free tier; the GitHub
   Actions keepalive stops the dyno from sleeping between ticks. */
const PAYOUT_SWEEP_MS = 10 * 60 * 1000;
setInterval(
  () => processPendingPayouts().catch((e) => console.error("SWEEP:", e)),
  PAYOUT_SWEEP_MS,
);
setTimeout(
  () => processPendingPayouts().catch((e) => console.error("SWEEP:", e)),
  20 * 1000, // catch-up pass shortly after every deploy/restart
);
const REMINDER_SWEEP_MS = 30 * 60 * 1000;
setInterval(() => sendUpcomingEventReminders().catch(e => console.error("REMINDER SWEEP:", e)), REMINDER_SWEEP_MS);
setTimeout(() => sendUpcomingEventReminders().catch(e => console.error("REMINDER START:", e)), 30000);
/* Billboard campaigns: start emails, weekly results, close finished runs */
const BILLBOARD_SWEEP_MS = 15 * 60 * 1000;
setInterval(() => runBillboardSweep().catch((e) => console.error("BILLBOARD SWEEP:", e)), BILLBOARD_SWEEP_MS);
setTimeout(() => runBillboardSweep().catch((e) => console.error("BILLBOARD START:", e)), 75 * 1000);
const INSTALLMENT_SWEEP_MS = 15 * 60 * 1000;
setInterval(() => {
  sendInstallmentReminders().catch(e => console.error("INSTALLMENT REMINDER SWEEP:", e));
  expireInstallmentPlans().catch(e => console.error("INSTALLMENT SWEEP:", e));
}, INSTALLMENT_SWEEP_MS);
setTimeout(() => {
  sendInstallmentReminders().catch(e => console.error("INSTALLMENT REMINDER START:", e));
  expireInstallmentPlans().catch(e => console.error("INSTALLMENT START:", e));
}, 45000);

/* Self-healing sold counters: each tier's `sold` is recounted from the
   SUCCESS payments that are its only real source of truth, so a missed
   increment can't silently corrupt what guests see OR what checkout
   allows. Backfills missing event slugs in the same pass. Offset from
   the payout catch-up so two sweeps never fight for the same dyno. */
const SOLD_SWEEP_MS = 15 * 60 * 1000;
setInterval(
  () => reconcileAllSold().catch((e) => console.error("SOLD SWEEP:", e)),
  SOLD_SWEEP_MS,
);
setTimeout(
  () => reconcileAllSold().catch((e) => console.error("SOLD SWEEP:", e)),
  60 * 1000, // catch-up pass ~60s after boot
);
