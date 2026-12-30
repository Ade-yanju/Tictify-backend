import mongoose from "mongoose";
import Ad from "../models/Ad.js";
import { cloudinaryConfigured } from "../config/cloudinary.js";
import { singleImage, uploadSafeImage, safeImageUrl } from "../utils/imageUpload.js";

/* Real JPEG/PNG/WebP/GIF only (see utils/imageUpload.js) */
export const adUploadMiddleware = singleImage("image", { required: true });

function safeUrl(value) {
  const text = String(value || "").trim();
  if (!text) return "";
  if (text.startsWith("/") && !text.startsWith("//")) return text; // in-app path
  try {
    const url = new URL(text);
    return ["http:", "https:"].includes(url.protocol) ? url.toString() : "";
  } catch {
    return "";
  }
}

function optionalDate(value) {
  if (!value) return null;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? undefined : date;
}

function readAdBody(body = {}, partial = false) {
  const out = {};
  const errors = [];
  const has = (key) => Object.prototype.hasOwnProperty.call(body, key);

  if (!partial || has("title")) {
    out.title = String(body.title || "").trim();
    if (!out.title) errors.push("Title is required");
  }
  if (!partial || has("description")) out.description = String(body.description || "").trim();
  if (!partial || has("imageUrl")) {
    out.imageUrl = safeImageUrl(body.imageUrl, { allowPath: true });
    if (!out.imageUrl) errors.push("A valid image is required (an https link or an uploaded image)");
  }
  if (!partial || has("destinationUrl")) {
    out.destinationUrl = safeUrl(body.destinationUrl);
    if (!out.destinationUrl) errors.push("Destination must be an http(s) link or an in-app path like /events");
  }
  if (has("ctaLabel")) out.ctaLabel = String(body.ctaLabel || "").trim() || "Learn more";
  if (has("active")) out.active = Boolean(body.active);
  if (has("level")) {
    if (!AD_LEVELS[body.level]) errors.push("Choose a priority level: Low, Normal, High or Top");
    else out.level = body.level;
  }
  if (has("audience")) out.audience = body.audience === "all" ? "all" : "public";
  for (const key of ["startsAt", "endsAt"]) {
    if (has(key)) {
      const date = optionalDate(body[key]);
      if (date === undefined) errors.push(`${key} is not a valid date`);
      else out[key] = date;
    }
  }
  if (out.startsAt && out.endsAt && out.endsAt < out.startsAt) errors.push("End date must be after start date");
  return { data: out, errors };
}

/* ---------- PRIORITY LEVELS ----------
   When several pop-ups are live, each visit shows one, picked in
   proportion to its level's share. */
export const AD_LEVELS = {
  low: { label: "Low", shares: 1 },
  normal: { label: "Normal", shares: 2 },
  high: { label: "High", shares: 4 },
  top: { label: "Top", shares: 8 },
};
export const levelOf = (ad) => (AD_LEVELS[ad?.level] ? ad.level : "normal");
export const sharesOf = (ad) => AD_LEVELS[levelOf(ad)].shares;

/* Each live ad's share of showings, in percent (rounded to 0.1) */
export function liveShares(ads) {
  const total = ads.reduce((s, a) => s + sharesOf(a), 0);
  return Object.fromEntries(ads.map((a) => [String(a._id), total ? Math.round((sharesOf(a) / total) * 1000) / 10 : 0]));
}

/* One ad, picked in proportion to its level */
export function pickByLevel(ads, random = Math.random) {
  const total = ads.reduce((s, a) => s + sharesOf(a), 0);
  if (!total) return null;
  let roll = random() * total;
  for (const a of ads) {
    roll -= sharesOf(a);
    if (roll < 0) return a;
  }
  return ads[ads.length - 1];
}

/* ---------- ADMIN ---------- */
export const adminListAds = async (req, res) => {
  try {
    const page = Math.max(1, Number.parseInt(req.query.page, 10) || 1);
    const perPage = Math.min(50, Math.max(1, Number.parseInt(req.query.perPage, 10) || 10));
    const [ads, total, live] = await Promise.all([
      Ad.find().sort({ createdAt: -1 }).skip((page - 1) * perPage).limit(perPage).lean(),
      Ad.countDocuments(),
      Ad.find(liveFilter()).select("_id level").lean(),
    ]);
    return res.json({
      ads: ads.map((a) => ({ ...a, level: levelOf(a) })),
      live: { count: live.length, shares: liveShares(live) },
      levels: AD_LEVELS,
      meta: { total, page, perPage, pageCount: Math.ceil(total / perPage) },
    });
  } catch (error) {
    console.error("ADMIN LIST ADS ERROR:", error);
    return res.status(500).json({ message: "Unable to load ads" });
  }
};

