/* =====================================================
   PAYSTACK REVENUE — exact, reconciled money figures
   -----------------------------------------------------
   Money IN comes from Paystack itself (every successful payment, with the
   fee Paystack actually took). Each payment is matched by reference to the
   Tictify record that explains it, which supplies the Tictify fee and the
   ticket revenue. Everything is summed as integer kobo, and the parts are
   built so they always add back up to exactly what Paystack collected:

     collected = ticket revenue + Tictify fee + processing fees charged
               + installment deposits held + affiliate memberships
               + unmatched payments + difference vs Tictify records

   Money OUT to organizers comes from Tictify's withdrawals (Paystack AND
   manual payouts). Settlements come from Paystack's settlement records.
===================================================== */
import Payment from "../models/Payment.js";
import InstallmentPlan from "../models/InstallmentPlan.js";
import AffiliateSignup from "../models/AffiliateSignup.js";
import BillboardBooking from "../models/BillboardBooking.js";
import Withdrawal from "../models/Withdrawal.js";
import {
  getAllPaystackTransactions,
  getAllPaystackSettlements,
  getAllPaystackTransfers,
  getAllPaystackLedger,
  getAvailableBalance,
  effectiveHistoryFrom,
  koboToNaira,
  PAYSTACK_HISTORY_FROM,
} from "./paystack.service.js";
import { hasPaystackPayout, isPaidOut } from "../utils/withdrawalStatus.js";
import { getWithdrawalVerdicts } from "./organizerMoney.service.js";
import { buildWithdrawalReferenceMap, matchWithdrawal } from "../utils/paystackMatch.js";
import { buildMoneyOutAudit } from "./moneyOutAudit.service.js";
import { buildSettlementTimeline, classifySettlements } from "./settlementTimeline.service.js";

export const SETTLEMENT_OWNER = process.env.PAYSTACK_SETTLEMENT_OWNER || "Nelson";
export const SETTLEMENT_ACCOUNT = process.env.PAYSTACK_SETTLEMENT_ACCOUNT || "Moniepoint";
/* Transfers from the balance that match no organizer withdrawal belong to
   this person (same rule as the activity screen). */
export const UNLINKED_OWNER = process.env.PAYSTACK_UNLINKED_OWNER || "Nelson";

/* Naira stored in Mongo → integer kobo. */
const k = (naira) => {
  const n = Number(naira);
  return Number.isFinite(n) ? Math.round(n * 100) : 0;
};
const naira = koboToNaira;
const isNgn = (row) => !row?.currency || row.currency === "NGN";
const txKobo = (tx) => (tx.amountKobo != null ? tx.amountKobo : k(tx.amount));
const txFeeKobo = (tx) => (tx.feesKobo != null ? tx.feesKobo : k(tx.fees));

function inRange(dateValue, from, to) {
  if (!dateValue) return false;
  const t = new Date(dateValue).getTime();
  if (Number.isNaN(t)) return false;
  if (from && t < new Date(from).getTime()) return false;
  if (to && t > new Date(to).getTime()) return false;
  return true;
}

/* When the money left for a paid-out withdrawal. */
export function withdrawalPaidDate(w) {
  return w.paidAt || w.approvedAt || w.updatedAt || w.createdAt || null;
}

