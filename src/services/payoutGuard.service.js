/* ═══════════════════════════════════════════════════════════
   payoutGuard.service.js — no money leaves without showing on an account

   1. Transfer approval. Paystack can ask us to approve every transfer before
      it is sent (Paystack dashboard → transfer approval URL pointing at
      /api/webhooks/paystack/transfer-approval). A transfer is approved only
      when it is a Tictify withdrawal whose money has ALREADY been taken from
      the organizer's wallet (a WD-HOLD ledger row exists), for exactly the
      amount on that withdrawal. Anything else is refused and admins are
      alerted — so a leaked API key cannot move money to an unknown account.

   2. Unknown-transfer alerts. A transfer event that matches no withdrawal
      (e.g. sent by hand from the Paystack dashboard) emails every admin.

   3. Manual payouts. A payout made outside Paystack (bank app) is recorded
      as a withdrawal and debited from the organizer's wallet in the same
      database transaction, so it shows on their account and cannot be
      withdrawn a second time.
═══════════════════════════════════════════════════════════ */
import mongoose from "mongoose";
import User from "../models/User.js";
import Wallet from "../models/Wallet.js";
import WalletTransaction from "../models/WalletTransaction.js";
import Withdrawal from "../models/Withdrawal.js";
import { sendEmail } from "./emailProviders.service.js";
import { createNotification } from "./notification.service.js";
import { escapeHtml } from "../utils/registration.js";

const WITHDRAWAL_REF = /^wd_([a-f0-9]{24})(?:_.+)?$/i;
const APPROVABLE = ["PENDING", "PROCESSING", "APPROVED"];

/* The withdrawal id inside a payout reference, or null. */
export function withdrawalIdFromReference(reference) {
  const match = String(reference || "").match(WITHDRAWAL_REF);
  return match ? match[1].toLowerCase() : null;
}

/* Paystack may send one transfer or a list (bulk); accept every shape. */
export function transfersInApprovalRequest(body) {
  const list = Array.isArray(body) ? body
    : Array.isArray(body?.transfers) ? body.transfers
      : Array.isArray(body?.data) ? body.data
        : body?.data && typeof body.data === "object" ? [body.data]
          : body && typeof body === "object" ? [body] : [];
  return list.map((t) => ({
    reference: t?.reference ?? t?.transfer_reference ?? null,
    amountKobo: Number.isFinite(Number(t?.amount)) ? Math.round(Number(t.amount)) : null,
    accountNumber: t?.recipient?.details?.account_number ?? t?.recipient?.account_number ?? t?.account_number ?? null,
  }));
}

/* Pure decision for one transfer. `withdrawal` and `held` come from the DB. */
export function decideTransfer({ transfer, withdrawal, held }) {
  if (!transfer.reference) return { approve: false, reason: "No reference on the transfer" };
  if (!withdrawalIdFromReference(transfer.reference)) return { approve: false, reason: "Not a Tictify withdrawal reference" };
  if (!withdrawal) return { approve: false, reason: "No withdrawal with this reference" };
  if (!APPROVABLE.includes(withdrawal.status)) return { approve: false, reason: `Withdrawal is ${withdrawal.status}` };
  if (!held) return { approve: false, reason: "The organizer's wallet was never debited for this withdrawal" };
  const expectedKobo = Math.round(Number(withdrawal.netAmount ?? withdrawal.amount) * 100);
  if (transfer.amountKobo !== expectedKobo) return { approve: false, reason: `Amount ${transfer.amountKobo / 100} ≠ withdrawal ${expectedKobo / 100}` };
  const account = String(withdrawal.bankDetails?.accountNumber || "");
  if (transfer.accountNumber && account && String(transfer.accountNumber) !== account) {
    return { approve: false, reason: "Bank account differs from the withdrawal" };
  }
  return { approve: true, reason: "Matches a held withdrawal" };
}

/* All transfers in the request must pass; one bad item refuses the batch. */
export async function reviewTransferApproval(body) {
  const transfers = transfersInApprovalRequest(body);
  if (!transfers.length) return { approve: false, results: [], reason: "Empty approval request" };
  const ids = [...new Set(transfers.map((t) => withdrawalIdFromReference(t.reference)).filter(Boolean))];
  const [withdrawals, holds] = await Promise.all([
    Withdrawal.find({ _id: { $in: ids } }).select("status amount netAmount bankDetails organizer").lean(),
    WalletTransaction.find({ reference: { $in: ids.map((id) => `WD-HOLD-${id}`) } }).select("reference").lean(),
  ]);
  const byId = new Map(withdrawals.map((w) => [String(w._id), w]));
  const heldIds = new Set(holds.map((h) => h.reference.slice("WD-HOLD-".length)));
  const results = transfers.map((transfer) => {
    const id = withdrawalIdFromReference(transfer.reference);
    return { ...transfer, ...decideTransfer({ transfer, withdrawal: id ? byId.get(id) : null, held: id ? heldIds.has(id) : false }) };
  });
  return { approve: results.every((r) => r.approve), results };
}