export const adminCreateAd = async (req, res) => {
  const { data, errors } = readAdBody(req.body);
  if (errors.length) return res.status(400).json({ message: errors.join(". ") });
  try {
    const ad = await Ad.create({ ...data, createdBy: req.user?._id || req.user?.id });
    return res.status(201).json({ ad });
  } catch (error) {
    console.error("ADMIN CREATE AD ERROR:", error);
    return res.status(500).json({ message: "Unable to create ad" });
  }
};

export const adminUpdateAd = async (req, res) => {
  if (!mongoose.isValidObjectId(req.params.id)) return res.status(404).json({ message: "Ad not found" });
  const { data, errors } = readAdBody(req.body, true);
  if (errors.length) return res.status(400).json({ message: errors.join(". ") });
  try {
    const ad = await Ad.findByIdAndUpdate(req.params.id, { $set: data }, { new: true, runValidators: true });
    if (!ad) return res.status(404).json({ message: "Ad not found" });
    return res.json({ ad });
  } catch (error) {
    console.error("ADMIN UPDATE AD ERROR:", error);
    return res.status(500).json({ message: "Unable to update ad" });
  }
};

export const adminDeleteAd = async (req, res) => {
  if (!mongoose.isValidObjectId(req.params.id)) return res.status(404).json({ message: "Ad not found" });
  try {
    const ad = await Ad.findByIdAndDelete(req.params.id);
    if (!ad) return res.status(404).json({ message: "Ad not found" });
    return res.json({ ok: true });
  } catch (error) {
    console.error("ADMIN DELETE AD ERROR:", error);
    return res.status(500).json({ message: "Unable to delete ad" });
  }
};

export const adminUploadAdImage = async (req, res) => {
  try {
    if (!cloudinaryConfigured) return res.status(503).json({ message: "Image uploads are not configured (Cloudinary credentials missing)" });
    const url = await uploadSafeImage(req.file.buffer, "tictify/ads");
    return res.json({ url });
  } catch (error) {
    if (error?.httpStatus === 400) return res.status(400).json({ message: error.message });
    console.error("AD IMAGE UPLOAD ERROR:", error.message);
    return res.status(500).json({ message: "Upload failed" });
  }
};

/* ---------- PUBLIC ---------- */
function liveFilter(now = new Date()) {
  return {
    active: true,
    $and: [
      { $or: [{ startsAt: null }, { startsAt: { $lte: now } }] },
      { $or: [{ endsAt: null }, { endsAt: { $gte: now } }] },
    ],
  };
}

/* GET /api/ads/active — the live pop-ups with their level shares.
   The browser picks one per visit in proportion to its shares; `ad` is a
   server-side pick for older versions of the site. */
export const getActiveAd = async (req, res) => {
  try {
    const rows = await Ad.find(liveFilter())
      .sort({ createdAt: -1 })
      .limit(50)
      .select("title description imageUrl destinationUrl ctaLabel audience level updatedAt")
      .lean();
    const ads = rows.map((a) => ({ ...a, level: levelOf(a), shares: sharesOf(a) }));
    res.set("Cache-Control", "public, max-age=60");
    return res.json({ ad: pickByLevel(ads), ads });
  } catch (error) {
    console.error("ACTIVE AD ERROR:", error);
    return res.json({ ad: null });
  }
};

/* POST /api/ads/:id/view | /api/ads/:id/click — lightweight counters. */
export const trackAd = (field) => async (req, res) => {
  if (!mongoose.isValidObjectId(req.params.id)) return res.status(204).end();
  try {
    await Ad.updateOne({ _id: req.params.id }, { $inc: { [field]: 1 } });
  } catch (error) {
    console.error("AD TRACK ERROR:", error.message);
  }
  return res.status(204).end();
};
