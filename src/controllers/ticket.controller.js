import crypto from "crypto";
import mongoose from "mongoose";
import QRCode from "qrcode";
import Ticket from "../models/Ticket.js";
import Payment from "../models/Payment.js";
import { findEventByIdOrSlug } from "../utils/resolveEvent.js";
import { sendEmail } from "../services/email.service.js";
import { gateStaffEventMatches } from "../middlewares/gate.middleware.js";
import { referenceCandidates } from "../utils/ticketReference.js";
import { GUEST_DOCUMENT_FIELDS, GUEST_KIND_LABELS, buildGuestDocument, guestFilter } from "../utils/guestList.js";
import User from "../models/User.js";

/* Public base URL of THIS backend — used for QR image links in emails
   (email clients block base64 data-URI images) */
const PUBLIC_API =
  process.env.BACKEND_URL || "https://tictify-backend.onrender.com";

/* =====================================================
   🚪 LIVE GATE STATS — admitted vs sold, polled during
   the event by the scanner page (organizer only)
===================================================== */
export const getGateStats = async (req, res) => {
  try {
    const { eventId } = req.params;
    const event = await findEventByIdOrSlug(eventId);
    const isAdmin = req.user?.role === "admin";
    if (
      !event ||
      !gateStaffEventMatches(req, event?._id) ||
      (!isAdmin && event.organizer.toString() !== req.user._id.toString())
    ) {
      return res.status(403).json({ message: "Access denied" });
    }

    const agg = await Ticket.aggregate([
      { $match: { event: event._id, voided: { $ne: true } } },
      {
        $group: {
          _id: null,
          ticketsSold: { $sum: { $ifNull: ["$quantity", 1] } },
          guestsExpected: { $sum: { $ifNull: ["$groupSize", 1] } },
          guestsAdmitted: { $sum: { $ifNull: ["$admittedCount", 0] } },
          guestsInside: { $sum: { $ifNull: ["$insideCount", 0] } },
        },
      },
    ]);

    const s = agg[0] || { ticketsSold: 0, guestsExpected: 0, guestsAdmitted: 0, guestsInside: 0 };
    return res.json({
      eventTitle: event.title,
      allowReentry: Boolean(event.allowReentry),
      guestsInside: s.guestsInside || 0,
      guestsExpected: s.guestsExpected,
      guestsAdmitted: s.guestsAdmitted,
      guestsRemaining: Math.max(0, s.guestsExpected - s.guestsAdmitted),
      ...(req.user?.role === "gate_staff" ? {} : { ticketsSold: s.ticketsSold }),
    });
  } catch (err) {
    console.error("GATE STATS ERROR:", err);
    return res.status(500).json({ message: "Failed to load gate stats" });
  }
};

/* =====================================================
   📣 PROMOTER LEADERBOARD — sales per ?ref= code
   (organizer only, per event)
===================================================== */
export const getPromoterStats = async (req, res) => {
  try {
    const { eventId } = req.params;
    const event = await findEventByIdOrSlug(eventId);
    if (!event || event.organizer.toString() !== req.user._id.toString()) {
      return res.status(403).json({ message: "Access denied" });
    }

    const promoters = await Payment.aggregate([
      {
        $match: {
          event: event._id,
          status: "SUCCESS",
          countsAsTicketSale: { $ne: false },
          promoter: { $exists: true, $nin: [null, ""] },
        },
      },
      {
        $group: {
          _id: "$promoter",
          ticketsSold: { $sum: 1 },
          revenue: { $sum: "$organizerAmount" },
        },
      },
      { $sort: { ticketsSold: -1 } },
      { $limit: 50 },
    ]);

    const direct = await Payment.countDocuments({
      event: event._id,
      status: "SUCCESS",
      countsAsTicketSale: { $ne: false },
      $or: [{ promoter: { $exists: false } }, { promoter: null }, { promoter: "" }],
    });

    return res.json({
      eventTitle: event.title,
      promoters: promoters.map((p) => ({
        code: p._id,
        ticketsSold: p.ticketsSold,
        revenue: p.revenue,
      })),
      directSales: direct,
    });
  } catch (err) {
    console.error("PROMOTER STATS ERROR:", err);
    return res.status(500).json({ message: "Failed to load promoter stats" });
  }
};