/* Email + in-app notice to every admin. Never throws. */
export async function alertAdmins({ subject, lines, href = "/admin/paystack-activity", dedupeKey }) {
  try {
    const admins = await User.find({ role: "admin" }).select("_id email").lean();
    const html = `<div style="font-family:Arial,sans-serif;max-width:560px;margin:0 auto;color:#1a1a1a">
      <h2 style="color:#B42318">${escapeHtml(subject)}</h2>
      ${lines.map((l) => `<p>${escapeHtml(l)}</p>`).join("")}
      <p style="color:#666;font-size:13px">Check Admin → Paystack activity. If you did not expect this, change your Paystack secret key and dashboard passwords now.</p>
    </div>`;
    await Promise.allSettled(admins.flatMap((a) => [
      a.email ? sendEmail({ to: a.email, subject: `⚠️ ${subject}`, html }) : null,
      createNotification({ recipientId: a._id, type: "SYSTEM", title: subject.slice(0, 120), message: lines.join(" ").slice(0, 500), href, dedupeKey: dedupeKey ? `${dedupeKey}:${a._id}` : undefined }),
    ].filter(Boolean)));
  } catch (err) {
    console.error("ADMIN ALERT FAILED:", err?.message || err);
  }
}

/* Record a payout made outside Paystack and debit it from the wallet. */
export async function recordManualPayout({ organizerId, amount, paidAt, bankName, accountLast4, note, adminId }) {
  const naira = Math.round(Number(amount) * 100) / 100;
  if (!(naira > 0)) throw Object.assign(new Error("Enter the amount that was paid"), { httpStatus: 400 });
  const cleanNote = String(note || "").trim().slice(0, 240);
  if (cleanNote.length < 3) throw Object.assign(new Error("Add a note saying how it was paid (e.g. bank app transfer, reference)"), { httpStatus: 400 });
  const when = paidAt ? new Date(paidAt) : new Date();
  if (Number.isNaN(when.getTime()) || when > new Date(Date.now() + 60_000)) throw Object.assign(new Error("Enter a valid payment date (not in the future)"), { httpStatus: 400 });
  const last4 = String(accountLast4 || "").replace(/\D/g, "").slice(-4);

  const session = await mongoose.startSession();
  let withdrawal;
  let balanceAfter;
  try {
    await session.withTransaction(async () => {
      // Atomic: never takes the wallet below zero.
      const wallet = await Wallet.findOneAndUpdate(
        { organizer: organizerId, balance: { $gte: naira } },
        { $inc: { balance: -naira, totalWithdrawn: naira } },
        { new: true, session },
      );
      if (!wallet) {
        const current = await Wallet.findOne({ organizer: organizerId }).select("balance").session(session);
        throw Object.assign(new Error(`The wallet only has ₦${Number(current?.balance || 0).toLocaleString("en-NG")} — a payout larger than the balance can't be recorded.`), { httpStatus: 409 });
      }
      balanceAfter = wallet.balance;
      [withdrawal] = await Withdrawal.create([{
        organizer: organizerId,
        amount: naira,
        transferFee: 0,
        netAmount: naira,
        status: "SUCCESS",
        bankDetails: { bankName: String(bankName || "").trim().slice(0, 80), accountNumber: last4 },
        processedBy: adminId,
        approvedAt: when,
        paidAt: when,
        recordedManually: true,
        manualNote: cleanNote,
      }], { session });
      await WalletTransaction.create([{
        organizer: organizerId,
        type: "DEBIT",
        amount: naira,
        reference: `WD-MANUAL-${withdrawal._id}`,
        description: `Payout made outside Paystack, recorded by admin — ${cleanNote}`,
      }], { session });
    });
  } finally {
    await session.endSession();
  }

  createNotification({
    recipientId: organizerId,
    type: "WITHDRAWAL",
    title: "Payout recorded on your account",
    message: `A payout of ₦${naira.toLocaleString("en-NG")} sent to your bank on ${when.toLocaleDateString("en-NG", { dateStyle: "medium", timeZone: "Africa/Lagos" })} has been recorded and deducted from your Tictify balance.`,
    href: "/organizer/withdraw",
    dedupeKey: `withdrawal:${withdrawal._id}:MANUAL`,
  }).catch((err) => console.error("WITHDRAWAL NOTIFICATION ERROR:", err.message));

  return { withdrawal, balanceAfter };
}

