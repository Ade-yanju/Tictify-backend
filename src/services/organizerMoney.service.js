/* ═══════════════════════════════════════════════════════════
   organizerMoney.service.js — what each organizer made, withdrew, and has left

   Every figure comes from database records, summed in kobo:

   made       = ticket earnings      SUCCESS Payments credited to the organizer
                                     (organizerAmount; installment plans count
                                     once, on their completing payment)
              + commissions earned   wallet CREDITs that aren't withdrawals
                                     (affiliate / ambassador commission)
              − affiliate cuts       wallet DEBITs AFF-* (paid to affiliates)
   held       = cancelled events     wallet DEBITs CANCEL-* (kept for refunds)
   withdrawn  = withdrawals paid out (Paystack SUCCESS/PAID, or manual payouts)
   processing = withdrawals in flight (money already held from the wallet)
   left       = Wallet.balance       — what the organizer can withdraw now

   Check: made − held − withdrawn − processing should equal left. When it
   doesn't, the difference is reported, never hidden (old manual payouts or
   hand-edited wallets are the usual cause).
═══════════════════════════════════════════════════════════ */
import Payment from "../models/Payment.js";
import Wallet from "../models/Wallet.js";
import WalletTransaction from "../models/WalletTransaction.js";
import Withdrawal from "../models/Withdrawal.js";
import Event from "../models/Event.js";
import { isPaidOut, isManualPayout, withdrawalDisplayStatus, IN_FLIGHT_WITHDRAWAL_FILTER, PAID_OUT_WITHDRAWAL_FILTER } from "../utils/withdrawalStatus.js";

const kobo = (v) => Math.round(Number(v || 0) * 100);
const naira = (k) => k / 100;
const isWithdrawalEntry = (ref) => /^WD-/.test(String(ref || ""));

function isInFlight(w) {
  if (["PENDING", "PROCESSING"].includes(w.status)) return true;
  return w.status === "APPROVED" && !isManualPayout(w);
}

/* Classify one wallet-transaction record (non-withdrawal ones only). */
export function walletEntryKind(entry) {
  const ref = String(entry.reference || "");
  if (isWithdrawalEntry(ref)) return null;
  if (entry.type === "DEBIT" && ref.startsWith("CANCEL-")) return "heldForRefunds";
  if (entry.type === "DEBIT" && ref.startsWith("AFF-")) return "affiliateCuts";
  if (entry.type === "DEBIT") return "otherDebits";
  return "commissionsEarned";
}

/* Pure: one organizer's figures from their records. All inputs in naira. */
export function summarizeOrganizerMoney({ ticketEarnings = 0, walletEntries = [], withdrawals = [], walletBalance = null }) {
  const k = { ticketEarnings: kobo(ticketEarnings), commissionsEarned: 0, affiliateCuts: 0, otherDebits: 0, heldForRefunds: 0 };
  for (const entry of walletEntries) {
    const kind = walletEntryKind(entry);
    if (kind) k[kind] += kobo(entry.amount);
  }
  let withdrawnK = 0, toBankK = 0, feesK = 0, processingK = 0, paidCount = 0, manualCount = 0, processingCount = 0;
  for (const w of withdrawals) {
    if (isPaidOut(w)) {
      withdrawnK += kobo(w.amount);
      toBankK += kobo(w.netAmount ?? w.amount);
      feesK += kobo(w.transferFee);
      paidCount += 1;
      if (isManualPayout(w)) manualCount += 1;
    } else if (isInFlight(w)) {
      processingK += kobo(w.amount);
      processingCount += 1;
    }
  }
  const madeK = k.ticketEarnings + k.commissionsEarned - k.affiliateCuts;
  const expectedLeftK = madeK - k.heldForRefunds - k.otherDebits - withdrawnK - processingK;
  const leftK = walletBalance == null ? null : kobo(walletBalance);
  return {
    made: naira(madeK),
    ticketEarnings: naira(k.ticketEarnings),
    commissionsEarned: naira(k.commissionsEarned),
    affiliateCuts: naira(k.affiliateCuts),
    heldForRefunds: naira(k.heldForRefunds),
    otherDebits: naira(k.otherDebits),
    withdrawn: naira(withdrawnK),
    withdrawnToBank: naira(toBankK),
    withdrawalFees: naira(feesK),
    withdrawalCount: paidCount,
    manualWithdrawalCount: manualCount,
    processing: naira(processingK),
    processingCount,
    left: leftK == null ? 0 : naira(leftK),
    hasWallet: leftK != null,
    expectedLeft: naira(expectedLeftK),
    difference: naira((leftK ?? 0) - expectedLeftK),
    addsUp: (leftK ?? 0) === expectedLeftK,
  };
}

const creditedTo = { $ifNull: ["$salesOrganizer", "$organizer"] };
const ticketSale = { status: "SUCCESS", countsAsTicketSale: { $ne: false } };

