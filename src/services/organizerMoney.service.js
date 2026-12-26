/* ═══════════════════════════════════════════════════════════
   organizerMoney.service.js — what each organizer made, withdrew, and has left

   Every figure comes from database records, summed in kobo:

   made       = ticket earnings      SUCCESS Payments credited to the organizer
                                     (organizerAmount; installment plans count
                                     once, on their completing payment)
              + commissions earned   wallet CREDITs that aren't withdrawals
              − affiliate cuts       wallet DEBITs AFF-* (paid to affiliates)
   held       = cancelled events     wallet DEBITs CANCEL-* (kept for refunds)
   withdrawn  = withdrawals with EVIDENCE that money left (see below)
   processing = withdrawals in flight (money already held from the wallet)
   left       = Wallet.balance       — what the organizer can withdraw now

   Evidence that a withdrawal was paid (classifyWithdrawals):
   · Paystack confirmed it          SUCCESS/PAID with a Paystack reference
   · An admin recorded it           recordedManually (wallet debited with it)
   · The wallet was debited for it  a WD-HOLD/WD-MANUAL ledger row, not refunded
   · An admin marked it paid        status PAID/SUCCESS or a payment date, and
                                    it is not a copy of a Paystack payout
   An old APPROVED request with none of these is NOT counted: it is listed
   for review. A copy of a Paystack payout (same amount, paid through
   Paystack within 30 days) is not counted twice.

   Rule: nobody can withdraw more than they made. Only Paystack's
   confirmation is proof from outside our own database, so if manual payouts
   (even ones with a ledger row or an admin record) would push withdrawn
   above made, they are held back for review — weakest evidence first,
   newest first — instead of being counted. A wallet can't go below zero,
   so two manual payouts the earnings can't cover can't both be real.

   Check: made − held − withdrawn − processing should equal left. When it
   doesn't, the difference is reported, never hidden.
═══════════════════════════════════════════════════════════ */
import Payment from "../models/Payment.js";
import Wallet from "../models/Wallet.js";
import WalletTransaction from "../models/WalletTransaction.js";
import Withdrawal from "../models/Withdrawal.js";
import Event from "../models/Event.js";
import { hasPaystackPayout, withdrawalDisplayStatus } from "../utils/withdrawalStatus.js";

const kobo = (v) => Math.round(Number(v || 0) * 100);
const naira = (k) => k / 100;
const isWithdrawalEntry = (ref) => /^WD-/.test(String(ref || ""));
const DAY = 86400e3;
const DUPLICATE_WINDOW_MS = 30 * DAY;
const MONEY_STATUSES = ["APPROVED", "PAID", "SUCCESS"];

/* Classify one wallet-transaction record (non-withdrawal ones only). */
export function walletEntryKind(entry) {
  const ref = String(entry.reference || "");
  if (isWithdrawalEntry(ref)) return null;
  if (entry.type === "DEBIT" && ref.startsWith("CANCEL-")) return "heldForRefunds";
  if (entry.type === "DEBIT" && ref.startsWith("AFF-")) return "affiliateCuts";
  if (entry.type === "DEBIT") return "otherDebits";
  return "commissionsEarned";
}

/* Which withdrawals the wallet ledger shows as debited / refunded. */
export function withdrawalLedgerEvidence(ledgerEntries = []) {
  const debited = new Set();
  const refunded = new Set();
  for (const e of ledgerEntries) {
    // Any WD-…-<withdrawalId> row: debits hold/deduct it, credits refund it
    // (whatever the refund was named when it was written).
    const m = String(e.reference || "").match(/^WD-.+-([a-f0-9]{24})$/i);
    if (!m) continue;
    (e.type === "DEBIT" ? debited : refunded).add(m[1].toLowerCase());
  }
  return { debited, refunded };
}

const time = (w) => new Date(w.paidAt || w.approvedAt || w.createdAt || 0).getTime();

/* Pure: decide, with a reason, how every withdrawal counts.
   counted: "withdrawn" | "processing" | "review" | "none" */