/* ── Pure arithmetic (no I/O) — unit tested ── */
export function buildRevenueBreakdown({
  transactions = [],
  paymentsByRef = new Map(),
  plansById = new Map(),
  signupsByRef = new Map(),
  advertsByRef = new Map(),
  withdrawals = [],
  settlements = [],
  transfers = [],
  availableBalance = null,
  from,
  to,
  settlementOwner = SETTLEMENT_OWNER,
  settlementAccount = SETTLEMENT_ACCOUNT,
  transferOwner = UNLINKED_OWNER,
  // Map(withdrawalId → { counted }) from organizerMoney.service — evidence
  // based. Without it, the stored status alone decides (tests, fallbacks).
  withdrawalVerdicts = null,
  // Map(settlementId → { destination, evidence }) from classifySettlements.
  // A settlement credited to the Paystack balance stayed in Paystack: it is
  // not money paid to the owner's settlement account.
  settlementDestinations = null,
}) {
  const c = {
    grossKobo: 0, count: 0, paystackFeeKobo: 0,
    ticketKobo: 0, tictifyKobo: 0, processingKobo: 0,
    heldKobo: 0, membershipKobo: 0, unmatchedKobo: 0, differenceKobo: 0,
    ticketTxFeeKobo: 0, membershipCount: 0, unmatchedCount: 0, recoveredCount: 0,
    ticketOrders: 0, otherCurrency: 0, advertKobo: 0, advertCount: 0,
  };
  const unmatched = [];
  const planPrincipal = new Map();
  // Evidence: the exact records behind each figure, collected in the same
  // loops that add them up (kobo; converted on return).
  const ev = { collected: [], paidToOrganizers: [], autoSettled: [], fromBalance: [] };
  const planRows = new Map();

  for (const tx of transactions) {
    if (String(tx.status || "success").toLowerCase() !== "success") continue;
    if (!isNgn(tx)) { c.otherCurrency += 1; continue; }
    const amount = txKobo(tx);
    const fee = txFeeKobo(tx);
    c.grossKobo += amount;
    c.paystackFeeKobo += fee;
    c.count += 1;
    const row = {
      date: tx.paidAt || tx.createdAt || null, reference: tx.reference || "", transactionId: tx.id ?? "",
      customer: tx.customerEmail || "", channel: tx.channel || "",
      amount, paystackFee: fee, tictifyFee: 0, ticketRevenue: 0, kind: "", note: "",
    };
    ev.collected.push(row);

    const payment = paymentsByRef.get(String(tx.reference));
    if (payment && (payment.paymentType === "INSTALLMENT" || payment.installmentPlan)) {
      // Each installment = principal (toward ticket + Tictify fee) + its processing fee.
      const processing = Math.min(k(payment.processingFee), amount);
      c.processingKobo += processing;
      c.ticketTxFeeKobo += fee;
      const planId = String(payment.installmentPlan || `payment:${payment.reference}`);
      planPrincipal.set(planId, (planPrincipal.get(planId) || 0) + (amount - processing));
      row.kind = "Installment payment";
      if (!planRows.has(planId)) planRows.set(planId, []);
      planRows.get(planId).push(row);
      continue;
    }
    if (payment) {
      const ticket = k(payment.organizerAmount);
      const tictify = k(payment.platformFee);
      const processing = k(payment.processingFee);
      c.ticketKobo += ticket;
      c.tictifyKobo += tictify;
      c.processingKobo += processing;
      c.differenceKobo += amount - (ticket + tictify + processing);
      c.ticketTxFeeKobo += fee;
      c.ticketOrders += 1;
      // Recovered from Paystack metadata when the order record was missing:
      // the whole payment was booked as ticket revenue, with no fee split.
      if (!tictify && !processing && ticket === amount) c.recoveredCount += 1;
      row.kind = !tictify && !processing && ticket === amount ? "Ticket order (rebuilt from Paystack, no fee split)" : "Ticket order";
      row.tictifyFee = tictify;
      row.ticketRevenue = ticket;
      if (amount !== ticket + tictify + processing) row.note = `Paystack amount differs from the order record by ${naira(amount - (ticket + tictify + processing))}`;
      continue;
    }
    if (signupsByRef.has(String(tx.reference))) {
      c.membershipKobo += amount;
      c.membershipCount += 1;
      row.kind = "Affiliate membership";
      continue;
    }
    if (advertsByRef.has(String(tx.reference))) {
      const booking = advertsByRef.get(String(tx.reference));
      c.advertKobo += amount;
      c.advertCount += 1;
      row.kind = "Billboard advert";
      row.note = [booking.contact?.company, booking.plan?.name].filter(Boolean).join(" · ");
      continue;
    }
    c.unmatchedKobo += amount;
    c.unmatchedCount += 1;
    row.kind = "Not matched to a Tictify record";
    if (unmatched.length < 50) {
      unmatched.push({
        reference: tx.reference, amount: naira(amount), paystackFee: naira(fee),
        customerEmail: tx.customerEmail || "", paidAt: tx.paidAt || tx.createdAt || null,
      });
    }
  }

  // Installment plans: a plan fully paid inside the range is ticket revenue +
  // Tictify fee; anything else is a deposit Tictify is still holding.
  let completedPlans = 0;
  let heldPlans = 0;
  for (const [planId, principal] of planPrincipal) {
    const plan = plansById.get(planId);
    const split = plan ? k(plan.ticketSubtotal) + k(plan.platformFee) : -1;
    const rowsForPlan = (planRows.get(planId) || []).sort((a, b) => new Date(a.date) - new Date(b.date));
    if (plan && plan.status === "PAID" && principal === split) {
      c.ticketKobo += k(plan.ticketSubtotal);
      c.tictifyKobo += k(plan.platformFee);
      completedPlans += 1;
      // The plan's ticket revenue + Tictify fee are booked on its final payment.
      rowsForPlan.forEach((r, i) => {
        if (i === rowsForPlan.length - 1) {
          r.ticketRevenue = k(plan.ticketSubtotal);
          r.tictifyFee = k(plan.platformFee);
          r.note = `Completes installment plan ${planId} (${rowsForPlan.length} payments)`;
        } else {
          r.note = `Part of installment plan ${planId} — counted on its final payment`;
        }
      });
    } else {
      c.heldKobo += principal;
      heldPlans += 1;
      rowsForPlan.forEach((r) => { r.note = `Deposit for installment plan ${planId} — not finished, held`; });
    }
  }

  // ── Withdrawals paid to organizers (Paystack + manual) ──
  const bucket = () => ({ count: 0, toBankKobo: 0, walletKobo: 0, feesKobo: 0 });
  const viaPaystack = bucket();
  const manual = bucket();
  const inFlight = bucket();
  const manualItems = [];
  const unconfirmed = { ...bucket(), items: [] };
  for (const w of withdrawals) {
    const toBank = k(w.netAmount ?? w.amount);
    const verdict = withdrawalVerdicts?.get(String(w._id));
    const paid = verdict ? verdict.counted === "withdrawn" : isPaidOut(w);
    if (verdict?.counted === "review") {
      if (!inRange(withdrawalPaidDate(w), from, to)) continue;
      unconfirmed.count += 1;
      unconfirmed.toBankKobo += toBank;
      unconfirmed.walletKobo += k(w.amount);
      unconfirmed.items.push({ id: String(w._id), organizer: w.organizer?.name || "Organizer", amountToBank: naira(toBank), storedStatus: w.status, date: withdrawalPaidDate(w), reason: verdict.reason });
      continue;
    }
    if (paid) {
      if (!inRange(withdrawalPaidDate(w), from, to)) continue;
      const target = hasPaystackPayout(w) ? viaPaystack : manual;
      target.count += 1;
      target.toBankKobo += toBank;
      target.walletKobo += k(w.amount);
      target.feesKobo += k(w.transferFee);
      ev.paidToOrganizers.push({
        date: withdrawalPaidDate(w), withdrawalId: String(w._id),
        organizer: w.organizer?.name || "Organizer", organizerEmail: w.organizer?.email || "",
        channel: target === manual ? "Manual (outside Paystack)" : "Paystack transfer",
        paystackReference: w.paystackReference || w.paystackTransferCode || "",
        storedStatus: w.status, bank: w.bankDetails?.bankName || "",
        accountLast4: String(w.bankDetails?.accountNumber || "").slice(-4),
        amount: toBank, walletDebited: k(w.amount), fee: k(w.transferFee), counted: true,
      });
      if (target === manual) {
        manualItems.push({
          id: String(w._id),
          organizer: w.organizer?.name || "Organizer",
          organizerEmail: w.organizer?.email || "",
          amountToBank: naira(toBank),
          walletDebited: naira(k(w.amount)),
          fee: naira(k(w.transferFee)),
          bankName: w.bankDetails?.bankName || "",
          accountLast4: String(w.bankDetails?.accountNumber || "").slice(-4),
          storedStatus: w.status,
          paidAt: withdrawalPaidDate(w),
        });
      }
    } else if (["PENDING", "PROCESSING"].includes(w.status) || (w.status === "APPROVED" && hasPaystackPayout(w))) {
      if (!inRange(w.createdAt, from, to)) continue;
      inFlight.count += 1;
      inFlight.toBankKobo += toBank;
      inFlight.walletKobo += k(w.amount);
    }
  }
  manualItems.sort((a, b) => new Date(b.paidAt) - new Date(a.paidAt));

  // ── Settlements to the business settlement account ──
  const s = { settledKobo: 0, settledCount: 0, pendingKobo: 0, pendingCount: 0, failedKobo: 0, failedCount: 0, feesKobo: 0, subaccountKobo: 0, subaccountCount: 0, balanceKobo: 0, balanceCount: 0 };
  for (const st of settlements) {
    if (!isNgn(st)) continue;
    if (st.subaccountCode) { s.subaccountKobo += st.paidKobo || 0; s.subaccountCount += 1; continue; }
    const status = String(st.status || "").toLowerCase();
    const where = settlementDestinations?.get(String(st.id));
    const intoBalance = where?.destination === "balance";
    ev.autoSettled.push({
      date: st.settlementDate || st.createdAt || null, settlementId: st.id ?? "", status,
      amount: st.paidKobo || 0, processed: st.processedKobo || 0, fee: st.feesKobo || 0, deductions: st.deductionsKobo || 0,
      destination: where ? (intoBalance ? "Paystack balance (stayed in Paystack)" : settlementAccount) : "",
      evidence: where?.evidence || "",
      counted: ["success", "successful", "settled", "paid"].includes(status) && !intoBalance,
    });
    if (intoBalance) {
      s.balanceKobo += st.paidKobo || 0;
      s.balanceCount += 1;
    } else if (status === "success" || status === "successful" || status === "settled" || status === "paid") {
      s.settledKobo += st.paidKobo || 0;
      s.settledCount += 1;
      s.feesKobo += st.feesKobo || 0;
    } else if (status === "failed" || status === "reversed") {
      s.failedKobo += st.paidKobo || 0;
      s.failedCount += 1;
    } else {
      s.pendingKobo += st.paidKobo || 0;
      s.pendingCount += 1;
    }
  }

  // ── Type 2: settled money that sat in the Paystack balance and left by a
  // transfer someone started. Transfers matching an organizer withdrawal are
  // payouts; every other one is linked to the owner. ──
  const byReference = buildWithdrawalReferenceMap(withdrawals);
  const t = { paidKobo: 0, paidCount: 0, feesKobo: 0, pendingKobo: 0, pendingCount: 0, failedKobo: 0, failedCount: 0, organizerPaidKobo: 0, organizerPaidCount: 0 };
  const recipients = new Map();
  for (const tr of transfers) {
    if (!isNgn(tr)) continue;
    const amount = tr.amountKobo != null ? tr.amountKobo : k(tr.amount);
    const status = String(tr.status || "").toLowerCase();
    if (matchWithdrawal([tr.id, tr.reference, tr.transferCode], byReference)) {
      if (status === "success") { t.organizerPaidKobo += amount; t.organizerPaidCount += 1; }
      continue;
    }
    ev.fromBalance.push({
      date: tr.transferredAt || tr.createdAt || null, transferId: tr.id ?? "", reference: tr.reference || "",
      transferCode: tr.transferCode || "", recipient: tr.recipientName || "Unknown recipient",
      bank: tr.bankName || "", accountLast4: tr.accountLast4 || "", reason: tr.reason || "", status,
      amount, fee: tr.feeKobo != null ? tr.feeKobo : k(tr.fee), counted: status === "success",
    });
    if (status === "success") {
      t.paidKobo += amount;
      t.paidCount += 1;
      t.feesKobo += tr.feeKobo != null ? tr.feeKobo : k(tr.fee);
      const who = [tr.recipientName || "Unknown recipient", tr.bankName, tr.accountLast4 ? `····${tr.accountLast4}` : ""].filter(Boolean).join(" · ");
      const row = recipients.get(who) || { recipient: who, count: 0, kobo: 0 };
      row.count += 1;
      row.kobo += amount;
      recipients.set(who, row);
    } else if (["failed", "reversed", "rejected", "abandoned"].includes(status)) {
      t.failedKobo += amount;
      t.failedCount += 1;
    } else {
      t.pendingKobo += amount;
      t.pendingCount += 1;
    }
  }

  const out = (b) => ({ count: b.count, amountToBank: naira(b.toBankKobo), walletDebited: naira(b.walletKobo), fees: naira(b.feesKobo) });
  const paidToBankKobo = viaPaystack.toBankKobo + manual.toBankKobo;

  const MONEY = new Set(["amount", "paystackFee", "tictifyFee", "ticketRevenue", "walletDebited", "fee", "processed", "deductions"]);
  const finish = (rows) => {
    const totals = {};
    const counted = rows.filter((r) => r.counted !== false);
    for (const key of MONEY) {
      if (rows.some((r) => key in r)) totals[key] = naira(counted.reduce((sum, r) => sum + (r[key] || 0), 0));
    }
    return {
      count: counted.length,
      totals,
      rows: rows
        .slice()
        .sort((a, b) => new Date(b.date || 0) - new Date(a.date || 0))
        .map((r) => Object.fromEntries(Object.entries(r).map(([key, v]) => [key, MONEY.has(key) ? naira(v) : v]))),
    };
  };
  const evidence = {
    collected: finish(ev.collected),
    paidToOrganizers: finish(ev.paidToOrganizers),
    autoSettled: finish(ev.autoSettled),
    fromBalance: finish(ev.fromBalance),
  };

  return {
    range: { from: from || null, to: to || null },
    headline: {
      totalCollected: naira(c.grossKobo),
      paystackFees: naira(c.paystackFeeKobo),
      tictifyFees: naira(c.tictifyKobo),
      ticketRevenue: naira(c.ticketKobo),
      advertRevenue: naira(c.advertKobo),
      paidToOrganizers: naira(paidToBankKobo),
      settledToOwner: naira(s.settledKobo),
      transferredToOwner: naira(t.paidKobo),
      linkedToOwner: naira(s.settledKobo + t.paidKobo),
    },
    // Money linked to the owner, kept as two separate kinds.
    owner: {
      name: transferOwner,
      autoSettled: {
        // Type 1: Paystack paid it straight to the settlement account — no transfer.
        account: settlementAccount,
        amount: naira(s.settledKobo),
        count: s.settledCount,
        pending: naira(s.pendingKobo),
        pendingCount: s.pendingCount,
        // Settled into the Paystack balance instead: not counted as the owner's.
        intoBalance: naira(s.balanceKobo),
        intoBalanceCount: s.balanceCount,
      },
      fromBalance: {
        // Type 2: settled into the Paystack balance, then sent out by a transfer.
        amount: naira(t.paidKobo),
        count: t.paidCount,
        fees: naira(t.feesKobo),
        pending: naira(t.pendingKobo),
        pendingCount: t.pendingCount,
        failed: naira(t.failedKobo),
        failedCount: t.failedCount,
        recipients: [...recipients.values()]
          .sort((a, b) => b.kobo - a.kobo)
          .slice(0, 20)
          .map((r) => ({ recipient: r.recipient, count: r.count, amount: naira(r.kobo) })),
      },
      total: naira(s.settledKobo + t.paidKobo),
      // Settled money still waiting in the Paystack balance (live).
      stillInBalance: availableBalance == null ? null : Number(availableBalance),
      organizerTransfersPaid: naira(t.organizerPaidKobo),
      organizerTransfersCount: t.organizerPaidCount,
    },
    collected: {
      total: naira(c.grossKobo),
      payments: c.count,
      ticketOrders: c.ticketOrders,
      parts: {
        ticketRevenue: naira(c.ticketKobo),
        tictifyFee: naira(c.tictifyKobo),
        processingFeesCharged: naira(c.processingKobo),
        installmentDepositsHeld: naira(c.heldKobo),
        affiliateMemberships: naira(c.membershipKobo),
        advertBookings: naira(c.advertKobo),
        unmatched: naira(c.unmatchedKobo),
        differenceVsRecords: naira(c.differenceKobo),
      },
      // The identity holds exactly in kobo; exposed so the UI can prove it.
      partsAddUp: c.grossKobo === c.ticketKobo + c.tictifyKobo + c.processingKobo + c.heldKobo
        + c.membershipKobo + c.advertKobo + c.unmatchedKobo + c.differenceKobo,
      completedInstallmentPlans: completedPlans,
      installmentPlansHeld: heldPlans,
      affiliateMembershipCount: c.membershipCount,
      advertBookingCount: c.advertCount,
      unmatchedCount: c.unmatchedCount,
      unmatchedPayments: unmatched,
      recoveredOrders: c.recoveredCount,
      otherCurrencyPayments: c.otherCurrency,
    },
    paystackFees: {
      total: naira(c.paystackFeeKobo),
      onTicketPayments: naira(c.ticketTxFeeKobo),
      // What guests paid as "processing fee" minus what Paystack actually took
      // on those same payments: positive = Tictify kept the difference.
      processingFeeMargin: naira(c.processingKobo - c.ticketTxFeeKobo),
    },
    withdrawals: {
      paidToBank: naira(paidToBankKobo),
      paidCount: viaPaystack.count + manual.count,
      viaPaystack: out(viaPaystack),
      manual: { ...out(manual), items: manualItems.slice(0, 200) },
      inFlight: out(inFlight),
      // Marked paid in the database but with no evidence money left — not counted.
      unconfirmed: { ...out(unconfirmed), items: unconfirmed.items.slice(0, 200) },
    },
    evidence,
    settlements: {
      owner: settlementOwner,
      account: settlementAccount,
      settled: naira(s.settledKobo),
      settledCount: s.settledCount,
      pending: naira(s.pendingKobo),
      pendingCount: s.pendingCount,
      failed: naira(s.failedKobo),
      failedCount: s.failedCount,
      fees: naira(s.feesKobo),
      toSubaccounts: naira(s.subaccountKobo),
      toSubaccountsCount: s.subaccountCount,
      intoBalance: naira(s.balanceKobo),
      intoBalanceCount: s.balanceCount,
    },
  };
}

