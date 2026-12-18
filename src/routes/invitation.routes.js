import express from "express";
import rateLimit from "express-rate-limit";
import { authenticate, authorize } from "../middlewares/auth.middleware.js";
import {
  listInvitations,
  createInvitations,
  resendInvitation,
  revokeInvitation,
  getInvitationByToken,
  registerInvitation,
} from "../controllers/invitation.controller.js";

const router = express.Router();

/* Private links are unguessable, but rate-limit anyway so tokens can't be brute-forced */
const publicLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 60,
  standardHeaders: true,
  legacyHeaders: false,
  message: { message: "Too many attempts. Try again later." },
});

/* ========= PUBLIC (private invitation link) ========= */
router.get("/public/:token", publicLimiter, getInvitationByToken);
router.post("/public/:token/register", publicLimiter, registerInvitation);

/* ========= ORGANIZER ========= */
router.get("/event/:eventId", authenticate, authorize("organizer"), listInvitations);
router.post("/event/:eventId", authenticate, authorize("organizer"), createInvitations);
router.post("/:id/resend", authenticate, authorize("organizer"), resendInvitation);
router.post("/:id/revoke", authenticate, authorize("organizer"), revokeInvitation);

export default router;
