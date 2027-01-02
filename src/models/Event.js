import mongoose from "mongoose";

const ticketTypeSchema = new mongoose.Schema(
  {
    name: { type: String, required: true },
    price: { type: Number, required: true },
    quantity: { type: Number, required: true }, // total available
    sold: { type: Number, default: 0 }, // 🔥 track fully paid tickets
    reserved: { type: Number, default: 0, min: 0 }, // active installment holds
    groupSize: { type: Number, default: 1, min: 1 }, // people admitted per ticket (e.g. Group of Friends x4)
    earlyBirdPrice: { type: Number, min: 0 }, // optional cheaper price...
    earlyBirdUntil: { type: Date }, // ...until this moment
  },
  { _id: false },
);

const coHostSchema = new mongoose.Schema(
  {
    organizer: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true },
    email: { type: String, lowercase: true, trim: true },
    status: { type: String, enum: ["PENDING", "ACCEPTED", "REVOKED"], default: "PENDING" },
    inviteTokenHash: { type: String, select: false },
    salesTokenHash: { type: String, select: false },
    invitedBy: { type: mongoose.Schema.Types.ObjectId, ref: "User" },
    invitedAt: { type: Date, default: Date.now },
    acceptedAt: Date,
    revokedAt: Date,
  },
  { timestamps: true },
);

const registrationQuestionSchema = new mongoose.Schema(
  {
    key: { type: String, required: true },
    label: { type: String, required: true },
    type: { type: String, enum: ["text", "textarea", "select"], default: "text" },
    options: { type: [String], default: [] },
    required: { type: Boolean, default: false },
  },
  { _id: false },
);

const eventSchema = new mongoose.Schema(
  {
    organizer: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      required: true,
    },

    coHosts: { type: [coHostSchema], default: [] },

    title: { type: String, required: true },

    /* Human-readable URL key: slugify(title) + "-" + last 8 chars of
       _id (see utils/resolveEvent.js). Not unique and not required —
       the id suffix already guarantees uniqueness, and every lookup
       falls back to the _id so pre-slug links never break. */
    slug: { type: String, index: true },

    description: { type: String, required: true },
    location: { type: String, required: true },

    // ⏰ EVENT TIMING
    date: {
      type: Date,
      required: true, // START TIME (keep name to avoid breaking frontend)
    },

    endDate: {
      type: Date,
      required: true, // 🔥 NEW: EVENT END TIME
    },

    /* When ticket sales stop. Optional — when unset, sales run right up
       to endDate (so organizers can sell at the door). Never read
       directly: use salesCloseAt(event) so the fallback always applies. */
    salesEndAt: { type: Date },

    banner: {
      type: String,
      required: true,
    },

    /* How the banner displays: "cover" fills the frame (crops the
       edges), "contain" shows the whole flyer on a blurred backdrop */
    bannerFit: {
      type: String,
      enum: ["cover", "contain"],
      default: "cover",
    },

    capacity: {
      type: Number,
      required: true,
    },

    ticketTypes: {
      type: [ticketTypeSchema],
      required: true,
    },

    status: {
      type: String,
      enum: ["DRAFT", "LIVE", "ENDED", "CANCELLED"],
      default: "DRAFT",
    },

    /* Discovery: "what's happening this weekend?" */
    category: {
      type: String,
      enum: [
        "Nightlife",
        "Comedy",
        "Concert",
        "Sports",
        "Workshop",
        "Festival",
        "Campus",
        "Other",
      ],
      default: "Other",
      index: true,
    },

    city: { type: String, trim: true, index: true },

    /* Affiliates: organizer opts in and sets the cut (% of ticket
       price, paid from the organizer's revenue) */
    affiliatesEnabled: { type: Boolean, default: false },
    /* Organizer choice: keep sold / remaining counts off the public page
       (and out of the public API). Sold-out still shows. */
    hideSoldCount: { type: Boolean, default: false },
    /* Set when the organizer ends the event themselves, so the sold-out
       repair never reopens an event someone chose to close. */
    endedManually: { type: Boolean, default: false },
    affiliatePercent: { type: Number, min: 1, max: 50, default: 15 },

    /* Optional flexible payments. A reservation is held until this
       deadline, but no ticket/QR exists until the balance is complete. */
    installmentsEnabled: { type: Boolean, default: false },
    installmentMinimumPercent: { type: Number, min: 10, max: 90, default: 30 },
    installmentDueAt: { type: Date },
    reservedTickets: { type: Number, default: 0, min: 0 },

    /* ── Guest registration & guest management ── */
    /* Extra questions every guest answers (meal, arrival time, …).
       Full name, email and phone are always collected. */
    registrationQuestions: { type: [registrationQuestionSchema], default: [] },

    /* Organizer's own message printed in the QR ticket email. */
    ticketEmailMessage: { type: String, trim: true, maxlength: 2000, default: "" },

    /* Guests may step out and come back in on the same QR code. */
    allowReentry: { type: Boolean, default: false },

    /* Block a second public registration/purchase with the same email. */
    oneTicketPerEmail: { type: Boolean, default: false },

    /* Private allocations, kept entirely separate from public ticketing.
       0 = no cap. Never exposed on public endpoints. */
    inviteAllocations: {
      invite: { type: Number, min: 0, default: 0 },
      complimentary: { type: Number, min: 0, default: 0 },
      partner: { type: Number, min: 0, default: 0 },
    },

    cancelledAt: Date,
    cancelReason: String,
  },
  { timestamps: true },
);

export default mongoose.model("Event", eventSchema);
