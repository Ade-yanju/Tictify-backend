import crypto from "crypto";
import mongoose from "mongoose";
import QRCode from "qrcode";
import Event from "../models/Event.js";
import Payment from "../models/Payment.js";
import Ticket from "../models/Ticket.js";
import Wallet from "../models/Wallet.js";
import { sendEmail } from "../services/email.service.js";
import { createNotification } from "../services/notification.service.js";
import { escapeHtml } from "../utils/registration.js";
/* Transport ONLY — the bot brain must never be imported here
   (it imports payment.controller, which imports this file) */
import {
  whatsappConfigured,
  deliverTicketToWhatsApp,
  sendText,
} from "../services/whatsapp.service.js";
import { isEventSalesOrganizer } from "../services/eventCohost.service.js";
import { invalidateRevenueCache } from "../services/paystackRevenue.service.js";
import { markBookingPaid } from "../services/billboard.service.js";
import { alertAdmins, reviewTransferApproval, withdrawalIdFromReference } from "../services/payoutGuard.service.js";
import {
  processInstallmentPayment,
  emailInstallmentPlanUpdate,
  refundExpiredInstallmentPlan,
} from "../services/installment.service.js";

const PUBLIC_API =
  process.env.BACKEND_URL || "https://tictify-backend.onrender.com";

/* ── Async payout verdicts from Paystack ──────────────────────
   transfer.success  → confirm the withdrawal as SUCCESS
   transfer.failed / transfer.reversed → mark FAILED and return
   the held money to the organizer's wallet (exactly once). */
/* The atomic update matched nothing. Either Paystack is ahead of us (the
   payout call hasn't saved PROCESSING yet → ask Paystack to resend), the
   withdrawal is already final (duplicate → ignore), or no withdrawal sent
   this transfer at all (→ alert the admins: money left with no account). */
async function unmatchedTransferEvent(Withdrawal, payload, res) {
  const data = payload?.data || {};
  const reference = data.reference;
  const id = withdrawalIdFromReference(reference);
  const known = await Withdrawal.findOne({ $or: [{ paystackReference: reference }, ...(id ? [{ _id: id }] : [])] }).select("status").lean();
  if (known?.status === "PENDING") return res.status(503).send("retry later");
  if (known) return res.status(200).send("ignored");
  if (payload.event === "transfer.success") {
    const recipient = data.recipient?.details || {};
    alertAdmins({
      subject: "Paystack transfer not linked to any Tictify account",
      lines: [
        `₦${(Number(data.amount || 0) / 100).toLocaleString("en-NG")} left the Paystack balance with reference ${reference}.`,
        `Recipient: ${data.recipient?.name || recipient.account_name || "unknown"} · ${recipient.bank_name || ""} ${recipient.account_number ? "····" + String(recipient.account_number).slice(-4) : ""}`.trim(),
        "No organizer withdrawal sent this transfer, so it is not reflected on anyone's Tictify account.",
      ],
      dedupeKey: `unlinked-transfer:${reference}`,
    });
  }
  return res.status(200).send("ignored");
}