/* ── Paystack balance ledger: Paystack's own running balance. Groups every
   movement by Paystack's own label (model_responsible) and checks the chain
   opening + every movement = closing, using only Paystack's numbers. ── */
export function summarizeLedger(entries = []) {
  const rows = entries
    .filter(isNgn)
    .slice()
    .sort((a, b) => (new Date(a.createdAt) - new Date(b.createdAt)) || (Number(a.id) - Number(b.id)));
  if (!rows.length) return { entries: 0, categories: [], rows: [], opening: null, closing: null };

  const groups = new Map();
  let inKobo = 0;
  let outKobo = 0;
  let chainBreaks = 0;
  rows.forEach((r, i) => {
    const d = r.differenceKobo || 0;
    const label = r.source || "Paystack";
    const g = groups.get(label) || { label, inKobo: 0, inCount: 0, outKobo: 0, outCount: 0 };
    if (d >= 0) { g.inKobo += d; g.inCount += 1; inKobo += d; } else { g.outKobo += -d; g.outCount += 1; outKobo += -d; }
    groups.set(label, g);
    if (i > 0 && rows[i - 1].balanceKobo + d !== r.balanceKobo) chainBreaks += 1;
  });
  const openingKobo = rows[0].balanceKobo - rows[0].differenceKobo;
  const closingKobo = rows[rows.length - 1].balanceKobo;
  return {
    entries: rows.length,
    firstAt: rows[0].createdAt,
    lastAt: rows[rows.length - 1].createdAt,
    opening: naira(openingKobo),
    closing: naira(closingKobo),
    totalIn: naira(inKobo),
    totalOut: naira(outKobo),
    netKobo: inKobo - outKobo,
    addsUp: openingKobo + inKobo - outKobo === closingKobo,
    chainBreaks,
    categories: [...groups.values()]
      .sort((a, b) => (b.inKobo + b.outKobo) - (a.inKobo + a.outKobo))
      .map((g) => ({ label: g.label, in: naira(g.inKobo), inCount: g.inCount, out: naira(g.outKobo), outCount: g.outCount })),
    rows: rows.slice().reverse().map((r) => ({
      date: r.createdAt, source: r.source, reason: r.reason, sourceId: r.sourceId ?? "", ledgerId: r.id ?? "",
      amount: naira(r.differenceKobo), balanceAfter: naira(r.balanceKobo),
    })),
  };
}

