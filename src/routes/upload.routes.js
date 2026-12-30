import express from "express";
import { cloudinaryConfigured } from "../config/cloudinary.js";
import { authenticate, authorize } from "../middlewares/auth.middleware.js";
import { singleImage, uploadSafeImage } from "../utils/imageUpload.js";

const router = express.Router();

/* Every upload here goes through singleImage (real JPEG/PNG/WebP/GIF
   bytes only, no SVG, no hidden code) and is re-encoded by Cloudinary. */
function imageRoute(folder, label) {
  return async (req, res) => {
    try {
      if (!cloudinaryConfigured) {
        return res.status(503).json({ message: "Image uploads are temporarily unavailable" });
      }
      const url = await uploadSafeImage(req.file.buffer, folder);
      return res.json({ url });
    } catch (err) {
      if (err?.httpStatus === 400) return res.status(400).json({ message: err.message });
      console.error(`${label} UPLOAD ERROR:`, err.message);
      return res.status(500).json({ message: "Upload failed" });
    }
  };
}

/* POST /api/uploads/banner — organizer-only, returns { url } */
router.post(
  "/banner",
  authenticate,
  authorize("organizer"),
  singleImage("image", { required: true }),
  imageRoute("tictify/banners", "BANNER"),
);

/* POST /api/uploads/avatar — organizer profile picture */
router.post(
  "/avatar",
  authenticate,
  authorize("organizer"),
  singleImage("image", { required: true }),
  imageRoute("tictify/profiles", "PROFILE IMAGE"),
);

export default router;
