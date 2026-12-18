import express from "express";
import { getActiveAd, trackAd } from "../controllers/ad.controller.js";

const router = express.Router();

router.get("/active", getActiveAd);
router.post("/:id/view", trackAd("views"));
router.post("/:id/click", trackAd("clicks"));

export default router;