/* =====================================================
   👥 GUEST LIST — paginated JSON + live summary
   GET /api/tickets/guests/:eventId
===================================================== */
export const getGuestList = async (req, res) => {
  try {
    const event = await findEventByIdOrSlug(req.params.eventId);
    if (!event || event.organizer.toString() !== req.user._id.toString()) {
      return res.status(403).json({ message: "Access denied" });
    }
    const page = Math.max(1, parseInt(req.query.page, 10) || 1);
    const perPage = Math.min(100, Math.max(1, parseInt(req.query.perPage, 10) || 25));
    const filter = guestFilter(event._id, req.query);

    const [guests, total, kinds, answerStats] = await Promise.all([
      Ticket.find(filter)
        .sort({ createdAt: -1 })
        .skip((page - 1) * perPage)
        .limit(perPage)
        .select("guestKind guestName buyerEmail guestPhone ticketType registrationAnswers groupSize admittedCount insideCount reentryCount scanned scannedAt voided paymentRef createdAt movements")
        .lean(),
      Ticket.countDocuments(filter),
      Ticket.aggregate([
        { $match: { event: event._id, voided: { $ne: true } } },
        {
          $group: {
            _id: { $ifNull: ["$guestKind", "PAID"] },
            tickets: { $sum: 1 },
            guests: { $sum: { $ifNull: ["$groupSize", 1] } },
            admitted: { $sum: { $ifNull: ["$admittedCount", 0] } },
            inside: { $sum: { $ifNull: ["$insideCount", 0] } },
            reentries: { $sum: { $ifNull: ["$reentryCount", 0] } },
          },
        },
      ]),
      Ticket.aggregate([
        { $match: { event: event._id, voided: { $ne: true } } },
        { $unwind: "$registrationAnswers" },
        { $group: { _id: { key: "$registrationAnswers.key", value: "$registrationAnswers.value" }, count: { $sum: 1 } } },
      ]),
    ]);

    const byKind = Object.fromEntries(["PAID", "INVITE", "COMPLIMENTARY", "PARTNER"].map((k) => [k, { tickets: 0, guests: 0, admitted: 0, inside: 0, reentries: 0 }]));
    for (const row of kinds) byKind[row._id] = { tickets: row.tickets, guests: row.guests, admitted: row.admitted, inside: row.inside, reentries: row.reentries };

    /* Breakdown for multiple-choice questions (meal, arrival, grills…) */
    const breakdowns = (event.registrationQuestions || [])
      .filter((q) => q.type === "select")
      .map((q) => ({
        key: q.key,
        label: q.label,
        counts: q.options.map((option) => ({
          option,
          count: answerStats.find((s) => s._id.key === q.key && s._id.value === option)?.count || 0,
        })),
      }));

    return res.json({
      event: { id: event._id, title: event.title, allowReentry: Boolean(event.allowReentry), questions: event.registrationQuestions || [], ticketTypes: (event.ticketTypes || []).map((t) => t.name) },
      guests: guests.map((g) => ({ ...g, guestKind: g.guestKind || "PAID", movements: (g.movements || []).slice(-5) })),
      meta: { total, page, perPage, pageCount: Math.ceil(total / perPage) },
      summary: { byKind, breakdowns },
    });
  } catch (err) {
    console.error("GUEST LIST ERROR:", err);
    return res.status(500).json({ message: "Unable to load guest list" });
  }
};

/* =====================================================
   📄 GUEST LIST DOCUMENT — every guest (name, email, phone,
   ticket) for the printable guest list (organizer only).
   Same filters as the guest screen.
   GET /api/tickets/guests/:eventId/document
===================================================== */
export const getGuestDocument = async (req, res) => {
  try {
    const event = await findEventByIdOrSlug(req.params.eventId);
    if (!event || event.organizer.toString() !== req.user._id.toString()) {
      return res.status(403).json({ message: "Access denied" });
    }
    const tickets = await Ticket.find(guestFilter(event._id, req.query)).select(GUEST_DOCUMENT_FIELDS).lean();
    const organizer = await User.findById(event.organizer).select("name").lean();
    const filters = { kind: req.query.kind || "", status: req.query.status || "", q: req.query.q || "", answer: req.query.answer || "", ticketType: req.query.ticketType || "" };
    res.setHeader("Cache-Control", "no-store");
    return res.json(buildGuestDocument({ event, organizerName: organizer?.name || "", tickets, filters }));
  } catch (err) {
    console.error("GUEST DOCUMENT ERROR:", err);
    return res.status(500).json({ message: "Could not build the guest list" });
  }
};

/* =====================================================
   📋 GUEST LIST EXPORT — CSV download (organizer only)
===================================================== */
export const exportGuestList = async (req, res) => {
  try {
    const { eventId } = req.params;
    const event = await findEventByIdOrSlug(eventId);
    if (!event || event.organizer.toString() !== req.user._id.toString()) {
      return res.status(403).json({ message: "Access denied" });
    }

    const filter = guestFilter(event._id, req.query);
    const tickets = await Ticket.find(filter).sort({ createdAt: 1 }).lean();
    const questions = event.registrationQuestions || [];

    /* Leading = + - @ would run as a formula in Excel — neutralise it. */
    const esc = (v) => {
      let text = String(v ?? "");
      if (/^[=+\-@]/.test(text)) text = `'${text}`;
      return `"${text.replace(/"/g, '""')}"`;
    };
    const answerOf = (t, key) => (t.registrationAnswers || []).find((a) => a.key === key)?.value || "";
    const rows = [
      [
        "Guest type", "Full name", "Email", "Phone", "Ticket Type",
        ...questions.map((q) => q.label),
        "Admits", "Admitted", "Inside now", "Re-entries", "Status", "Reference", "Registered",
      ].map(esc).join(","),
      ...tickets.map((t) =>
        [
          esc(GUEST_KIND_LABELS[t.guestKind || "PAID"]),
          esc(t.guestName || ""),
          esc(t.buyerEmail),
          esc(t.guestPhone || ""),
          esc(t.ticketType),
          ...questions.map((q) => esc(answerOf(t, q.key))),
          t.groupSize || 1,
          t.admittedCount || 0,
          t.insideCount || 0,
          t.reentryCount || 0,
          t.voided ? "REVOKED" : t.scanned ? "USED" : (t.admittedCount || 0) > 0 ? "PARTLY USED" : "VALID",
          esc(t.paymentRef),
          esc(t.createdAt ? new Date(t.createdAt).toISOString() : ""),
        ].join(","),
      ),
    ];

    res.setHeader("Content-Type", "text/csv; charset=utf-8");
    res.setHeader(
      "Content-Disposition",
      `attachment; filename="guestlist-${event.title.replace(/[^a-z0-9]/gi, "-").slice(0, 40)}.csv"`,
    );
    return res.send(rows.join("\n"));
  } catch (err) {
    console.error("GUEST EXPORT ERROR:", err);
    return res.status(500).json({ message: "Export failed" });
  }
};