async function handleTransferEvent(payload, res) {
  try {
    const Withdrawal = (await import("../models/Withdrawal.js")).default;
    const WalletTransaction = (await import("../models/WalletTransaction.js"))
      .default;
    const reference = payload?.data?.reference;
    if (!reference) return res.status(200).send("ignored");

    if (payload.event === "transfer.success") {
      const withdrawal = await Withdrawal.findOneAndUpdate(
        { paystackReference: reference, status: { $in: ["PROCESSING", "APPROVED"] } },
        {
          status: "SUCCESS",
          paidAt: new Date(),
          paystackTransferStatus: payload?.data?.status || "success",
        },
        { new: true },
      );
      if (withdrawal) {
        await Wallet.updateOne(
          { organizer: withdrawal.organizer },
          { $inc: { totalWithdrawn: withdrawal.amount } },
        );
        createNotification({
          recipientId: withdrawal.organizer,
          type: "WITHDRAWAL",
          title: "Withdrawal successful",
          message: "Your withdrawal of ₦" + Number(withdrawal.netAmount || withdrawal.amount).toLocaleString() + " has been completed and sent to your bank.",
          href: "/organizer/withdraw",
          dedupeKey: "withdrawal:" + String(withdrawal._id) + ":SUCCESS",
        }).catch((err) => console.error("WITHDRAWAL NOTIFICATION ERROR:", err.message));
      } else {
        return unmatchedTransferEvent(Withdrawal, payload, res);
      }
      console.log(`✅ Transfer confirmed: ${reference}`);
      return res.status(200).send("processed");
    }

    if (
      payload.event === "transfer.failed" ||
      payload.event === "transfer.reversed"
    ) {
      /* Atomic claim: only flip PROCESSING → FAILED once,
         so a duplicate webhook can never double-refund */
      const withdrawal = await Withdrawal.findOneAndUpdate(
        {
          paystackReference: reference,
          status: { $in: ["PROCESSING", "APPROVED"] },
        },
        {
          status: "FAILED",
          failedAt: new Date(),
          failureCode: "TRANSFER_FAILED",
          paystackTransferStatus: payload?.data?.status || payload.event.split(".")[1],
          failureReason:
            payload?.data?.reason ||
            payload?.data?.gateway_response ||
            payload.event,
        },
        { new: true },
      );
      if (!withdrawal) return unmatchedTransferEvent(Withdrawal, payload, res);

      // Money never reached the organizer → give it back
      await Wallet.updateOne(
        { organizer: withdrawal.organizer },
        {
          $inc: {
            balance: withdrawal.amount,
          },
        },
        { upsert: true },
      );

      await WalletTransaction.create({
        organizer: withdrawal.organizer,
        type: "CREDIT",
        amount: withdrawal.amount,
        reference: `WD-TRANSFER-FAIL-${withdrawal._id}`,
        description: `Bank transfer ${payload.event.split(".")[1]} — funds returned to wallet`,
      });

      createNotification({
        recipientId: withdrawal.organizer,
        type: "WITHDRAWAL",
        title: "Withdrawal failed",
        message: "Your withdrawal could not be completed. The funds have been returned to your Tictify balance.",
        href: "/organizer/withdraw",
        dedupeKey: "withdrawal:" + String(withdrawal._id) + ":FAILED",
      }).catch((err) => console.error("WITHDRAWAL NOTIFICATION ERROR:", err.message));

      console.warn(`⚠️ Transfer ${payload.event}: ${reference} — refunded`);
      return res.status(200).send("processed");
    }

    return res.status(200).send("ignored");
  } catch (err) {
    console.error("TRANSFER WEBHOOK ERROR:", err);
    return res.status(500).send("error");
  }
}

/* ── Post-payment ticket email (non-blocking) ── */
export async function emailTicketToGuest(reference) {
  try {
    const ticket = await Ticket.findOne({ paymentRef: reference }).populate("event");
    if (!ticket || !ticket.buyerEmail) return;

    const ev = ticket.event || {};
    const groupNote =
      (ticket.groupSize || 1) > 1
        ? `<p style="margin:4px 0;"><strong>Admits:</strong> ${ticket.groupSize} guests on one QR code</p>`
        : "";
    const invited = ticket.guestKind && ticket.guestKind !== "PAID";
    const heading = invited
      ? `You're registered${ticket.guestName ? `, ${escapeHtml(ticket.guestName.split(" ")[0])}` : ""}! ✅`
      : "Payment confirmed — you're going! ✅";
    const guestLine = ticket.guestName
      ? `<p style="margin:4px 0;"><strong>Guest:</strong> ${escapeHtml(ticket.guestName)}</p>`
      : "";
    /* Organizer's own message, plain text → safe HTML with line breaks */
    const customMessage = String(ev.ticketEmailMessage || "").trim()
      ? `<div style="background:#fff;padding:18px 20px;border-radius:12px;margin:20px 0;color:#1a1a1a;line-height:1.6;">${escapeHtml(ev.ticketEmailMessage).replace(/\n/g, "<br/>")}</div>`
      : "";

    sendEmail({
      to: ticket.buyerEmail,
      subject: `Your Ticket for ${ev.title || "your event"} is Ready! 🎟️`,
      html: `
        <div style="font-family:sans-serif;max-width:600px;margin:auto;padding:30px;border:1px solid #eee;border-radius:16px;background:#fafafa;">
          <h2 style="color:#1a1a1a;margin-top:0;">${heading}</h2>
          ${customMessage}
          <div style="background:#fff;padding:20px;border-radius:12px;margin:20px 0;border-left:4px solid #E8C96A;">
            ${guestLine}
            <p style="margin:4px 0;"><strong>Event:</strong> ${ev.title || "—"}</p>
            <p style="margin:4px 0;"><strong>Date:</strong> ${ev.date ? new Date(ev.date).toDateString() : "—"}</p>
            <p style="margin:4px 0;"><strong>Location:</strong> ${ev.location || "—"}</p>
            <p style="margin:4px 0;"><strong>Ticket:</strong> ${ticket.ticketType || "—"}</p>
            ${groupNote}
            <p style="margin:12px 0 0;font-size:12px;color:#888;"><strong>Reference:</strong> ${reference}</p>
          </div>
          <div style="text-align:center;background:#fff;padding:20px;border-radius:12px;margin:20px 0;">
            <p style="font-size:12px;color:#888;margin:0 0 10px;">Show this QR code at the entrance</p>
            <img src="${PUBLIC_API}/api/tickets/qr/${reference}" alt="Ticket QR" width="200" height="200" style="width:200px;height:200px;display:inline-block;" />
          </div>
          <a href="${process.env.FRONTEND_URL}/success/${reference}"
             style="display:inline-block;background:#E8C96A;color:#000;padding:13px 26px;text-decoration:none;border-radius:50px;font-weight:bold;">
            View My Ticket
          </a>
          <p style="font-size:12px;color:#999;margin-top:26px;">© ${new Date().getFullYear()} Tictify. No printing needed — your phone is your ticket.</p>
        </div>
      `,
    })
      .then((result) => {
        if (result?.success) {
          return Ticket.updateOne(
            { paymentRef: reference },
            { emailedAt: new Date() },
          );
        }
      })
      .catch((err) => console.error("Ticket email failed:", err.message));
  } catch (err) {
    console.error("Ticket email lookup failed:", err.message);
  }
}