/* Figures for many organizers in four queries. Returns Map(id → summary). */
export async function getOrganizersMoney(organizerIds) {
  const ids = organizerIds.map(String);
  const [earnRows, wallets, entries, withdrawals] = await Promise.all([
    Payment.aggregate([
      { $match: ticketSale },
      { $group: { _id: creditedTo, total: { $sum: { $ifNull: ["$organizerAmount", 0] } } } },
    ]),
    Wallet.find({ organizer: { $in: organizerIds } }).select("organizer balance").lean(),
    WalletTransaction.find({ organizer: { $in: organizerIds }, reference: { $not: /^WD-/ } }).select("organizer type amount reference").lean(),
    Withdrawal.find({ organizer: { $in: organizerIds }, $or: [PAID_OUT_WITHDRAWAL_FILTER, IN_FLIGHT_WITHDRAWAL_FILTER] })
      .select("organizer amount netAmount transferFee status paystackReference paystackTransferCode").lean(),
  ]);
  const group = (rows) => rows.reduce((m, r) => { const key = String(r.organizer); (m.get(key) || m.set(key, []).get(key)).push(r); return m; }, new Map());
  const earn = new Map(earnRows.map((r) => [String(r._id), r.total]));
  const bal = new Map(wallets.map((w) => [String(w.organizer), w.balance]));
  const ent = group(entries);
  const wds = group(withdrawals);
  return new Map(ids.map((id) => [id, summarizeOrganizerMoney({
    ticketEarnings: earn.get(id) || 0,
    walletEntries: ent.get(id) || [],
    withdrawals: wds.get(id) || [],
    walletBalance: bal.has(id) ? bal.get(id) : null,
  })]));
}

/* One organizer, with every record behind every figure. */
export async function getOrganizerMoneyRecords(organizerId) {
  const [payments, wallet, entries, withdrawals] = await Promise.all([
    Payment.find({ ...ticketSale, $or: [{ salesOrganizer: organizerId }, { organizer: organizerId }] })
      .select("reference amount organizerAmount platformFee quantity ticketType event email verifiedAt createdAt installmentPlan salesOrganizer organizer")
      .sort({ createdAt: -1 }).lean(),
    Wallet.findOne({ organizer: organizerId }).select("balance updatedAt").lean(),
    WalletTransaction.find({ organizer: organizerId, reference: { $not: /^WD-/ } }).sort({ createdAt: -1 }).lean(),
    Withdrawal.find({ organizer: organizerId }).sort({ createdAt: -1 })
      .select("amount netAmount transferFee status bankDetails paystackReference paystackTransferCode approvedAt paidAt createdAt failureReason recordedManually manualNote").lean(),
  ]);
  // Same rule as the aggregate: credited to salesOrganizer, else organizer.
  const own = payments.filter((p) => String(p.salesOrganizer || p.organizer) === String(organizerId));
  const eventIds = [...new Set(own.map((p) => String(p.event)).filter(Boolean))];
  const events = new Map((await Event.find({ _id: { $in: eventIds } }).select("title").lean()).map((e) => [String(e._id), e.title]));

  const summary = summarizeOrganizerMoney({
    ticketEarnings: naira(own.reduce((t, p) => t + kobo(p.organizerAmount), 0)),
    walletEntries: entries,
    withdrawals,
    walletBalance: wallet ? wallet.balance : null,
  });
  return {
    summary,
    walletUpdatedAt: wallet?.updatedAt || null,
    sales: own.map((p) => ({
      date: p.verifiedAt || p.createdAt, reference: p.reference, event: events.get(String(p.event)) || "",
      ticketType: p.ticketType || "", quantity: p.quantity || 1, buyer: p.email || "",
      paidByGuest: p.amount || 0, tictifyFee: p.platformFee || 0, earned: p.organizerAmount || 0,
      kind: p.installmentPlan ? "Installment plan (completed)" : "Ticket order",
    })),
    adjustments: entries.map((e) => ({
      date: e.createdAt, reference: e.reference, description: e.description || "",
      kind: walletEntryKind(e), sign: e.type === "DEBIT" ? -1 : 1, amount: e.amount,
    })),
    withdrawals: withdrawals.map((w) => ({
      date: w.paidAt || w.approvedAt || w.createdAt, id: String(w._id), status: withdrawalDisplayStatus(w), storedStatus: w.status,
      counted: isPaidOut(w) ? "withdrawn" : isInFlight(w) ? "processing" : "not counted",
      channel: isManualPayout(w) ? "Manual (outside Paystack)" : w.paystackReference || w.paystackTransferCode ? "Paystack transfer" : "",
      paystackReference: w.paystackReference || "", bank: w.bankDetails?.bankName || "",
      accountLast4: String(w.bankDetails?.accountNumber || "").slice(-4),
      amount: w.amount || 0, toBank: w.netAmount ?? w.amount ?? 0, fee: w.transferFee || 0, note: w.recordedManually ? `Recorded by admin: ${w.manualNote || ""}` : w.failureReason || "",
    })),
  };
}
