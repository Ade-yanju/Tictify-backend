import express from "express";
import { handlePaymentWebhook, handleTransferApproval } from "../controllers/webhook.controller.js";

const router = express.Router();

/**
 * Paystack Webhook — charge confirmations AND transfer verdicts.
 * Configure in the Paystack dashboard as:
 *   https://<backend>/api/webhooks/paystack
 * (the legacy /webhook/paystack path still works)
 * Raw body is provided by the app-level express.raw() mount in index.js.
 */
router.post("/paystack", handlePaymentWebhook);
/* Transfer approval URL (Paystack dashboard): every transfer must be a
   Tictify withdrawal already debited from an organizer's wallet. */
router.post("/paystack/transfer-approval", handleTransferApproval);
router.post("/webhook/paystack", handlePaymentWebhook);

export default router;