/* Settle a withdrawal the money check could not confirm (old APPROVED
   request with no evidence, or a copy of a Paystack payout).
   decision "not_paid" → closed as REJECTED; the wallet is untouched.
   decision "paid"     → deducted from the wallet now and recorded, so it
                         shows on the organizer's account and can't be
                         withdrawn again.
   The server re-checks that the row is still unconfirmed before acting. */
export async function reconcileUnconfirmedWithdrawal({ withdrawalId, decision, note, adminId }) {
  if (!["paid", "not_paid"].includes(decision)) throw Object.assign(new Error("Choose paid or not paid"), { httpStatus: 400 });
  const cleanNote = String(note || "").trim().slice(0, 240);
  if (cleanNote.length < 3) throw Object.assign(new Error("Add a short note saying how you checked (e.g. bank statement, 12 Mar)"), { httpStatus: 400 });
  if (!mongoose.isValidObjectId(withdrawalId)) throw Object.assign(new Error("Invalid withdrawal id"), { httpStatus: 400 });

  const target = await Withdrawal.findById(withdrawalId).select("organizer status amount paidAt approvedAt createdAt").lean();
  if (!target) throw Object.assign(new Error("Withdrawal not found"), { httpStatus: 404 });
  const { getOrganizerMoneyRecords } = await import("./organizerMoney.service.js");
  const records = await getOrganizerMoneyRecords(target.organizer);
  const row = records.withdrawals.find((w) => w.id === String(withdrawalId));
  if (!row?.canReconcile) throw Object.assign(new Error("This withdrawal is already confirmed or closed — nothing to settle"), { httpStatus: 409 });

  const session = await mongoose.startSession();
  let balanceAfter = null;
  try {
    await session.withTransaction(async () => {
      // Claim the row in its current state so two admins can't settle it twice.
      const claimed = await Withdrawal.findOneAndUpdate(
        { _id: withdrawalId, status: target.status, recordedManually: { $ne: true } },
        decision === "not_paid"
          ? { $set: { status: "REJECTED", failedAt: new Date(), failureCode: "RECONCILED_NOT_PAID", failureReason: `Checked by admin — not paid: ${cleanNote}`, processedBy: adminId } }
          : { $set: { status: "SUCCESS", recordedManually: true, manualNote: `Confirmed paid during reconciliation: ${cleanNote}`, paidAt: target.paidAt || target.approvedAt || target.createdAt, processedBy: adminId } },
        { new: true, session },
      );
      if (!claimed) throw Object.assign(new Error("Someone else just changed this withdrawal — reload and check again"), { httpStatus: 409 });
      if (decision === "paid") {
        const wallet = await Wallet.findOneAndUpdate(
          { organizer: target.organizer, balance: { $gte: target.amount } },
          { $inc: { balance: -target.amount, totalWithdrawn: target.amount } },
          { new: true, session },
        );
        if (!wallet) throw Object.assign(new Error("The wallet doesn't hold this amount, so it can't be deducted. If it was really paid, the organizer was overpaid — contact them."), { httpStatus: 409 });
        balanceAfter = wallet.balance;
        await WalletTransaction.create([{
          organizer: target.organizer,
          type: "DEBIT",
          amount: target.amount,
          reference: `WD-MANUAL-${withdrawalId}`,
          description: `Old withdrawal confirmed paid by admin — ${cleanNote}`,
        }], { session });
      }
    });
  } finally {
    await session.endSession();
  }
  if (decision === "paid") {
    createNotification({
      recipientId: target.organizer,
      type: "WITHDRAWAL",
      title: "Payout recorded on your account",
      message: `A payout of ₦${Number(target.amount).toLocaleString("en-NG")} sent to your bank earlier has been recorded and deducted from your Tictify balance.`,
      href: "/organizer/withdraw",
      dedupeKey: `withdrawal:${withdrawalId}:RECONCILED`,
    }).catch((err) => console.error("WITHDRAWAL NOTIFICATION ERROR:", err.message));
  }
  return { decision, balanceAfter };
}