export function classifyWithdrawals({ withdrawals = [], ledger = { debited: new Set(), refunded: new Set() }, madeK = Infinity }) {
  const out = withdrawals.map((w) => {
    const id = String(w._id || "").toLowerCase();
    const paystack = hasPaystackPayout(w);
    if (["PENDING", "PROCESSING"].includes(w.status) || (w.status === "APPROVED" && paystack)) {
      return { w, counted: "processing", evidence: "inFlight", reason: "On its way to the bank — already taken from the wallet" };
    }
    if (!MONEY_STATUSES.includes(w.status)) {
      return { w, counted: "none", evidence: "notPaid", reason: w.status === "FAILED" ? "Failed — money returned to the wallet" : `${w.status} — no money left` };
    }
    if (paystack) return { w, counted: "withdrawn", evidence: "paystack", reason: "Confirmed by Paystack" };
    if (w.recordedManually) return { w, counted: "withdrawn", evidence: "recorded", reason: "Payout outside Paystack, recorded by an admin and deducted from the wallet" };
    if (ledger.debited.has(id) && !ledger.refunded.has(id)) {
      return { w, counted: "withdrawn", evidence: "walletDebited", reason: "Manual payout — the wallet was debited for it" };
    }
    const markedPaid = w.status === "PAID" || w.status === "SUCCESS" || Boolean(w.paidAt);
    return markedPaid
      ? { w, counted: "withdrawn", evidence: "markedPaid", weak: true, reason: "Marked paid by an admin (no wallet record)" }
      : { w, counted: "review", evidence: "unconfirmed", reason: "Approved, but nothing shows the money was sent: no Paystack transfer, no payment date, no wallet deduction" };
  });

  // A manual row with the same amount as a Paystack payout made within 30
  // days after it is the same payout recorded twice — count it once.
  const paystackPaid = out.filter((r) => r.evidence === "paystack");
  const used = new Set();
  for (const r of out) {
    if (!["markedPaid", "unconfirmed"].includes(r.evidence)) continue;
    const copy = paystackPaid.find((p) => !used.has(p) && kobo(p.w.amount) === kobo(r.w.amount)
      && time(p.w) >= time(r.w) - DAY && time(p.w) - time(r.w) <= DUPLICATE_WINDOW_MS);
    if (copy) {
      used.add(copy);
      Object.assign(r, { counted: "review", evidence: "duplicate", weak: false, duplicateOf: String(copy.w._id),
        reason: `Same amount was paid through Paystack on ${new Date(time(copy.w)).toISOString().slice(0, 10)} — looks like the same payout recorded twice` });
    }
  }

  // Nobody can withdraw more than they made. Paystack's confirmation is the
  // only outside proof, so manual payouts are held back first: weakest
  // evidence first, newest first, until withdrawn fits within earnings.
  const STRENGTH = { markedPaid: 0, walletDebited: 1, recorded: 2 };
  const EVIDENCE_TEXT = { markedPaid: "it was marked paid", walletDebited: "it has a wallet deduction record", recorded: "an admin recorded it" };
  let withdrawnK = out.filter((r) => r.counted === "withdrawn").reduce((t, r) => t + kobo(r.w.amount), 0);
  const manual = out
    .filter((r) => r.counted === "withdrawn" && r.evidence in STRENGTH)
    .sort((a, b) => (STRENGTH[a.evidence] - STRENGTH[b.evidence]) || (time(b.w) - time(a.w)));
  for (const r of manual) {
    if (withdrawnK <= madeK) break;
    withdrawnK -= kobo(r.w.amount);
    Object.assign(r, {
      counted: "review", heldBackEvidence: r.evidence, evidence: "exceedsEarnings",
      reason: `Not counted: ${EVIDENCE_TEXT[r.evidence]}, but counting it would make withdrawals larger than what they made — the earnings can't cover it`,
    });
  }
  return out;
}