/* ── I/O: load everything for a range, with a short cache so the page can
   poll for live figures without hammering Paystack or MongoDB. ── */
const REVENUE_TTL_MS = 20 * 1000;
const revenueCache = new Map(); // key -> { at, data }
const revenueInFlight = new Map(); // key -> Promise

async function findByChunks(Model, field, values, select) {
  const out = [];
  for (let i = 0; i < values.length; i += 1000) {
    const chunk = values.slice(i, i + 1000);
    if (chunk.length) out.push(...(await Model.find({ [field]: { $in: chunk } }).select(select).lean()));
  }
  return out;
}

async function loadRevenue({ from, to }) {
  const [txResult, settlementResult, transferResult, ledgerResult, availableBalance, withdrawals] = await Promise.all([
    getAllPaystackTransactions({ from, to, status: "success" }),
    getAllPaystackSettlements({ from, to }),
    getAllPaystackTransfers({ from, to }),
    getAllPaystackLedger({ from, to }),
    getAvailableBalance(),
    // Every withdrawal: failed ones still identify their Paystack transfers.
    Withdrawal.find({})
      .select("organizer amount netAmount transferFee status bankDetails paystackReference paystackTransferCode paidAt approvedAt createdAt updatedAt")
      .populate("organizer", "name email")
      .lean(),
  ]);

  const refs = [...new Set(txResult.entries.map((tx) => String(tx.reference || "")).filter(Boolean))];
  const payments = await findByChunks(Payment, "reference", refs,
    "reference organizerAmount platformFee processingFee amount paymentType installmentPlan status");
  const paymentsByRef = new Map(payments.map((p) => [String(p.reference), p]));
  const matched = new Set(payments.map((p) => String(p.reference)));
  const signups = await findByChunks(AffiliateSignup, "reference", refs.filter((r) => !matched.has(r)), "reference amount status");
  const signupsByRef = new Map(signups.map((s) => [String(s.reference), s]));
  const advertRefs = refs.filter((r) => r.startsWith("TFAD-"));
  const adverts = advertRefs.length ? await findByChunks(BillboardBooking, "reference", advertRefs, "reference amount status contact.company plan.name") : [];
  const advertsByRef = new Map(adverts.map((b) => [String(b.reference), b]));
  const planIds = [...new Set(payments.map((p) => p.installmentPlan && String(p.installmentPlan)).filter(Boolean))];
  const plans = await findByChunks(InstallmentPlan, "_id", planIds, "status ticketSubtotal platformFee principalDue");
  const plansById = new Map(plans.map((p) => [String(p._id), p]));

  const organizerIds = [...new Set(withdrawals.map((w) => String(w.organizer?._id || w.organizer || "")).filter(Boolean))];
  const withdrawalVerdicts = await getWithdrawalVerdicts(organizerIds);

  const settlementDestinations = classifySettlements(settlementResult.entries, ledgerResult.entries);
  const { evidence, ...breakdown } = buildRevenueBreakdown({
    transactions: txResult.entries, paymentsByRef, plansById, signupsByRef, advertsByRef, withdrawals, withdrawalVerdicts, settlementDestinations,
    settlements: settlementResult.entries, transfers: transferResult.entries, availableBalance, from, to,
  });

  const warnings = [];
  if (!txResult.complete) warnings.push(`Paystack payments: ${txResult.error || "not every page loaded"} — collected figures may be incomplete.`);
  if (!settlementResult.complete) warnings.push(`Paystack settlements: ${settlementResult.error || "not every page loaded"} — settlement figures may be incomplete.`);
  if (!transferResult.complete) warnings.push(`Paystack transfers: ${transferResult.error || "not every page loaded"} — transfer figures may be incomplete.`);
  if (!ledgerResult.complete) warnings.push(`Paystack balance ledger: ${ledgerResult.error || "not every page loaded"} — the reconciliation may be incomplete.`);

  const { rows: ledgerRows, netKobo, ...ledger } = summarizeLedger(ledgerResult.entries);
  // Net movement over the period: the amounts of the ledger rows add up to this.
  evidence.ledger = { count: ledgerRows.length, totals: { amount: (netKobo || 0) / 100 }, rows: ledgerRows };

  // Where every naira that left went, and money that left without being
  // counted as the owner's (wrong-account payouts, ledger-only debits).
  const moneyOut = buildMoneyOutAudit({
    transfers: transferResult.entries, settlements: settlementResult.entries, ledger: ledgerResult.entries, withdrawals,
    ownerName: UNLINKED_OWNER, settlementAccount: SETTLEMENT_ACCOUNT, settlementDestinations,
  });

  // When Paystack settled straight to the settlement account, when that
  // stopped and money stayed in the balance, and what left in each period.
  const settlementTimeline = buildSettlementTimeline({
    transactions: txResult.entries, settlements: settlementResult.entries, transfers: transferResult.entries,
    ledger: ledgerResult.entries, withdrawals, destinations: settlementDestinations,
    from: effectiveHistoryFrom(from), settlementAccount: SETTLEMENT_ACCOUNT, ownerName: UNLINKED_OWNER,
  });

  const data = {
    ...breakdown,
    moneyOut,
    settlementTimeline,
    ledger: { ...ledger, liveBalance: availableBalance == null ? null : Number(availableBalance) },
    historyFrom: effectiveHistoryFrom(from),
    defaultHistoryFrom: PAYSTACK_HISTORY_FROM,
    generatedAt: new Date().toISOString(),
    complete: txResult.complete && settlementResult.complete && transferResult.complete && ledgerResult.complete,
    warnings,
  };
  return { data, evidence };
}