/* =====================================================
   PAYSTACK TRANSFER APPROVAL
   Paystack asks before sending each transfer. 200 = send it, 400 = refuse.
   Approved only for a Tictify withdrawal already debited from the
   organizer's wallet, for exactly its amount (payoutGuard.service.js).
   No state changes here, so a forged request can't do anything.
===================================================== */
export const handleTransferApproval = async (req, res) => {
  try {
    const raw = Buffer.isBuffer(req.body) ? req.body : Buffer.from(JSON.stringify(req.body || {}));
    const signature = req.headers["x-paystack-signature"];
    if (signature && process.env.PAYSTACK_SECRET_KEY) {
      const expected = crypto.createHmac("sha512", process.env.PAYSTACK_SECRET_KEY).update(raw).digest("hex");
      const a = Buffer.from(String(signature), "utf8");
      const b = Buffer.from(expected, "utf8");
      if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return res.status(400).json({ approved: false, reason: "Invalid signature" });
    }
    let body;
    try { body = JSON.parse(raw.toString() || "{}"); } catch { return res.status(400).json({ approved: false, reason: "Unreadable request" }); }

    const verdict = await reviewTransferApproval(body);
    if (verdict.approve) return res.status(200).json({ approved: true });

    const refused = verdict.results.filter((r) => !r.approve);
    console.warn("⛔ Transfer refused:", JSON.stringify(refused));
    alertAdmins({
      subject: "Paystack transfer refused — not a Tictify withdrawal",
      lines: [
        "Someone tried to send money from the Paystack balance and Tictify refused it.",
        ...refused.map((r) => `Reference ${r.reference || "(none)"} · ₦${((r.amountKobo || 0) / 100).toLocaleString("en-NG")} — ${r.reason}`),
      ],
      dedupeKey: `refused-transfer:${refused.map((r) => r.reference).join(",")}`,
    });
    return res.status(400).json({ approved: false, reason: refused[0]?.reason || verdict.reason || "Refused" });
  } catch (err) {
    // Fail closed: when in doubt, the money stays in the balance.
    console.error("TRANSFER APPROVAL ERROR:", err);
    return res.status(400).json({ approved: false, reason: "Could not verify" });
  }
};