/* Pure: one organizer's figures from their records. All inputs in naira. */
export function summarizeOrganizerMoney({ ticketEarnings = 0, walletEntries = [], withdrawals = [], withdrawalLedger = [], walletBalance = null }) {
  const k = { ticketEarnings: kobo(ticketEarnings), commissionsEarned: 0, affiliateCuts: 0, otherDebits: 0, heldForRefunds: 0 };
  for (const entry of walletEntries) {
    const kind = walletEntryKind(entry);
    if (kind) k[kind] += kobo(entry.amount);
  }
  const madeK = k.ticketEarnings + k.commissionsEarned - k.affiliateCuts;
  const classified = classifyWithdrawals({ withdrawals, ledger: withdrawalLedgerEvidence(withdrawalLedger), madeK });

  let withdrawnK = 0, toBankK = 0, feesK = 0, processingK = 0, reviewK = 0;
  let paidCount = 0, manualCount = 0, processingCount = 0, reviewCount = 0;
  for (const r of classified) {
    if (r.counted === "withdrawn") {
      withdrawnK += kobo(r.w.amount);
      toBankK += kobo(r.w.netAmount ?? r.w.amount);
      feesK += kobo(r.w.transferFee);
      paidCount += 1;
      if (r.evidence !== "paystack") manualCount += 1;
    } else if (r.counted === "processing") {
      processingK += kobo(r.w.amount);
      processingCount += 1;
    } else if (r.counted === "review") {
      reviewK += kobo(r.w.amount);
      reviewCount += 1;
    }
  }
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
    notCounted: naira(reviewK),
    notCountedCount: reviewCount,
    // Only Paystack-confirmed payouts can exceed earnings now: that means
    // sales are missing from the records, not that payouts are wrong.
    overWithdrawn: classified.filter((r) => r.counted === "withdrawn" && r.evidence === "paystack").reduce((t, r) => t + kobo(r.w.amount), 0) > madeK,
    left: leftK == null ? 0 : naira(leftK),
    hasWallet: leftK != null,
    expectedLeft: naira(expectedLeftK),
    difference: naira((leftK ?? 0) - expectedLeftK),
    addsUp: (leftK ?? 0) === expectedLeftK,
    _classified: classified,
  };
}

const creditedTo = { $ifNull: ["$salesOrganizer", "$organizer"] };
const ticketSale = { status: "SUCCESS", countsAsTicketSale: { $ne: false } };
/* Older payments predate organizerAmount: rebuild it as what the guest paid
   minus Tictify's fee and the processing fee (both added on top of tickets). */
const organizerShare = {
  $ifNull: ["$organizerAmount", { $max: [0, { $subtract: [{ $ifNull: ["$amount", 0] }, { $add: [{ $ifNull: ["$platformFee", 0] }, { $ifNull: ["$processingFee", 0] }] }] }] }],
};
export const paymentShare = (p) => (p.organizerAmount != null ? Number(p.organizerAmount) : Math.max(0, Number(p.amount || 0) - Number(p.platformFee || 0) - Number(p.processingFee || 0)));

const WITHDRAWAL_FIELDS = "organizer amount netAmount transferFee status paystackReference paystackTransferCode paidAt approvedAt createdAt recordedManually";
const publicSummary = ({ _classified, ...summary }) => summary;

/* Figures for many organizers in five queries. Returns Map(id → summary). */
export async function getOrganizersMoney(organizerIds) {
  const all = await computeOrganizersMoney(organizerIds);
  return new Map([...all].map(([id, summary]) => [id, publicSummary(summary)]));
}

/* How every withdrawal of these users counts — the one rule the Paystack
   activity page and the organizers page share. Map(withdrawalId → verdict). */
export async function getWithdrawalVerdicts(organizerIds) {
  const all = await computeOrganizersMoney(organizerIds);
  const verdicts = new Map();
  for (const summary of all.values()) {
    for (const { w, counted, evidence, reason } of summary._classified) verdicts.set(String(w._id), { counted, evidence, reason });
  }
  return verdicts;
}

async function computeOrganizersMoney(organizerIds) {
  const ids = organizerIds.map(String);
  const [earnRows, wallets, entries, ledger, withdrawals] = await Promise.all([
    Payment.aggregate([
      { $match: ticketSale },
      { $group: { _id: creditedTo, total: { $sum: organizerShare } } },
    ]),
    Wallet.find({ organizer: { $in: organizerIds } }).select("organizer balance").lean(),
    WalletTransaction.find({ organizer: { $in: organizerIds }, reference: { $not: /^WD-/ } }).select("organizer type amount reference").lean(),
    WalletTransaction.find({ organizer: { $in: organizerIds }, reference: /^WD-/ }).select("organizer type reference").lean(),
    Withdrawal.find({ organizer: { $in: organizerIds } }).select(WITHDRAWAL_FIELDS).lean(),
  ]);
  const group = (rows) => rows.reduce((m, r) => { const key = String(r.organizer); (m.get(key) || m.set(key, []).get(key)).push(r); return m; }, new Map());
  const earn = new Map(earnRows.map((r) => [String(r._id), r.total]));
  const bal = new Map(wallets.map((w) => [String(w.organizer), w.balance]));
  const ent = group(entries);
  const led = group(ledger);
  const wds = group(withdrawals);
  return new Map(ids.map((id) => [id, summarizeOrganizerMoney({
    ticketEarnings: earn.get(id) || 0,
    walletEntries: ent.get(id) || [],
    withdrawalLedger: led.get(id) || [],
    withdrawals: wds.get(id) || [],
    walletBalance: bal.has(id) ? bal.get(id) : null,
  })]));
}