export async function getRevenueBreakdown({ from, to, fresh = false } = {}) {
  const key = `${from || ""}|${to || ""}`;
  const entry = await loadCached({ from, to, fresh });
  return { ...entry.data, cached: entry.cached };
}

/* The records behind one figure, from the same load as the figures shown. */
export const EVIDENCE_KINDS = ["collected", "paidToOrganizers", "autoSettled", "fromBalance", "ledger"];
export async function getRevenueEvidence({ from, to, kind }) {
  const entry = await loadCached({ from, to, fresh: false });
  return { kind, generatedAt: entry.data.generatedAt, ...(entry.evidence[kind] || { count: 0, totals: {}, rows: [] }) };
}

async function loadCached({ from, to, fresh }) {
  const key = `${from || ""}|${to || ""}`;
  const hit = revenueCache.get(key);
  if (!fresh && hit && Date.now() - hit.at < REVENUE_TTL_MS) return { ...hit, cached: true };
  if (revenueInFlight.has(key)) return revenueInFlight.get(key);

  const job = loadRevenue({ from, to })
    .then(({ data, evidence }) => {
      const entry = { at: Date.now(), data, evidence };
      // Only cache a complete picture; a partial one is retried next poll.
      if (data.complete) revenueCache.set(key, entry);
      if (revenueCache.size > 50) revenueCache.delete(revenueCache.keys().next().value);
      return { ...entry, cached: false };
    })
    .finally(() => revenueInFlight.delete(key));
  revenueInFlight.set(key, job);
  return job;
}

/* Call after a payment/payout webhook so the next poll is fresh. */
export function invalidateRevenueCache() {
  revenueCache.clear();
}