/* =====================================================
   👛 TICKET WALLET — guest enters their email, we email
   every ticket they own (no enumeration: same response
   whether or not tickets exist)
===================================================== */
export const emailMyTickets = async (req, res) => {
  const neutral = {
    message:
      "If any tickets are linked to that email, they're on their way to your inbox.",
  };

  try {
    const email = String(req.body.email || "").trim().toLowerCase();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      return res.status(400).json({ message: "A valid email is required" });
    }

    const tickets = await Ticket.find({ buyerEmail: email })
      .populate("event", "title date location")
      .sort({ createdAt: -1 })
      .limit(20);

    if (tickets.length > 0) {
      const rows = tickets
        .map((t) => {
          const ev = t.event || {};
          const when = ev.date ? new Date(ev.date).toDateString() : "—";
          const admits =
            (t.groupSize || 1) > 1 ? ` · admits ${t.groupSize}` : "";
          return `
            <div style="background:#fff;padding:16px 20px;border-radius:12px;margin:10px 0;border-left:4px solid #E8C96A;">
              <p style="margin:0 0 4px;font-weight:bold;">${ev.title || "Event"}</p>
              <p style="margin:0 0 10px;color:#666;font-size:13px;">${when} · ${ev.location || ""} · ${t.ticketType || "Ticket"}${admits}</p>
              <a href="${process.env.FRONTEND_URL}/success/${t.paymentRef}"
                 style="display:inline-block;background:#E8C96A;color:#000;padding:9px 18px;border-radius:50px;text-decoration:none;font-weight:bold;font-size:13px;">
                Open ticket & QR code
              </a>
            </div>`;
        })
        .join("");

      sendEmail({
        to: email,
        subject: `Your Tictify wallet — ${tickets.length} ticket${tickets.length > 1 ? "s" : ""} 🎟️`,
        html: `
          <div style="font-family:sans-serif;max-width:600px;margin:auto;padding:30px;background:#f9fafb;border-radius:16px;">
            <h2 style="color:#1a1a1a;margin-top:0;">Your tickets, all in one place</h2>
            <p style="color:#666;">Here's everything linked to ${email}:</p>
            ${rows}
            <p style="font-size:12px;color:#999;margin-top:26px;">Show the QR code at the entrance — no printing needed. © ${new Date().getFullYear()} Tictify.</p>
          </div>
        `,
      }).catch((err) => console.error("Wallet email failed:", err.message));
    }

    return res.json(neutral);
  } catch (err) {
    console.error("MY TICKETS ERROR:", err);
    return res.json(neutral);
  }
};

/* =====================================================
   📧 SEND TICKET EMAIL (multi-provider: Brevo/Gmail SMTP,
   Resend, SendGrid, Mailgun — set EMAIL_PROVIDER in .env)
===================================================== */
export const sendTicketViaEmail = async (req, res) => {
  try {
    /* Force both inputs to plain text: an object here would turn the
       exact lookup below into a database pattern search. */
    const reference =
      typeof req.body?.reference === "string" ? req.body.reference.trim() : "";
    const email =
      typeof req.body?.email === "string" ? req.body.email.trim().toLowerCase() : "";

    if (!email || !reference) {
      return res
        .status(400)
        .json({ message: "Email and Reference are required" });
    }
    if (reference.length > 200 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      return res
        .status(400)
        .json({ message: "Enter a valid email and ticket reference" });
    }

    // 1. Fetch ticket & event data
    const ticket = await Ticket.findOne({ paymentRef: reference }).populate(
      "event",
    );
    if (!ticket) return res.status(404).json({ message: "Ticket not found" });

    const groupNote =
      (ticket.groupSize || 1) > 1
        ? `<p style="margin: 4px 0;"><strong>Admits:</strong> ${ticket.groupSize} guests on one QR code</p>`
        : "";

    // 2. Send through the configured provider (with auto-fallback)
    const result = await sendEmail({
      to: email,
      subject: `Your Ticket for ${ticket.event.title}`,
      html: `
        <div style="font-family: sans-serif; max-width: 600px; margin: auto; padding: 30px; border: 1px solid #f0f0f0; border-radius: 16px;">
          <h2 style="color: #1F0D33;">Success! Your ticket is ready.</h2>
          <p>Hi there, we've confirmed your purchase for <strong>${ticket.event.title}</strong>.</p>
          <div style="background: #f8f9fa; padding: 20px; border-radius: 12px; margin: 24px 0;">
             <p style="margin: 4px 0;"><strong>Ticket Type:</strong> ${ticket.ticketType}</p>
             ${groupNote}
             <p style="margin: 4px 0;"><strong>Date:</strong> ${new Date(ticket.event.date).toDateString()}</p>
             <p style="margin: 4px 0;"><strong>Location:</strong> ${ticket.event.location}</p>
             <p style="margin: 4px 0;"><strong>Reference:</strong> <code style="color: #B8952E;">${reference}</code></p>
          </div>
          <div style="text-align:center;background:#f8f9fa;padding:20px;border-radius:12px;margin:24px 0;">
            <p style="font-size:12px;color:#888;margin:0 0 10px;">Show this QR code at the entrance</p>
            <img src="${PUBLIC_API}/api/tickets/qr/${reference}" alt="Ticket QR" width="200" height="200" style="width:200px;height:200px;display:inline-block;" />
          </div>
          <a href="${process.env.FRONTEND_URL}/success/${reference}"
             style="display: inline-block; background: #E8C96A; color: #000; padding: 14px 28px; text-decoration: none; border-radius: 50px; font-weight: bold; text-align: center;">
             Access Your QR Code
          </a>
          <p style="font-size: 12px; color: #888; margin-top: 30px; text-align: center;">
            Powered by Tictify. Please have your QR code ready at the entrance.
          </p>
        </div>
      `,
    });

    if (result?.success === false) {
      return res.status(502).json({
        emailUnavailable: true,
        message:
          "Email delivery is unstable right now — please download your ticket instead. It works exactly the same at the gate.",
      });
    }

    await Ticket.updateOne(
      { paymentRef: reference },
      { emailedAt: new Date() },
    );

    return res.json({ success: true, message: "Email delivered successfully." });
  } catch (error) {
    console.error("CRITICAL EMAIL SYSTEM ERROR:", error);
    return res.status(500).json({ message: "Internal server failure." });
  }
};