/* One organizer, with every record behind every figure. */
export async function getOrganizerMoneyRecords(organizerId) {
  const [payments, wallet, entries, ledger, withdrawals] = await Promise.all([
    Payment.find({ ...ticketSale, $or: [{ salesOrganizer: organizerId }, { organizer: organizerId }] })
      .select("reference amount organizerAmount platformFee processingFee quantity ticketType event email verifiedAt createdAt installmentPlan salesOrganizer organizer")
      .sort({ createdAt: -1 }).lean(),
    Wallet.findOne({ organizer: organizerId }).select("balance updatedAt").lean(),
    WalletTransaction.find({ organizer: organizerId, reference: { $not: /^WD-/ } }).sort({ createdAt: -1 }).lean(),
    WalletTransaction.find({ organizer: organizerId, reference: /^WD-/ }).select("type reference").lean(),
    Withdrawal.find({ organizer: organizerId }).sort({ createdAt: -1 })
      .select(`${WITHDRAWAL_FIELDS} bankDetails failureReason manualNote`).lean(),
  ]);
  // Same rule as the aggregate: credited to salesOrganizer, else organizer.
  const own = payments.filter((p) => String(p.salesOrganizer || p.organizer) === String(organizerId));
  const eventIds = [...new Set(own.map((p) => String(p.event)).filter(Boolean))];
  const events = new Map((await Event.find({ _id: { $in: eventIds } }).select("title").lean()).map((e) => [String(e._id), e.title]));

  const { _classified: classified, ...summary } = summarizeOrganizerMoney({
    ticketEarnings: naira(own.reduce((t, p) => t + kobo(paymentShare(p)), 0)),
    walletEntries: entries,
    withdrawalLedger: ledger,
    withdrawals,
    walletBalance: wallet ? wallet.balance : null,
  });
  return {
    summary,
    walletUpdatedAt: wallet?.updatedAt || null,
    sales: own.map((p) => ({
      date: p.verifiedAt || p.createdAt, reference: p.reference, event: events.get(String(p.event)) || "",
      ticketType: p.ticketType || "", quantity: p.quantity || 1, buyer: p.email || "",
      paidByGuest: p.amount || 0, tictifyFee: p.platformFee || 0, earned: paymentShare(p),
      kind: p.installmentPlan ? "Installment plan (completed)" : p.organizerAmount == null ? "Ticket order (older record — share rebuilt)" : "Ticket order",
    })),
    adjustments: entries.map((e) => ({
      date: e.createdAt, reference: e.reference, description: e.description || "",
      kind: walletEntryKind(e), sign: e.type === "DEBIT" ? -1 : 1, amount: e.amount,
    })),
    withdrawals: classified.map(({ w, counted, evidence, heldBackEvidence, reason, duplicateOf }) => ({
      date: w.paidAt || w.approvedAt || w.createdAt, requestedAt: w.createdAt, id: String(w._id),
      status: withdrawalDisplayStatus(w), storedStatus: w.status, counted, evidence, reason, duplicateOf: duplicateOf || "",
      // Settled from here: anything held for review, except a payout an admin
      // recorded (that already took the money from the wallet).
      canReconcile: counted === "review" && heldBackEvidence !== "recorded",
      channel: hasPaystackPayout(w) ? "Paystack transfer" : MONEY_STATUSES.includes(w.status) ? "Manual (outside Paystack)" : "",
      paystackReference: w.paystackReference || "", bank: w.bankDetails?.bankName || "",
      accountLast4: String(w.bankDetails?.accountNumber || "").slice(-4),
      amount: w.amount || 0, toBank: w.netAmount ?? w.amount ?? 0, fee: w.transferFee || 0,
      note: w.recordedManually ? `Recorded by admin: ${w.manualNote || ""}` : w.failureReason || "",
    })),
  };
}
