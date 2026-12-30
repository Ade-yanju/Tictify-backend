import mongoose from "mongoose";

/* Pop-up advert shown to visitors when they open the app.
   The image is the clickable creative; clicking it sends the
   visitor to `destinationUrl`. */
const adSchema = new mongoose.Schema(
  {
    title: { type: String, required: true, trim: true, maxlength: 120 },
    description: { type: String, trim: true, maxlength: 1000, default: "" },
    imageUrl: { type: String, required: true, trim: true },
    destinationUrl: { type: String, required: true, trim: true },
    ctaLabel: { type: String, trim: true, maxlength: 40, default: "Learn more" },
    active: { type: Boolean, default: true, index: true },
    startsAt: { type: Date, default: null },
    endsAt: { type: Date, default: null },
    priority: { type: Number, default: 0 }, // old numeric priority, no longer used
    /* Pop-up priority level, set by an admin. Separate from the billboard,
       whose airtime follows payment. See AD_LEVELS in ad.controller. */
    level: { type: String, enum: ["low", "normal", "high", "top"], default: "normal" },
    /* Which audience sees it: everyone, or only on public pages. */
    audience: { type: String, enum: ["all", "public"], default: "public" },
    views: { type: Number, default: 0 },
    clicks: { type: Number, default: 0 },
    createdBy: { type: mongoose.Schema.Types.ObjectId, ref: "User" },
  },
  { timestamps: true },
);

adSchema.index({ active: 1, priority: -1, createdAt: -1 });

export default mongoose.models.Ad || mongoose.model("Ad", adSchema);
