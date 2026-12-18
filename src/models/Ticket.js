import mongoose from "mongoose";

/* ── One entry per successful admit. clientScanId makes admits
   idempotent: replaying the same id (offline sync retry, dup webhook)
   is a no-op instead of a second admit or a false "already used". ── */
const admitSchema = new mongoose.Schema(
  {
    at: { type: Date, default: Date.now },
    source: { type: String }, // "online" | "offline" | "bot"
    clientScanId: { type: String },
    deviceId: { type: String },
  },
  { _id: false },
);

/* ── Audit trail for ticket reissues (Feature 2). ── */
const transferSchema = new mongoose.Schema(
  {
    at: { type: Date, default: Date.now },
    fromEmail: { type: String },
    toEmail: { type: String },
    toName: { type: String },
  },
  { _id: false },
);

/* ── A guest's answer to one of the event's registration questions ── */
const answerSchema = new mongoose.Schema(
  {
    key: { type: String },
    label: { type: String },
    value: { type: String },
  },
  { _id: false },
);

/* ── Exit / re-entry log (first entries live in `admits`) ── */
const movementSchema = new mongoose.Schema(
  {
    type: { type: String, enum: ["EXIT", "REENTRY"] },
    at: { type: Date, default: Date.now },
    source: { type: String },
    deviceId: { type: String },
  },
  { _id: false },
);

const ticketSchema = new mongoose.Schema(
  {
    /* ================= EXISTING (UNCHANGED) ================= */
    event: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Event",
      required: true,
    },

    buyerEmail: {
      type: String,
      required: true,
    },

    qrCode: {
      type: String,
      required: true,
      unique: true,
    },

    scanned: {
      type: Boolean,
      default: false,
    },

    paymentRef: {
      type: String,
      required: true,
      unique: true, // ✅ REQUIRED
      index: true,
    },

    qrImage: {
      type: String,
    },

    /* ================= NEW (NON-BREAKING) ================= */

    organizer: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      index: true, // improves sales queries
    },

    salesOrganizer: { type: mongoose.Schema.Types.ObjectId, ref: "User", index: true },

    amountPaid: {
      type: Number,
      min: 0,
    },

    currency: {
      type: String,
      default: "NGN",
    },

    ticketType: {
      type: String, // e.g. Regular, VIP, Early Bird, Group of Friends
    },

    /* ── Group admission: one ticket can admit several guests ── */
    groupSize: {
      type: Number,
      default: 1,
      min: 1,
    },

    admittedCount: {
      type: Number,
      default: 0,
      min: 0,
    },

    /* Idempotent per-admit log — see admitSchema above */
    admits: {
      type: [admitSchema],
      default: [],
    },

    scannedAt: {
      type: Date,
    },

    /* Holder's display name (Feature 2 transfer sets this; older
       tickets fall back to buyerEmail for display) */
    guestName: {
      type: String,
    },

    /* Reissue history (Feature 2) */
    transfers: {
      type: [transferSchema],
      default: [],
    },

    emailedAt: {
      type: Date, // set once any provider confirms delivery of the ticket email
    },

    /* ================= GUEST MANAGEMENT ================= */
    /* PAID = public ticketing; the rest come from private invitations
       and never count against public availability. */
    guestKind: {
      type: String,
      enum: ["PAID", "INVITE", "COMPLIMENTARY", "PARTNER"],
      default: "PAID",
      index: true,
    },
    invitation: { type: mongoose.Schema.Types.ObjectId, ref: "Invitation" },
    guestPhone: { type: String, trim: true },
    registrationAnswers: { type: [answerSchema], default: [] },

    /* Re-entry tracking: how many of the admitted guests are currently
       inside, plus every exit / re-entry movement. */
    insideCount: { type: Number, default: 0, min: 0 },
    reentryCount: { type: Number, default: 0, min: 0 },
    movements: { type: [movementSchema], default: [] },

    /* Revoked invitation tickets can never be admitted. */
    voided: { type: Boolean, default: false },
    voidedAt: { type: Date },
  },
  { timestamps: true },
);
ticketSchema.index({ qrCode: 1, event: 1 });
ticketSchema.index({ event: 1, buyerEmail: 1 });

/* Paid tickets are minted in several payment paths (webhook, callback,
   free checkout, installments). Rather than touching each one, copy the
   guest's registration details from the Payment record as the ticket is
   first saved. Runs inside the caller's transaction when there is one. */
ticketSchema.pre("save", async function copyRegistrationFromPayment() {
  if (!this.isNew || this.guestKind !== "PAID" || !this.paymentRef) return;
  if (this.guestName && this.registrationAnswers?.length) return;
  try {
    const Payment = mongoose.model("Payment");
    const query = Payment.findOne({ reference: this.paymentRef })
      .select("guestName guestPhone registrationAnswers")
      .lean();
    const session = this.$session();
    if (session) query.session(session);
    const payment = await query;
    if (!payment) return;
    if (!this.guestName && payment.guestName) this.guestName = payment.guestName;
    if (!this.guestPhone && payment.guestPhone) this.guestPhone = payment.guestPhone;
    if (!this.registrationAnswers?.length && payment.registrationAnswers?.length) {
      this.registrationAnswers = payment.registrationAnswers;
    }
  } catch (error) {
    console.error("TICKET REGISTRATION COPY FAILED:", error.message);
  }
});

export default mongoose.model("Ticket", ticketSchema);
