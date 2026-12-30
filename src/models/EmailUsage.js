import mongoose from "mongoose";

/* How many emails each provider has sent today. Used to keep the
   last few sends of the day free for withdrawal codes, so a rush of
   ticket emails can't use up the provider's whole daily allowance. */
const emailUsageSchema = new mongoose.Schema(
  {
    day: { type: String, required: true }, // YYYY-MM-DD in EMAIL_QUOTA_TIMEZONE
    provider: { type: String, required: true }, // key from emailProviders (smtp, mailjet, ...)
    count: { type: Number, default: 0 },
  },
  { timestamps: true },
);

emailUsageSchema.index({ day: 1, provider: 1 }, { unique: true });
// Old days are no longer needed after a month
emailUsageSchema.index({ createdAt: 1 }, { expireAfterSeconds: 35 * 24 * 60 * 60 });

export default mongoose.models.EmailUsage || mongoose.model("EmailUsage", emailUsageSchema);
