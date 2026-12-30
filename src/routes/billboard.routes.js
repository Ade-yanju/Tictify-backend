import express from "express";
import rateLimit from "express-rate-limit";
import {
  getPlans, createBooking, billboardImageUpload, paystackCallback, getBooking, getLive, track,
} from "../controllers/billboard.controller.js";

const router = express.Router();

const bookingLimiter = rateLimit({
  windowMs: 60 * 60 * 1000,
  limit: 8,
  standardHeaders: "draft-7",
  legacyHeaders: false,
  message: { message: "Too many booking attempts. Please try again in an hour." },
});
const lookupLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 120,
  standardHeaders: "draft-7",
  legacyHeaders: false,
  message: { message: "Too many requests. Please wait a few minutes." },
});

router.get("/plans", getPlans);
router.get("/live", getLive);
router.post("/track", express.text({ type: "text/plain", limit: "8kb" }), track);
router.post("/bookings", bookingLimiter, billboardImageUpload, createBooking);
router.get("/bookings/:reference", lookupLimiter, getBooking);
router.get("/callback", paystackCallback);

export default router;