/* =====================================================
   🖼️ QR IMAGE AS A REAL URL
   Gmail/Outlook strip base64 data-URI images from emails,
   so ticket emails point at this endpoint instead.
===================================================== */
export const getTicketQrImage = async (req, res) => {
  try {
    const ticket = await Ticket.findOne({ paymentRef: { $in: referenceCandidates(req.params.reference) } });
    if (!ticket || !ticket.qrCode) return res.status(404).send("Not found");

    const png = await QRCode.toBuffer(ticket.qrCode, {
      type: "png",
      width: 400,
      margin: 2,
    });

    res.setHeader("Content-Type", "image/png");
    res.setHeader("Cache-Control", "public, max-age=86400, immutable");
    /* ?download=1 saves it as a file: a plain link download works in
       more in-app browsers (WhatsApp, Instagram) than a generated PDF */
    if (req.query?.download) {
      const safeName = String(ticket.paymentRef).replace(/[^A-Za-z0-9_-]/g, "");
      res.setHeader("Content-Disposition", `attachment; filename="tictify-ticket-${safeName}.png"`);
    }
    return res.send(png);
  } catch (err) {
    console.error("QR IMAGE ERROR:", err);
    return res.status(500).send("QR unavailable");
  }
};

/* =====================================================
   GET TICKET BY PAYMENT REFERENCE
===================================================== */
export const getTicketByReference = async (req, res) => {
  try {
    const candidates = referenceCandidates(req.params.reference);
    if (!candidates.length) return res.json({ status: "PENDING" });

    /* Accepts the reference as guests type it (spaces, any case) */
    const ticket = await Ticket.findOne({ paymentRef: { $in: candidates } }).populate(
      "event",
    );
    if (!ticket || !ticket.qrImage) return res.json({ status: "PENDING" });

    return res.json({
      status: "READY",
      reference: ticket.paymentRef,
      event: {
        title: ticket.event.title,
        date: ticket.event.date,
        location: ticket.event.location,
        banner: ticket.event.banner,
      },
      ticket: {
        ticketType: ticket.ticketType,
        qrImage: ticket.voided ? null : ticket.qrImage,
        voided: Boolean(ticket.voided),
        guestName: ticket.guestName || "",
        buyerEmail: ticket.buyerEmail,
        groupSize: ticket.groupSize || 1,
        admittedCount: ticket.admittedCount || 0,
        emailed: Boolean(ticket.emailedAt),
      },
    });
  } catch (err) {
    console.error("DATA FETCH ERROR:", err);
    return res.status(500).json({ status: "ERROR" });
  }
};

/* =====================================================
   🔥 ATOMIC SCANNER (THREAD-SAFE, GROUP-AWARE)
   Accepts any of:
   - the QR payload (hex code, or legacy "TICKET:<ref>:<email>")
   - a manually typed payment reference (any case)

   performScan is the shared core — used by the HTTP route
   AND the WhatsApp gate scanner. Every guard lives here:
   ownership, cancelled events, the atomic group admit.
   Returns structured data; never sends a response itself.
===================================================== */
/* True when entry for this event has closed at time `at`.
   endDate is the authority; an event with no endDate counts as ended
   only once it has been marked ENDED. */
export function eventHasEnded(event, at = new Date()) {
  if (!event) return false;
  const now = Date.now();
  const t = at instanceof Date ? at.getTime() : new Date(at).getTime();
  const when = Number.isFinite(t) && t <= now ? t : now;
  const end = event.endDate ? new Date(event.endDate).getTime() : NaN;
  if (Number.isFinite(end)) return when > end;
  return event.status === "ENDED";
}

