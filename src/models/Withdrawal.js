// src/models/Withdrawal.js
import mongoose from "mongoose";

const withdrawalSchema = new mongoose.Schema(
  {
    organizer: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      required: true,
    },

    amount: {
      type: Number, // amount deducted from the wallet
      required: true,
    },

    transferFee: {
      type: Number, // Paystack transfer fee — borne by the organizer
      default: 0,
    },

    netAmount: {
      type: Number, // what actually lands in the organizer's bank
    },

    status: {
      type: String,
      enum: ["AWAITING_OTP", "PENDING", "PROCESSING", "SUCCESS", "FAILED", "REJECTED", "EXPIRED", "APPROVED", "PAID", "CANCELLED"],
      default: "PENDING",
    },

    // Internal-only diagnostics. Organizer responses deliberately omit these
    // fields so Paystack/provider details never leak into the user experience.
    failureCode: String,
    failureReason: String,
    nextAttemptAt: Date,
    lastAttemptAt: Date,
    organizerNotifiedAt: Date,

    /* Withdrawal confirmation (anti-fraud): a 6-digit code emailed to
       the ACCOUNT email must be entered before any money moves */
    otpHash: { type: String, select: false },
    otpExpires: { type: Date, select: false },
    /* Fresh codes issued for this withdrawal after the first (website
       "Resend code" or CODE on WhatsApp); capped to stop code farming */
    otpResends: { type: Number, default: 0 },
    otpAttempts: { type: Number, default: 0 }, // set when Paystack reports transfer.failed/reversed

    bankDetails: {
      bankName: String,
      bankCode: String, // required for Paystack payouts — was silently dropped
      accountNumber: String,
      accountName: String,
    },
    processedBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User", // admin
    },
    approvedAt: Date,
    cancelledAt: Date, // cancelled by the organizer before any payout started
    cancelRefunded: { type: Boolean, default: false }, // held funds went back to the wallet
    paidAt: Date,
    failedAt: Date,
    paystackReference: String,
    paystackTransferCode: String,
    paystackTransferStatus: String,
    // Reused on retries so an uncertain API response cannot create a duplicate payout.
    paystackRecipientCode: String,

    /* A payout made outside Paystack (bank app) and recorded by an admin.
       Recording it debits the wallet in the same transaction. */
    recordedManually: { type: Boolean, default: false },
    manualNote: String,
  },
  { timestamps: true },
);

export default mongoose.model("Withdrawal", withdrawalSchema);