/* =====================================================
   PAYSTACK WEBHOOK — PRODUCTION SAFE
===================================================== */
export const handlePaymentWebhook = async (req, res) => {
  const session = await mongoose.startSession();

  try {
    /* ================= VERIFY SIGNATURE ================= */
    const signature = req.headers["x-paystack-signature"];

    if (!signature) {
      return res.status(400).send("Missing signature");
    }
    if (!process.env.PAYSTACK_SECRET_KEY) {
      return res.status(503).send("Webhook unavailable");
    }

    const expectedSignature = crypto
      .createHmac("sha512", process.env.PAYSTACK_SECRET_KEY)
      .update(req.body) // raw buffer — must be raw, not parsed
      .digest("hex");

    const suppliedSignature = Buffer.from(String(signature), "utf8");
    const expectedSignatureBuffer = Buffer.from(expectedSignature, "utf8");
    if (
      suppliedSignature.length !== expectedSignatureBuffer.length ||
      !crypto.timingSafeEqual(suppliedSignature, expectedSignatureBuffer)
    ) {
      console.error("❌ Invalid Paystack signature");
      return res.status(401).send("Invalid signature");
    }

    const payload = JSON.parse(req.body.toString());
    // Money moved (payment, payout or settlement): the admin revenue figures
    // must not serve a cached total on their next live refresh.
    invalidateRevenueCache();

    /* ── TRANSFER EVENTS (payouts are async — the final verdict
       arrives here, possibly minutes after the API call) ── */
    if (payload.event?.startsWith("transfer.")) {
      session.endSession();
      return handleTransferEvent(payload, res);
    }

    // Only handle successful charge events
    if (payload.event !== "charge.success") {
      return res.status(200).send("ignored");
    }

    const reference = payload?.data?.reference;

    /* Billboard advert bookings (TFAD-…) are not ticket orders */
    if (typeof reference === "string" && reference.startsWith("TFAD-")) {
      session.endSession();
      const d = payload.data || {};
      await markBookingPaid(reference, {
        amountKobo: d.amount, currency: d.currency, channel: d.channel, transactionId: d.id, paidAt: d.paid_at || d.paidAt,
      });
      return res.status(200).send("ok");
    }

    if (!reference || !reference.startsWith("TICTIFY-")) {
      console.error("❌ Missing or unrecognised reference");
      return res.status(200).send("ignored");
    }

    console.log("✅ PAYSTACK WEBHOOK:", reference);

    /* =====================================================
       🔥 DB TRANSACTION
    ===================================================== */
    let installmentResult = null;
    await session.withTransaction(async () => {
      /* ── Find payment ── */
      let payment = await Payment.findOne({ reference }).session(session);

      if (!payment) {
        // Recover from webhook metadata if payment record is missing
        console.warn("⚠️ Payment not found, recovering from webhook payload");
        const meta = payload.data.metadata;
        const fallbackEvent = await Event.findById(meta?.eventId).session(
          session,
        );
        const fallbackSalesOrganizer = fallbackEvent && isEventSalesOrganizer(fallbackEvent, meta?.salesOrganizer)
          ? meta.salesOrganizer
          : fallbackEvent?.organizer;

        payment = await Payment.create(
          [
            {
              reference,
              event: meta?.eventId,
              organizer: fallbackEvent?.organizer ?? null,
              salesOrganizer: fallbackSalesOrganizer,
              ticketType: meta?.ticketType,
              email: payload.data.customer.email,
              amount: payload.data.amount / 100,
              platformFee: 0,
              organizerAmount: payload.data.amount / 100,
              status: "PENDING",
              provider: "PAYSTACK",
              paymentType: meta?.installmentPlan ? "INSTALLMENT" : "DIRECT_TICKET",
              installmentPlan: meta?.installmentPlan,
              installmentAmount: meta?.installmentAmount,
              countsAsTicketSale: !meta?.installmentPlan,
            },
          ],
          { session },
        ).then((r) => r[0]);
      }

      if (payment.paymentType === "INSTALLMENT" || payment.installmentPlan) {
        installmentResult = await processInstallmentPayment(payment, session);
        return;
      }

      /* ── Idempotency guard ── */
      if (payment.status === "SUCCESS") {
        console.log("ℹ️ Already processed:", reference);
        return;
      }

      /* ── Mark payment success ── */
      payment.status = "SUCCESS";
      payment.verifiedAt = new Date();
      await payment.save({ session });

      /* ── Create ticket if not already exists ── */
      const existingTicket = await Ticket.findOne({
        paymentRef: reference,
      }).session(session);

      if (!existingTicket) {
        const qrCode = crypto.randomBytes(16).toString("hex");
        const qrImage = await QRCode.toDataURL(qrCode);

        /* ── Group tickets: copy admits-per-ticket from the event tier ── */
        const eventDoc = await Event.findById(payment.event).session(session);
        const tierConfig = eventDoc?.ticketTypes.find(
          (t) => t.name === payment.ticketType,
        );
        const paidQty = Math.max(1, payment.quantity || 1);
        const groupSize = paidQty * Math.max(1, tierConfig?.groupSize || 1);

        await Ticket.create(
          [
            {
              event: payment.event,
              organizer: payment.organizer,
              salesOrganizer: payment.salesOrganizer || payment.organizer,
              buyerEmail: payment.email,
              qrCode,
              qrImage,
              ticketType: payment.ticketType,
              paymentRef: reference,
              amountPaid: payment.organizerAmount,
              currency: "NGN",
              scanned: false,
              groupSize,
              admittedCount: 0,
            },
          ],
          { session },
        );

        /* ── Update event capacity ── */
        const event = eventDoc;
        if (event) {
          const ticketConfig = tierConfig;
          if (ticketConfig) ticketConfig.sold += paidQty;

          const totalSold = event.ticketTypes.reduce(
            (sum, t) => sum + (t.sold || 0),
            0,
          );
          if (totalSold >= event.capacity) event.status = "ENDED";

          await event.save({ session });
        }

        /* ── Credit wallet ── */
        const creditedOrganizer = payment.salesOrganizer || payment.organizer;
        let wallet = await Wallet.findOne({
          organizer: creditedOrganizer,
        }).session(session);

        if (!wallet) {
          wallet = await Wallet.create(
            [{ organizer: creditedOrganizer, balance: 0, totalEarnings: 0 }],
            { session },
          ).then((r) => r[0]);
        }

        wallet.balance += payment.organizerAmount;
        wallet.totalEarnings += payment.organizerAmount;
        await wallet.save({ session });

        console.log(`✅ Ticket + wallet credited via webhook: ${reference}`);

        // 💸 Ambassador 5% commission (non-blocking, idempotent)
        import("../services/commission.service.js")
          .then(({ creditAmbassadorCommission }) =>
            creditAmbassadorCommission(payment),
          )
          .catch(() => {});
      }
    });

    session.endSession();

    if (installmentResult) {
      const planReference = installmentResult.plan?.reference;
      const waPhone = installmentResult.plan?.waPhone;
      const planUrl = installmentResult.plan?.accessToken
        ? `${process.env.FRONTEND_URL || "https://www.tictify.ng"}/installments/${installmentResult.plan.accessToken}`
        : null;
      if (installmentResult.completed && planReference && !installmentResult.alreadyProcessed) {
        emailTicketToGuest(planReference);
        if (waPhone && whatsappConfigured) {
          deliverTicketToWhatsApp({
            phone: waPhone,
            eventTitle: installmentResult.plan.eventTitle,
            reference: planReference,
          }).catch((err) => console.error("Installment WhatsApp ticket failed:", err.message));
        }
      } else if (planReference && !installmentResult.expired && !installmentResult.alreadyProcessed) {
        emailInstallmentPlanUpdate(planReference);
        if (waPhone && whatsappConfigured) {
          sendText(
            waPhone,
            `✅ Installment payment received for *${installmentResult.plan.eventTitle || "your event"}*.\n\n` +
              `Paid so far: ${Number(installmentResult.plan.amountPaid || 0).toLocaleString("en-NG")}\n` +
              `Remaining: ${Number(installmentResult.plan.amountRemaining || 0).toLocaleString("en-NG")}\n\n` +
              `Complete the balance by ${new Date(installmentResult.plan.dueAt).toLocaleString("en-NG")}.\n` +
              (planUrl ? `Pay here: ${planUrl}` : "The payment link was sent to your email."),
          ).catch((err) => console.error("Installment WhatsApp update failed:", err.message));
        }
      }
      if (installmentResult.expired && installmentResult.plan?._id) {
        refundExpiredInstallmentPlan(installmentResult.plan._id)
          .catch((err) =>
            console.error("LATE INSTALLMENT REFUND ERROR:", err.message),
          );
      }
      return res.status(200).send("processed");
    }

    // 📧 deliver the ticket to the guest's inbox (fire-and-forget)
    emailTicketToGuest(reference);

    // 📲 WhatsApp buyers also get the QR in the chat (fire-and-forget)
    Payment.findOne({ reference })
      .populate("event", "title")
      .then((p) => {
        if (p?.waPhone && whatsappConfigured) {
          return deliverTicketToWhatsApp({
            phone: p.waPhone,
            eventTitle: p.event?.title,
            reference,
          });
        }
      })
      .catch(console.error);

    // 🔔 tell the organizer they made a sale (fire-and-forget)
    Payment.findOne({ reference })
      .populate("event", "title")
      .then((p) => {
        if (!p) return;
        return import("../services/push.service.js").then(({ notifyTicketSale }) =>
          notifyTicketSale({
            organizerId: p.organizer,
            eventTitle: p.event?.title || "your event",
            ticketType: p.ticketType,
            amount: p.organizerAmount,
            quantity: p.quantity,
            reference: p.reference,
          }),
        );
      })
      .catch((err) => console.error("Sale push failed:", err.message));

    return res.status(200).send("processed");
  } catch (error) {
    session.endSession();
    console.error("🚨 WEBHOOK ERROR:", error);
    return res.status(500).send("error");
  }
};