export async function performScan({
  code,
  eventId,
  actingUser,
  clientScanId,
  source,
  deviceId,
  at,
  /* "ENTRY" (default) or "EXIT" — exit scans only matter for events
     that allow re-entry */
  mode = "ENTRY",
}) {
  if (!code || typeof code !== "string") {
    return {
      admitted: false,
      status: 400,
      reason: "INVALID",
      message: "Ticket code is required",
    };
  }

  /* Idempotency identity for this scan. A caller that doesn't supply one
     (the web scanner, the bot) gets a fresh id per call, so their behavior
     is unchanged — the replay guard only ever matches a re-sent id. */
  const scanId =
    (typeof clientScanId === "string" && clientScanId) ||
    crypto.randomBytes(12).toString("hex");
  const scanSource = source || "online";
  const scanAt = at ? new Date(at) : new Date();

  /* ── Normalize the scanned/typed code ── */
  const raw = code.trim();
  const or = [];
  /* A legacy QR payload carries the holder's email (TICKET:<ref>:<email>).
     We remember it so a *transferred* ticket's stale old payload can't
     admit (its email no longer matches the current holder). A bare typed
     reference has no email component and skips that check entirely, so
     organizer gate entry by reference is unaffected. */
  let payloadEmail = null;
  if (raw.toUpperCase().startsWith("TICKET:")) {
    const parts = raw.split(":");
    const ref = parts[1]?.trim();
    payloadEmail = parts[2]?.trim().toLowerCase() || null;
    if (ref) or.push({ paymentRef: ref }, { paymentRef: ref.toUpperCase() });
  } else {
    // hex qr code, or a reference typed by hand
    or.push(
      { qrCode: raw },
      { qrCode: raw.toLowerCase() },
      { paymentRef: raw },
      { paymentRef: raw.toUpperCase() },
    );
  }
  if (or.length === 0) {
    return {
      admitted: false,
      status: 404,
      reason: "NOT_FOUND",
      message: "Ticket not found",
    };
  }

  /* ── Locate the ticket (case-insensitive for typed codes) ── */
  const lookup = eventId ? { $or: or, event: eventId } : { $or: or };
  const found = await Ticket.findOne(lookup)
    .collation({ locale: "en", strength: 2 })
    .populate("event");
  if (!found) {
    return {
      admitted: false,
      status: 404,
      reason: "NOT_FOUND",
      message: "Ticket not found",
    };
  }

  /* ── Stale-holder guard: a legacy payload whose embedded email no
     longer matches the current holder (i.e. the ticket was transferred)
     is rejected. Non-transferred tickets match and pass through. ── */
  if (
    payloadEmail &&
    String(found.buyerEmail || "").toLowerCase() !== payloadEmail
  ) {
    return {
      admitted: false,
      status: 410,
      reason: "TRANSFERRED",
      message: "This ticket was reissued to a new holder — the old QR is no longer valid",
    };
  }

  /* ── Cancelled events admit nobody ── */
  if (found.event?.status === "CANCELLED") {
    return {
      admitted: false,
      status: 410,
      reason: "CANCELLED",
      message: "This event was cancelled — ticket is not valid for entry",
    };
  }

  /* ── Ownership: only this event's organizer may admit (admins pass) ── */
  const eventOrganizer =
    found.event?.organizer?.toString() || found.organizer?.toString();
  const isAdmin = actingUser?.role === "admin";
  const isGateStaff = actingUser?.role === "gate_staff";
  const gateEventMatches =
    !isGateStaff ||
    String(actingUser?.gateEventId || "") === String(found.event?._id || "");
  if (
    !eventOrganizer ||
    (!isAdmin &&
      (!gateEventMatches || eventOrganizer !== String(actingUser?._id || "")))
  ) {
    return {
      admitted: false,
      status: 403,
      reason: "FORBIDDEN",
      message: "You are not authorized to scan this ticket",
    };
  }

  /* ── Revoked invitations admit nobody ── */
  if (found.voided) {
    return {
      admitted: false,
      status: 410,
      reason: "VOIDED",
      message: "This ticket was revoked by the organizer — not valid for entry",
    };
  }

  /* ── Ended events admit nobody ──
     Entry closes at the event's end time. An offline admit that the
     device recorded before the end still syncs; its timestamp is only
     trusted when it is a real time that isn't in the future. Exit scans
     are still allowed so people already inside can be let out. */
  if (mode !== "EXIT" && eventHasEnded(found.event, scanAt)) {
    return {
      admitted: false,
      status: 410,
      reason: "EVENT_ENDED",
      message: "This event has ended — tickets are no longer valid for entry",
      guestName: found.guestName || undefined,
    };
  }

  const groupSize = Math.max(1, found.groupSize || 1);
  const allowReentry = Boolean(found.event?.allowReentry);
  const guestInfo = (t) => ({
    attendee: t.buyerEmail,
    guestName: t.guestName || t.buyerEmail,
    guestKind: t.guestKind || "PAID",
    ticketType: t.ticketType,
    answers: t.registrationAnswers || [],
    admittedCount: t.admittedCount,
    insideCount: t.insideCount || 0,
    reentryCount: t.reentryCount || 0,
    groupSize,
    remaining: groupSize - (t.admittedCount || 0),
  });

  /* ── EXIT scan: a guest steps out (re-entry events only) ── */
  if (mode === "EXIT") {
    if (!allowReentry) {
      return { admitted: false, status: 400, reason: "NO_REENTRY", message: "Re-entry is turned off for this event — exit scans are not needed" };
    }
    const exited = await Ticket.findOneAndUpdate(
      { _id: found._id, insideCount: { $gt: 0 } },
      {
        $inc: { insideCount: -1 },
        $push: { movements: { type: "EXIT", at: scanAt, source: scanSource, deviceId } },
      },
      { new: true },
    );
    if (!exited) {
      return { admitted: false, status: 409, reason: "NOT_INSIDE", message: "No guest on this ticket is currently inside" };
    }
    return { admitted: true, exited: true, status: 200, reason: "EXITED", message: "Exit recorded — guest can re-enter with the same QR", ...guestInfo(exited) };
  }

  /* ── RE-ENTRY: someone on this ticket stepped out earlier ── */
  if (allowReentry) {
    const back = await Ticket.findOneAndUpdate(
      {
        _id: found._id,
        $expr: { $lt: [{ $ifNull: ["$insideCount", 0] }, { $ifNull: ["$admittedCount", 0] }] },
        "movements.0": { $exists: true },
      },
      {
        $inc: { insideCount: 1, reentryCount: 1 },
        $push: { movements: { type: "REENTRY", at: scanAt, source: scanSource, deviceId } },
      },
      { new: true },
    );
    if (back) {
      return { admitted: true, reentry: true, status: 200, reason: "REENTRY", message: "Re-entry granted — welcome back", ...guestInfo(back) };
    }
  }

  /* ── Atomic group admission (prevents double-admit races AND replays) ──
     The extra "admits.clientScanId != scanId" guard makes a re-sent scan
     a no-op rather than a new admit; the existing scanned / $expr guards
     are preserved exactly. */
  const ticket = await Ticket.findOneAndUpdate(
    {
      _id: found._id,
      scanned: { $ne: true }, // legacy fully-used tickets stay rejected
      $expr: { $lt: [{ $ifNull: ["$admittedCount", 0] }, groupSize] },
      "admits.clientScanId": { $ne: scanId }, // replay of same scan → no-op
    },
    {
      $inc: { admittedCount: 1, insideCount: 1 },
      $set: { scannedAt: scanAt },
      $push: {
        admits: {
          at: scanAt,
          source: scanSource,
          clientScanId: scanId,
          deviceId,
        },
      },
    },
    { new: true },
  );

  // Final guest in the group → mark the ticket fully used
  if (ticket && ticket.admittedCount >= groupSize && !ticket.scanned) {
    ticket.scanned = true;
    await ticket.save();
  }

  if (!ticket) {
    /* Distinguish an idempotent REPLAY (same clientScanId already logged)
       from a genuinely used ticket. A replay returns the current state as
       "already recorded" — NOT a false "already used" — so offline sync
       retries are safe. */
    const existing = await Ticket.findById(found._id).lean();
    const alreadyRecorded = existing?.admits?.some(
      (a) => a.clientScanId === scanId,
    );
    if (alreadyRecorded) {
      const gs = Math.max(1, existing.groupSize || 1);
      return {
        admitted: true,
        recorded: true,
        status: 200,
        reason: "ALREADY_RECORDED",
        message:
          gs > 1
            ? `Already recorded — guest ${existing.admittedCount} of ${gs}`
            : "Already recorded",
        attendee: existing.buyerEmail,
        guestName: existing.guestName || existing.buyerEmail,
        ticketType: existing.ticketType,
        admittedCount: existing.admittedCount,
        groupSize: gs,
        remaining: gs - existing.admittedCount,
      };
    }
    const lastAdmit = existing?.scannedAt ? new Date(existing.scannedAt) : null;
    return {
      admitted: false,
      status: 409,
      reason: "USED",
      groupSize,
      guestName: existing?.guestName || existing?.buyerEmail,
      lastAdmittedAt: lastAdmit,
      message:
        (groupSize > 1
          ? `Ticket fully used — all ${groupSize} guests already admitted`
          : "Ticket already used") +
        (lastAdmit ? ` (admitted ${lastAdmit.toLocaleTimeString("en-NG", { hour: "2-digit", minute: "2-digit", timeZone: "Africa/Lagos" })})` : "") +
        (allowReentry ? ". Guests already inside — scan them in EXIT mode when they leave." : ""),
    };
  }

  return {
    admitted: true,
    status: 200,
    reason: "ADMITTED",
    message:
      groupSize > 1
        ? `Access granted — guest ${ticket.admittedCount} of ${groupSize}`
        : "Access granted",
    ...guestInfo(ticket),
  };
}

