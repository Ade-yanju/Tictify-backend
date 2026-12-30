import mongoose from "mongoose";

/* A paid booking for the top-of-page billboard on public pages.
   Separate from Ad (the pop-up), so the two never interfere.

   Status
     PENDING_PAYMENT  form sent, Paystack not paid yet
     PAID             paid, waiting for a Tictify admin to review
     APPROVED         accepted; live while startsAt <= now < endsAt and not paused
     ENDED            the run finished (final report emailed)
     REJECTED         not accepted (refund recorded under `refund`)
     UNDERPAID        Paystack reported less than the plan price */
const billboardBookingSchema = new mongoose.Schema(
  {
    reference: { type: String, required: true, unique: true },
    accessTokenHash: { type: String, required: true }, // sha256 of the advertiser's private link token

    audience: { type: String, enum: ["organizer", "business"], required: true },
    plan: {
      key: { type: String, required: true },
      name: { type: String, required: true },
      price: { type: Number, required: true }, // naira
      days: { type: Number, required: true },
      weight: { type: Number, default: 1 }, // share of the rotation
      leads: { type: Boolean, default: false }, // shown first when a page opens
      weeklyReport: { type: Boolean, default: false },
      changesAllowed: { type: Number, default: 0 },
    },
    amount: { type: Number, required: true }, // naira charged

    contact: {
      name: { type: String, required: true, trim: true, maxlength: 80 },
      email: { type: String, required: true, trim: true, lowercase: true, maxlength: 120 },
      phone: { type: String, required: true, trim: true, maxlength: 20 },
      company: { type: String, required: true, trim: true, maxlength: 80 },
      // Company details for outside brands, printed on the receipt
      website: { type: String, trim: true, maxlength: 300, default: "" },
      industry: { type: String, trim: true, maxlength: 60, default: "" },
      rcNumber: { type: String, trim: true, maxlength: 20, default: "" }, // CAC registration (RC/BN/IT), optional
      address: { type: String, trim: true, maxlength: 200, default: "" }, // billing address, optional
    },
    eventDetails: {
      name: { type: String, trim: true, maxlength: 120, default: "" },
      date: { type: Date, default: null },
      venue: { type: String, trim: true, maxlength: 160, default: "" },
    },
    notes: { type: String, trim: true, maxlength: 600, default: "" },

    creative: {
      headline: { type: String, required: true, trim: true, maxlength: 60 },
      message: { type: String, trim: true, maxlength: 110, default: "" },
      ctaLabel: { type: String, trim: true, maxlength: 24, default: "Learn more" },
      linkUrl: { type: String, required: true, trim: true },
      imageUrl: { type: String, trim: true, default: "" },
    },
    preferredStart: { type: Date, default: null },

    status: {
      type: String,
      enum: ["PENDING_PAYMENT", "PAID", "APPROVED", "ENDED", "REJECTED", "UNDERPAID"],
      default: "PENDING_PAYMENT",
      index: true,
    },
    payment: {
      amountKobo: { type: Number, default: 0 },
      currency: { type: String, default: "" },
      channel: { type: String, default: "" },
      transactionId: { type: String, default: "" },
    },
    paidAt: { type: Date, default: null },

    startsAt: { type: Date, default: null },
    endsAt: { type: Date, default: null },
    paused: { type: Boolean, default: false },
    pausedAt: { type: Date, default: null },
    approvedAt: { type: Date, default: null },
    approvedBy: { type: mongoose.Schema.Types.ObjectId, ref: "User", default: null },
    rejectedAt: { type: Date, default: null },
    rejectedReason: { type: String, trim: true, maxlength: 400, default: "" },
    refund: {
      status: { type: String, default: "" }, // "", requested, pending, processed, failed, manual
      requestedAt: { type: Date, default: null },
      message: { type: String, default: "" },
    },
    changesUsed: { type: Number, default: 0 },

    impressions: { type: Number, default: 0 },
    clicks: { type: Number, default: 0 },

    liveEmailSentAt: { type: Date, default: null },
    lastReportAt: { type: Date, default: null },
    finalReportSentAt: { type: Date, default: null },
  },
  { timestamps: true },
);

billboardBookingSchema.index({ status: 1, startsAt: 1, endsAt: 1 });
billboardBookingSchema.index({ createdAt: -1 });

export default mongoose.models.BillboardBooking || mongoose.model("BillboardBooking", billboardBookingSchema);
