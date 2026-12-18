import mongoose from "mongoose";

const paymentSchema = new mongoose.Schema(
  {
    event: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Event",
      required: true,
    },

    /* Snapshot of the event title at purchase time. The event ref can
       be orphaned if an event is later deleted; this keeps every sale
       attributable (and the admin per-event breakdown reconciling to
       the revenue total) even then. */
    eventTitle: {
      type: String,
      default: "",
    },

    organizer: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      required: true,
      index: true,
    },

    salesOrganizer: { type: mongoose.Schema.Types.ObjectId, ref: "User", index: true },

    email: {
      type: String,
      required: true,
      index: true,
    },

    ticketType: {
      type: String,
      required: true,
    },

    amount: {
      type: Number,
      required: true,
      min: 0,
    },

    currency: {
      type: String,
      default: "NGN",
    },

    platformFee: {
      type: Number,
      default: 0,
    },

    processingFee: {
      type: Number, // Paystack's cut — paid by the guest, not the organizer
      default: 0,
    },

    organizerAmount: {
      type: Number,
      default: 0,
    },

    promoter: {
      type: String, // promoter code from a shared ?ref= link
      trim: true,
      index: true,
    },

    quantity: {
      type: Number, // tickets bought in this single order
      default: 1,
      min: 1,
    },

    discountCode: { type: String, uppercase: true, trim: true },
    discountAmount: { type: Number, default: 0 }, // ₦ taken off the subtotal

    /* Buyer's WhatsApp number (digits only) when the order came through
       the WhatsApp bot — the QR is delivered to this chat on success */
    waPhone: { type: String, trim: true },

    /* Registration details captured at checkout (copied onto the ticket) */
    guestName: { type: String, trim: true },
    guestPhone: { type: String, trim: true },
    registrationAnswers: {
      type: [{ _id: false, key: String, label: String, value: String }],
      default: [],
    },

    reference: {
      type: String,
      unique: true,
      required: true,
      index: true,
    },

    provider: {
      type: String,
      enum: ["FREE", "ERCASPAY", "PAYSTACK", "FLUTTERWAVE"],
      default: "PAYSTACK",
    },

    paymentMethods: {
      type: [String],
      default: ["card", "bank_transfer", "ussd"],
    },

    status: {
      type: String,
      enum: ["PENDING", "SUCCESS", "FAILED", "REFUNDED"],
      default: "PENDING",
      index: true,
    },

    paymentType: {
      type: String,
      enum: ["DIRECT_TICKET", "INSTALLMENT"],
      default: "DIRECT_TICKET",
      index: true,
    },

    installmentPlan: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "InstallmentPlan",
      index: true,
    },

    /* Principal applied to the reservation, excluding the gateway fee.
       Direct payments leave this unset and use organizerAmount instead. */
    installmentAmount: { type: Number, min: 0 },
    installmentNumber: { type: Number, min: 1 },
    countsAsTicketSale: { type: Boolean, default: true, index: true },

    verifiedAt: {
      type: Date,
    },

    gatewayResponse: {
      type: mongoose.Schema.Types.Mixed,
    },
  },
  { timestamps: true },
);

const Payment =
  mongoose.models.Payment || mongoose.model("Payment", paymentSchema);

export default Payment;