/* HTTP wrapper — responses are byte-identical to the pre-refactor route */
export const scanTicketController = async (req, res) => {
  try {
    const result = await performScan({
      code: req.body.code,
      eventId: req.body.eventId,
      actingUser: req.user,
      clientScanId: req.body.clientScanId, // optional; generated if absent
      deviceId: req.body.deviceId,
      source: "online",
      mode: req.body.mode === "EXIT" ? "EXIT" : "ENTRY",
    });

    if (!result.admitted) {
      return res.status(result.status).json({ message: result.message, reason: result.reason, guestName: result.guestName });
    }

    return res.json({
      message: result.message,
      reason: result.reason,
      attendee:
        req.user?.role === "gate_staff"
          ? result.guestName || "Guest"
          : result.attendee,
      guestName: result.guestName,
      guestKind: result.guestKind,
      answers: result.answers,
      ticketType: result.ticketType,
      admitted: result.admittedCount,
      insideCount: result.insideCount,
      reentryCount: result.reentryCount,
      reentry: Boolean(result.reentry),
      exited: Boolean(result.exited),
      groupSize: result.groupSize,
      remaining: result.remaining,
    });
  } catch (error) {
    console.error("SCAN ERROR:", error);
    return res.status(500).json({ message: "Scan processing error" });
  }
};

