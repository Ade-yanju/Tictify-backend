import mongoose from "mongoose";

/* A private, single-use registration link for one invited guest.
   Invitations (and complimentary / partner allocations) are completely
   separate from public ticketing: they never touch tier `sold` counts
   and are never shown on public pages. */
const invitationSchema = new mongoose.Schema(
  {
    event: { type: mongoose.Schema.Types.ObjectId, ref: "Event", required: true, index: true },
    organizer: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true },
    kind: {
      type: String,
      enum: ["INVITE", "COMPLIMENTARY", "PARTNER"],
      default: "INVITE",
      index: true,
    },
    name: { type: String, trim: true, maxlength: 120 },
    /* When set, only this email can register with the link. */
    email: { type: String, trim: true, lowercase: true },
    phone: { type: String, trim: true },
    note: { type: String, trim: true, maxlength: 300 },

    /* Unguessable link token. Hidden from every query unless asked for. */
    token: { type: String, required: true, unique: true, select: false },

    status: {
      type: String,
      enum: ["PENDING", "REGISTERING", "REGISTERED", "REVOKED"],
      default: "PENDING",
      index: true,
    },
    ticket: { type: mongoose.Schema.Types.ObjectId, ref: "Ticket" },
    registeredAt: Date,
    revokedAt: Date,
    sentAt: Date,
    openedAt: Date,
    createdBy: { type: mongoose.Schema.Types.ObjectId, ref: "User" },
  },
  { timestamps: true },
);

invitationSchema.index({ event: 1, email: 1 });

export default mongoose.models.Invitation || mongoose.model("Invitation", invitationSchema);
