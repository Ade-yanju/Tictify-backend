import crypto from "crypto";
import mongoose from "mongoose";
import QRCode from "qrcode";
import Invitation from "../models/Invitation.js";
import Ticket from "../models/Ticket.js";
import { findEventByIdOrSlug } from "../utils/resolveEvent.js";
import { sendEmail } from "../services/email.service.js";
import { emailTicketToGuest } from "./webhook.controller.js";
import {
  validateAnswers,
  normalizeEmail,
  normalizePhone,
  escapeHtml,
} from "../utils/registration.js";

const FRONTEND = process.env.FRONTEND_URL || "https://www.tictify.ng";
const KINDS = ["INVITE", "COMPLIMENTARY", "PARTNER"];
const KIND_LABEL = { INVITE: "Private invitation", COMPLIMENTARY: "Complimentary", PARTNER: "Partner" };
const ALLOCATION_KEY = { INVITE: "invite", COMPLIMENTARY: "complimentary", PARTNER: "partner" };

const inviteLink = (token) => `${FRONTEND}/invite/${token}`;
const newToken = () => crypto.randomBytes(24).toString("base64url");

function escapeRegex(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

async function loadOwnedEvent(req, res) {
  const event = await findEventByIdOrSlug(req.params.eventId);
  if (!event || String(event.organizer) !== String(req.user._id)) {
    res.status(404).json({ message: "Event not found" });
    return null;
  }
  return event;
}

function publicInvitation(invite, { withLink = false } = {}) {
  return {
    id: invite._id,
    kind: invite.kind,
    kindLabel: KIND_LABEL[invite.kind],
    name: invite.name || "",
    email: invite.email || "",
    phone: invite.phone || "",
    note: invite.note || "",
    status: invite.status === "REGISTERING" ? "PENDING" : invite.status,
    ticket: invite.ticket || null,
    registeredAt: invite.registeredAt,
    sentAt: invite.sentAt,
    openedAt: invite.openedAt,
    createdAt: invite.createdAt,
    ...(withLink && invite.token ? { link: inviteLink(invite.token) } : {}),
  };
}

async function sendInvitationEmail(invite, event) {
  if (!invite.email) return false;
  const first = invite.name ? escapeHtml(invite.name.split(" ")[0]) : "there";
  const result = await sendEmail({
    to: invite.email,
    subject: `You're invited: ${event.title}`,
    html: `
      <div style="font-family:sans-serif;max-width:600px;margin:auto;padding:30px;border:1px solid #eee;border-radius:16px;background:#fafafa;">
        <h2 style="color:#1a1a1a;margin-top:0;">Hi ${first}, you're invited ✉️</h2>
        <p style="color:#333;line-height:1.6;">You have a personal invitation to <strong>${escapeHtml(event.title)}</strong>.</p>
        <div style="background:#fff;padding:20px;border-radius:12px;margin:20px 0;border-left:4px solid #E8C96A;">
          <p style="margin:4px 0;"><strong>Date:</strong> ${event.date ? new Date(event.date).toDateString() : "—"}</p>
          <p style="margin:4px 0;"><strong>Location:</strong> ${escapeHtml(event.location || "—")}</p>
        </div>
        <p style="color:#333;line-height:1.6;">Complete your registration with the private link below to receive your personal QR ticket. This link is for you only and works once.</p>
        <a href="${inviteLink(invite.token)}" style="display:inline-block;background:#E8C96A;color:#000;padding:13px 26px;text-decoration:none;border-radius:50px;font-weight:bold;">Register now</a>
        <p style="font-size:12px;color:#999;margin-top:26px;">Please don't forward this email — the link is personal to you.</p>
      </div>`,
  }).catch((error) => {
    console.error("INVITATION EMAIL FAILED:", error.message);
    return null;
  });
  if (result?.success) {
    await Invitation.updateOne({ _id: invite._id }, { sentAt: new Date() });
    return true;
  }
  return false;
}

/* ================= ORGANIZER ================= */

/* GET /api/invitations/event/:eventId */
export const listInvitations = async (req, res) => {
  try {
    const event = await loadOwnedEvent(req, res);
    if (!event) return;
    const page = Math.max(1, parseInt(req.query.page, 10) || 1);
    const perPage = Math.min(100, Math.max(1, parseInt(req.query.perPage, 10) || 25));

    const filter = { event: event._id };
    if (KINDS.includes(req.query.kind)) filter.kind = req.query.kind;
    if (["PENDING", "REGISTERED", "REVOKED"].includes(req.query.status)) {
      filter.status = req.query.status === "PENDING" ? { $in: ["PENDING", "REGISTERING"] } : req.query.status;
    }
    const q = String(req.query.q || "").trim().slice(0, 80);
    if (q) {
      const rx = new RegExp(escapeRegex(q), "i");
      filter.$or = [{ name: rx }, { email: rx }, { phone: rx }, { note: rx }];
    }

    const [invites, total, counts] = await Promise.all([
      Invitation.find(filter).select("+token").sort({ createdAt: -1 }).skip((page - 1) * perPage).limit(perPage).lean(),
      Invitation.countDocuments(filter),
      Invitation.aggregate([
        { $match: { event: event._id } },
        { $group: { _id: { kind: "$kind", status: "$status" }, count: { $sum: 1 } } },
      ]),
    ]);

    const summary = Object.fromEntries(KINDS.map((k) => [k, { total: 0, pending: 0, registered: 0, revoked: 0, limit: event.inviteAllocations?.[ALLOCATION_KEY[k]] || 0 }]));
    for (const row of counts) {
      const s = summary[row._id.kind];
      if (!s) continue;
      if (row._id.status === "REVOKED") s.revoked += row.count;
      else {
        s.total += row.count;
        if (row._id.status === "REGISTERED") s.registered += row.count;
        else s.pending += row.count;
      }
    }

    return res.json({
      event: { id: event._id, title: event.title, inviteAllocations: event.inviteAllocations || {} },
      invitations: invites.map((i) => publicInvitation(i, { withLink: true })),
      meta: { total, page, perPage, pageCount: Math.ceil(total / perPage) },
      summary,
    });
  } catch (error) {
    console.error("LIST INVITATIONS ERROR:", error);
    return res.status(500).json({ message: "Unable to load invitations" });
  }
};

/* POST /api/invitations/event/:eventId
   body: { guests: [{ name, email, phone, note }], kind, sendEmail } */
export const createInvitations = async (req, res) => {
  try {
    const event = await loadOwnedEvent(req, res);
    if (!event) return;
    if (["ENDED", "CANCELLED"].includes(event.status)) {
      return res.status(400).json({ message: "You can't invite guests to an event that has ended or been cancelled" });
    }

    const kind = KINDS.includes(req.body?.kind) ? req.body.kind : "INVITE";
    const guests = Array.isArray(req.body?.guests) ? req.body.guests.slice(0, 500) : [];
    if (!guests.length) return res.status(400).json({ message: "Add at least one guest" });

    /* Clean and de-duplicate the batch itself */
    const clean = [];
    const seenEmails = new Set();
    const problems = [];
    for (const [index, raw] of guests.entries()) {
      const name = String(raw?.name || "").trim().slice(0, 120);
      const rawEmail = String(raw?.email || "").trim();
      const email = rawEmail ? normalizeEmail(rawEmail) : "";
      const phone = raw?.phone ? normalizePhone(raw.phone) : "";
      if (!name && !email) { problems.push(`Row ${index + 1}: needs a name or email`); continue; }
      if (rawEmail && !email) { problems.push(`Row ${index + 1}: "${rawEmail}" is not a valid email`); continue; }
      if (email && seenEmails.has(email)) { problems.push(`Row ${index + 1}: ${email} is listed twice`); continue; }
      if (email) seenEmails.add(email);
      clean.push({ name, email, phone, note: String(raw?.note || "").trim().slice(0, 300) });
    }

    /* Already invited (not revoked) for this event → skip */
    if (seenEmails.size) {
      const existing = await Invitation.find({
        event: event._id,
        email: { $in: [...seenEmails] },
        status: { $ne: "REVOKED" },
      }).select("email").lean();
      const taken = new Set(existing.map((e) => e.email));
      for (let i = clean.length - 1; i >= 0; i -= 1) {
        if (clean[i].email && taken.has(clean[i].email)) {
          problems.push(`${clean[i].email} already has an invitation for this event`);
          clean.splice(i, 1);
        }
      }
    }
    if (!clean.length) return res.status(400).json({ message: problems.join(". ") || "No valid guests to invite", problems });

    /* Allocation cap for this kind (0 = no cap) */
    const limit = event.inviteAllocations?.[ALLOCATION_KEY[kind]] || 0;
    if (limit > 0) {
      const used = await Invitation.countDocuments({ event: event._id, kind, status: { $ne: "REVOKED" } });
      if (used + clean.length > limit) {
        return res.status(400).json({
          message: `${KIND_LABEL[kind]} allocation is ${limit}. ${Math.max(0, limit - used)} left — raise the allocation in event settings to add more.`,
        });
      }
    }

    const docs = await Invitation.insertMany(
      clean.map((g) => ({
        ...g,
        email: g.email || undefined,
        kind,
        event: event._id,
        organizer: event.organizer,
        token: newToken(),
        createdBy: req.user._id,
      })),
    );

    let emailed = 0;
    if (req.body?.sendEmail) {
      const results = await Promise.all(docs.map((invite) => sendInvitationEmail(invite, event)));
      emailed = results.filter(Boolean).length;
    }

    return res.status(201).json({
      message: `${docs.length} ${KIND_LABEL[kind].toLowerCase()}${docs.length === 1 ? "" : "s"} created${req.body?.sendEmail ? `, ${emailed} emailed` : ""}`,
      invitations: docs.map((d) => publicInvitation(d.toObject(), { withLink: true })),
      problems,
    });
  } catch (error) {
    console.error("CREATE INVITATIONS ERROR:", error);
    return res.status(500).json({ message: "Unable to create invitations" });
  }
};

async function loadOwnedInvitation(req, res) {
  if (!mongoose.isValidObjectId(req.params.id)) {
    res.status(404).json({ message: "Invitation not found" });
    return null;
  }
  const invite = await Invitation.findById(req.params.id).select("+token").populate("event");
  if (!invite || !invite.event || String(invite.event.organizer) !== String(req.user._id)) {
    res.status(404).json({ message: "Invitation not found" });
    return null;
  }
  return invite;
}

/* POST /api/invitations/:id/resend — re-email the link (or the ticket once registered) */
export const resendInvitation = async (req, res) => {
  try {
    const invite = await loadOwnedInvitation(req, res);
    if (!invite) return;
    if (invite.status === "REVOKED") return res.status(400).json({ message: "This invitation was revoked" });
    if (invite.status === "REGISTERED" && invite.ticket) {
      const ticket = await Ticket.findById(invite.ticket).select("paymentRef").lean();
      if (ticket) await emailTicketToGuest(ticket.paymentRef);
      return res.json({ message: "Ticket re-sent to the guest" });
    }
    if (!invite.email) return res.status(400).json({ message: "No email on this invitation — copy the link and share it directly" });
    const ok = await sendInvitationEmail(invite, invite.event);
    return ok
      ? res.json({ message: `Invitation emailed to ${invite.email}` })
      : res.status(502).json({ message: "Email could not be sent right now. Copy the link and share it directly." });
  } catch (error) {
    console.error("RESEND INVITATION ERROR:", error);
    return res.status(500).json({ message: "Unable to resend invitation" });
  }
};

/* POST /api/invitations/:id/revoke — kills the link and any ticket issued from it */
export const revokeInvitation = async (req, res) => {
  try {
    const invite = await loadOwnedInvitation(req, res);
    if (!invite) return;
    if (invite.status === "REVOKED") return res.json({ message: "Already revoked" });
    invite.status = "REVOKED";
    invite.revokedAt = new Date();
    await invite.save();
    if (invite.ticket) {
      await Ticket.updateOne({ _id: invite.ticket }, { voided: true, voidedAt: new Date() });
    }
    return res.json({ message: invite.ticket ? "Invitation revoked and ticket cancelled" : "Invitation revoked" });
  } catch (error) {
    console.error("REVOKE INVITATION ERROR:", error);
    return res.status(500).json({ message: "Unable to revoke invitation" });
  }
};

/* ================= PUBLIC (private link) ================= */

async function findByToken(token) {
  const value = String(token || "");
  if (!/^[A-Za-z0-9_-]{20,64}$/.test(value)) return null;
  return Invitation.findOne({ token: value }).select("+token").populate("event");
}

/* GET /api/invitations/public/:token */
export const getInvitationByToken = async (req, res) => {
  try {
    const invite = await findByToken(req.params.token);
    if (!invite || !invite.event) return res.status(404).json({ message: "This invitation link is not valid" });
    if (invite.status === "REVOKED") return res.status(410).json({ message: "This invitation has been withdrawn by the organizer" });

    if (!invite.openedAt) Invitation.updateOne({ _id: invite._id }, { openedAt: new Date() }).catch(() => {});

    const event = invite.event;
    let reference = null;
    if (invite.status === "REGISTERED" && invite.ticket) {
      reference = (await Ticket.findById(invite.ticket).select("paymentRef").lean())?.paymentRef || null;
    }
    return res.json({
      status: invite.status === "REGISTERING" ? "PENDING" : invite.status,
      reference,
      kindLabel: KIND_LABEL[invite.kind],
      guest: { name: invite.name || "", email: invite.email || "", phone: invite.phone || "", emailLocked: Boolean(invite.email) },
      event: {
        title: event.title,
        date: event.date,
        endDate: event.endDate,
        location: event.location,
        banner: event.banner,
        bannerFit: event.bannerFit,
        ended: event.status === "CANCELLED" || new Date(event.endDate) <= new Date(),
        questions: event.registrationQuestions || [],
      },
    });
  } catch (error) {
    console.error("GET INVITATION ERROR:", error);
    return res.status(500).json({ message: "Unable to load invitation" });
  }
};

/* POST /api/invitations/public/:token/register
   body: { fullName, email, phone, answers } */
export const registerInvitation = async (req, res) => {
  let claimed = null;
  try {
    const invite = await findByToken(req.params.token);
    if (!invite || !invite.event) return res.status(404).json({ message: "This invitation link is not valid" });
    const event = invite.event;
    if (invite.status === "REVOKED") return res.status(410).json({ message: "This invitation has been withdrawn by the organizer" });
    if (invite.status === "REGISTERED") return res.status(409).json({ message: "This invitation has already been used to register" });
    if (event.status === "CANCELLED" || new Date(event.endDate) <= new Date()) {
      return res.status(400).json({ message: "This event is no longer accepting registrations" });
    }

    const fullName = String(req.body?.fullName || "").trim().replace(/\s+/g, " ").slice(0, 120);
    const email = normalizeEmail(req.body?.email);
    const phone = normalizePhone(req.body?.phone);
    if (fullName.length < 3 || !fullName.includes(" ")) {
      return res.status(400).json({ message: "Enter your full name (first and last), as it appears on your ID" });
    }
    if (!email) return res.status(400).json({ message: "Enter a valid email address" });
    if (!phone) return res.status(400).json({ message: "Enter an active phone/WhatsApp number" });
    if (invite.email && invite.email !== email) {
      return res.status(403).json({ message: "This invitation was issued to a different email address" });
    }
    const checked = validateAnswers(event.registrationQuestions || [], req.body?.answers);
    if (checked.error) return res.status(400).json({ message: checked.error });

    /* One registration per email per event (public or private) */
    const duplicate = await Ticket.exists({
      event: event._id,
      buyerEmail: new RegExp(`^${escapeRegex(email)}$`, "i"),
      voided: { $ne: true },
    });
    if (duplicate) {
      return res.status(409).json({ message: "This email is already registered for this event" });
    }

    /* Atomic claim: two submissions of the same link can't both register */
    claimed = await Invitation.findOneAndUpdate(
      { _id: invite._id, status: "PENDING" },
      { status: "REGISTERING" },
      { new: true },
    );
    if (!claimed) return res.status(409).json({ message: "This invitation is already being used — refresh the page" });

    const qrCode = crypto.randomBytes(16).toString("hex");
    const qrImage = await QRCode.toDataURL(qrCode);
    const reference = `INV-${String(invite._id).toUpperCase()}`;

    const ticket = await Ticket.create({
      event: event._id,
      organizer: event.organizer,
      salesOrganizer: event.organizer,
      buyerEmail: email,
      guestName: fullName,
      guestPhone: phone,
      registrationAnswers: checked.answers,
      guestKind: invite.kind,
      invitation: invite._id,
      qrCode,
      qrImage,
      ticketType: KIND_LABEL[invite.kind],
      paymentRef: reference,
      amountPaid: 0,
      currency: "NGN",
      scanned: false,
      groupSize: 1,
      admittedCount: 0,
    });

    await Invitation.updateOne(
      { _id: invite._id },
      { status: "REGISTERED", ticket: ticket._id, registeredAt: new Date(), name: invite.name || fullName, phone: invite.phone || phone, email: invite.email || email },
    );
    claimed = null;

    emailTicketToGuest(reference);
    return res.status(201).json({ message: "You're registered! Your QR ticket is on its way to your email.", reference });
  } catch (error) {
    if (claimed) await Invitation.updateOne({ _id: claimed._id, status: "REGISTERING" }, { status: "PENDING" }).catch(() => {});
    console.error("REGISTER INVITATION ERROR:", error);
    return res.status(500).json({ message: "Registration failed. Please try again." });
  }
};