/* =====================================================
   🔁 TICKET TRANSFER (REISSUE QR TO A NEW HOLDER)
   Shared core for the HTTP route AND the WhatsApp bot.
   Ownership = proving the CURRENT holder's email.
   Never throws; returns { ok, status, message, ... }.
===================================================== */
const TRANSFER_EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export async function transferTicket({
  reference,
  ownerEmail,
  newName,
  newEmail,
}) {
  try {
    const ref = String(reference || "").trim();
    if (!ref) {
      return { ok: false, status: 404, message: "Ticket not found" };
    }

    const ticket = await Ticket.findOne({ paymentRef: ref }).populate("event");
    if (!ticket) {
      return { ok: false, status: 404, message: "Ticket not found" };
    }

    /* ── Ownership: the caller must prove the CURRENT holder's email ── */
    const owner = String(ownerEmail || "").trim().toLowerCase();
    if (!owner || owner !== String(ticket.buyerEmail || "").toLowerCase()) {
      return { ok: false, status: 403, message: "You don't own this ticket" };
    }

    /* ── A used ticket (any admit) can never be transferred ── */
    if ((ticket.admittedCount || 0) > 0 || ticket.scanned) {
      return {
        ok: false,
        status: 400,
        message: "A used ticket can't be transferred",
      };
    }

    /* ── Event must be live & upcoming ── */
    const event = ticket.event;
    const now = new Date();
    if (event?.status === "CANCELLED") {
      return {
        ok: false,
        status: 400,
        message: "This event was cancelled — its tickets can't be transferred",
      };
    }
    if (event?.endDate && new Date(event.endDate) <= now) {
      return {
        ok: false,
        status: 400,
        message: "This event has already passed — its tickets can't be transferred",
      };
    }

    /* ── Validate the new holder ── */
    const name = String(newName || "").trim();
    const email = String(newEmail || "").trim().toLowerCase();
    if (name.length < 2) {
      return { ok: false, status: 400, message: "New holder name is required" };
    }
    if (!TRANSFER_EMAIL_RE.test(email)) {
      return { ok: false, status: 400, message: "A valid new email is required" };
    }

    /* ── Atomic reissue: a brand-new qrCode invalidates the old QR, and
       the guard rejects the transfer if a scan admits between our read
       and write (admittedCount/scanned must still be zero/false). ── */
    const newQrCode = crypto.randomBytes(16).toString("hex");
    const newQrImage = await QRCode.toDataURL(newQrCode);
    const fromEmail = ticket.buyerEmail;

    const updated = await Ticket.findOneAndUpdate(
      {
        _id: ticket._id,
        admittedCount: { $lte: 0 },
        scanned: { $ne: true },
      },
      {
        $set: {
          qrCode: newQrCode,
          qrImage: newQrImage,
          buyerEmail: email,
          guestName: name,
          emailedAt: undefined,
        },
        $push: {
          transfers: { at: new Date(), fromEmail, toEmail: email, toName: name },
        },
      },
      { new: true },
    );

    if (!updated) {
      // Someone admitted a guest in the split-second window
      return {
        ok: false,
        status: 409,
        message: "This ticket was just used — it can no longer be transferred",
      };
    }

    /* ── Re-deliver to the NEW holder (lazy imports avoid any cycle) ── */
    import("./webhook.controller.js")
      .then(({ emailTicketToGuest }) => emailTicketToGuest(ref))
      .catch((e) => console.error("Transfer re-email failed:", e.message));

    /* WhatsApp the new QR if the original order carried a phone */
    Payment.findOne({ reference: ref })
      .then(async (payment) => {
        if (!payment?.waPhone) return;
        const { whatsappConfigured, deliverTicketToWhatsApp } = await import(
          "../services/whatsapp.service.js"
        );
        if (whatsappConfigured) {
          return deliverTicketToWhatsApp({
            phone: payment.waPhone,
            eventTitle: event?.title,
            reference: ref,
          });
        }
      })
      .catch((e) => console.error("Transfer WhatsApp deliver failed:", e.message));

    /* Tell the OLD owner the transfer happened (fire-and-forget) */
    sendEmail({
      to: fromEmail,
      subject: `Your ticket for ${event?.title || "your event"} was transferred`,
      html: `
        <div style="font-family:sans-serif;max-width:600px;margin:auto;padding:30px;background:#f9fafb;border-radius:16px;">
          <h2 style="color:#1a1a1a;margin-top:0;">Ticket transferred ✅</h2>
          <p style="color:#555;line-height:1.7;">Your ticket <strong>${ref}</strong> for
          <strong>${event?.title || "your event"}</strong> has been transferred to a new holder
          (<strong>${name}</strong>). Your old QR code will no longer admit at the gate.</p>
          <p style="color:#B00020;font-size:13px;line-height:1.7;"><strong>Didn't do this?</strong>
          Contact tictify@gmail.com right away.</p>
        </div>
      `,
    }).catch((e) => console.error("Transfer notice email failed:", e.message));

    return {
      ok: true,
      status: 200,
      message: "Ticket transferred",
      reference: ref,
      eventTitle: event?.title || "",
      newName: name,
      newEmail: email,
    };
  } catch (err) {
    console.error("TRANSFER TICKET ERROR:", err);
    return { ok: false, status: 500, message: "Transfer failed" };
  }
}

/* HTTP wrapper for POST /api/tickets/transfer */
export const transferTicketController = async (req, res) => {
  const result = await transferTicket({
    reference: req.body.reference,
    ownerEmail: req.body.ownerEmail,
    newName: req.body.newName,
    newEmail: req.body.newEmail,
  });
  if (!result.ok) {
    return res.status(result.status || 500).json({ message: result.message });
  }
  return res.json({
    message: "Ticket transferred — the new holder has been emailed their QR code.",
    reference: result.reference,
    newName: result.newName,
    newEmail: result.newEmail,
  });
};

/* =====================================================
   🛰️ OFFLINE GATE — MANIFEST + SYNC
   The web scanner caches this manifest so it can validate
   guests with no signal, then replays queued admits.
===================================================== */

/* Shared ownership gate for the offline endpoints */
async function loadOwnedEvent(req, res) {
  const event = await findEventByIdOrSlug(req.params.eventId);
  if (!event) {
    res.status(404).json({ message: "Event not found" });
    return null;
  }
  const isAdmin = req.user?.role === "admin";
  if (
    !isAdmin &&
    (!gateStaffEventMatches(req, event._id) ||
      event.organizer.toString() !== req.user._id.toString())
  ) {
    res.status(403).json({ message: "Access denied" });
    return null;
  }
  return event;
}

/* GET /api/tickets/gate/manifest/:eventId — the cached guest list */
export const getGateManifest = async (req, res) => {
  try {
    const event = await loadOwnedEvent(req, res);
    if (!event) return;

    /* Revoked invitation tickets are left out so offline scanners reject them too */
    const tickets = await Ticket.find({ event: event._id, voided: { $ne: true } })
      .select("paymentRef qrCode guestName buyerEmail ticketType groupSize admittedCount scanned")
      .lean();

    return res.json({
      eventTitle: event.title,
      cancelled: event.status === "CANCELLED",
      endDate: event.endDate || null,
      ended: eventHasEnded(event),
      generatedAt: new Date().toISOString(),
      tickets: tickets.map((t) => ({
        reference: t.paymentRef,
        qrCode: t.qrCode,
        guestName:
          t.guestName || (req.user?.role === "gate_staff" ? "Guest" : t.buyerEmail),
        ticketType: t.ticketType || "",
        groupSize: Math.max(1, t.groupSize || 1),
        admittedCount: t.admittedCount || 0,
        scanned: Boolean(t.scanned),
      })),
    });
  } catch (err) {
    console.error("GATE MANIFEST ERROR:", err);
    return res.status(500).json({ message: "Failed to build manifest" });
  }
};

/* POST /api/tickets/gate/sync/:eventId — replay queued offline admits.
   Each item is idempotent by clientScanId; one bad item never fails the
   whole batch. Per-item result lets the client reconcile + flag conflicts. */
export const syncGateAdmits = async (req, res) => {
  try {
    const event = await loadOwnedEvent(req, res);
    if (!event) return;

    const admits = Array.isArray(req.body?.admits) ? req.body.admits : [];
    if (admits.length > 1000) {
      return res
        .status(400)
        .json({ message: "Too many admits in one sync (max 1000)" });
    }

    const results = [];
    for (const a of admits) {
      const code = a?.code;
      const clientScanId = a?.clientScanId;
      try {
        const r = await performScan({
          code,
          eventId: String(event._id), // always scoped to this event
          actingUser: req.user,
          clientScanId,
          deviceId: a?.deviceId,
          at: a?.at,
          source: "offline",
        });

        const result =
          r.reason === "ADMITTED"
            ? "admitted"
            : r.reason === "ALREADY_RECORDED"
              ? "already"
              : "denied";

        results.push({
          code,
          clientScanId,
          result,
          reason: r.reason,
          message: r.message,
          admittedCount: r.admittedCount ?? null,
          groupSize: r.groupSize ?? null,
        });
      } catch (itemErr) {
        // A single bad item is a per-item failure, never a batch 500
        console.error("GATE SYNC ITEM ERROR:", itemErr.message);
        results.push({
          code,
          clientScanId,
          result: "denied",
          reason: "ERROR",
          message: "Could not process this admit",
        });
      }
    }

    const summary = results.reduce(
      (acc, r) => {
        acc[r.result] = (acc[r.result] || 0) + 1;
        return acc;
      },
      { admitted: 0, already: 0, denied: 0 },
    );

    return res.json({
      eventTitle: event.title,
      processed: results.length,
      summary,
      results,
    });
  } catch (err) {
    console.error("GATE SYNC ERROR:", err);
    return res.status(500).json({ message: "Sync failed" });
  }
};

/* =====================================================
   ORGANIZER SALES & FREE TICKET GENERATION
===================================================== */
export const getOrganizerTicketSales = async (req, res) => {
  try {
    const organizerId = new mongoose.Types.ObjectId(req.user._id);
    const totalsAgg = await Ticket.aggregate([
      { $match: { $or: [
        { salesOrganizer: organizerId },
        { salesOrganizer: { $exists: false }, organizer: organizerId },
        { salesOrganizer: null, organizer: organizerId },
      ] } },
      {
        $group: {
          _id: null,
          totalTickets: { $sum: 1 },
          scanned: { $sum: { $cond: [{ $eq: ["$scanned", true] }, 1, 0] } },
          unscanned: { $sum: { $cond: [{ $eq: ["$scanned", false] }, 1, 0] } },
          totalRevenue: { $sum: "$amountPaid" },
        },
      },
    ]);

    res.json({
      stats: totalsAgg[0] || {
        totalTickets: 0,
        scanned: 0,
        unscanned: 0,
        totalRevenue: 0,
      },
    });
  } catch (error) {
    res.status(500).json({ message: "Failed to load sales" });
  }
};

export const createFreeTicket = async (req, res) => {
  try {
    const { eventId, email, ticketType } = req.body;
    const event = await findEventByIdOrSlug(eventId);
    if (!event || event.status !== "LIVE")
      return res.status(400).json({ message: "Invalid event" });

    const paymentRef = `FREE-${crypto.randomBytes(8).toString("hex")}`;
    const qrCode = crypto.randomBytes(16).toString("hex");
    const qrImage = await QRCode.toDataURL(qrCode);
    const tierConfig = event.ticketTypes.find((t) => t.name === ticketType);

    await Ticket.create({
      event: event._id,
      organizer: event.organizer,
      buyerEmail: email,
      qrCode,
      qrImage,
      ticketType,
      paymentRef,
      amountPaid: 0,
      currency: "NGN",
      scanned: false,
      groupSize: Math.max(1, tierConfig?.groupSize || 1),
      admittedCount: 0,
    });

    res.json({ success: true, reference: paymentRef });
  } catch (err) {
    res.status(500).json({ message: "Failed to create free ticket" });
  }
};
