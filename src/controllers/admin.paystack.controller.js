import Withdrawal from "../models/Withdrawal.js";
import {
  getPaystackAccountActivity,
  getAvailableBalance,
  getPaystackTransfersByIds,
  getPaystackTransactions,
  getPaystackTransfers,
  getPaystackSettlements,
  getAllPaystackTransfers,
  getPaystackTransactionTotals,
  koboToNaira,
  toKobo,
  effectiveHistoryFrom,
  PAYSTACK_HISTORY_FROM,
  PAYSTACK_MAX_LOOKBACK_DAYS,
} from "../services/paystack.service.js";
import { EVIDENCE_KINDS, getRevenueBreakdown, getRevenueEvidence, SETTLEMENT_ACCOUNT, SETTLEMENT_OWNER } from "../services/paystackRevenue.service.js";
import { getPaystackSettlementTransactions } from "../services/paystack.service.js";
import { payoutChannel, withdrawalDisplayStatus } from "../utils/withdrawalStatus.js";
import { buildWithdrawalReferenceMap, matchWithdrawal } from "../utils/paystackMatch.js";

export { matchWithdrawal };

/* Paystack's list API only reaches back 1095 days. When the account (or the
   admin's chosen start) is older than that, say so instead of implying the
   list is complete. */
function historyWindow(from) {
  const requested = from || PAYSTACK_HISTORY_FROM;
  const historyFrom = effectiveHistoryFrom(from);
  return {
    historyFrom,
    historyLimited: historyFrom !== requested,
    historyLimitDays: PAYSTACK_MAX_LOOKBACK_DAYS,
  };
}

/* Any Paystack payout that cannot be matched to a Tictify organizer
   withdrawal is attributed to this person, so every naira that leaves
   the Paystack balance has a named owner. Override with env if needed. */
export const UNLINKED_TRANSFER_OWNER = process.env.PAYSTACK_UNLINKED_OWNER || "Nelson";
const UNLINKED_TAG = "Transfer not linked to Tictify account";

function positiveInt(value, fallback, maximum) {
  const parsed = Number.parseInt(value, 10);
  return Number.isFinite(parsed) && parsed > 0
    ? Math.min(parsed, maximum)
    : fallback;
}

/* Accept YYYY-MM-DD only. The admin picks Lagos calendar days (UTC+1, no
   daylight saving), so a day runs 00:00–23:59:59.999 Lagos time. */
export function isoDate(value, endOfDay = false) {
  if (!value || !/^\d{4}-\d{2}-\d{2}$/.test(String(value))) return undefined;
  const stamp = new Date(`${value}T${endOfDay ? "23:59:59.999" : "00:00:00.000"}+01:00`);
  return Number.isNaN(stamp.getTime()) ? undefined : stamp.toISOString();
}

function withdrawalSummary(withdrawal) {
  if (!withdrawal) return null;
  return {
    id: withdrawal._id,
    status: withdrawalDisplayStatus(withdrawal),
    payoutChannel: payoutChannel(withdrawal),
    requestedAmount: Number(withdrawal.amount || 0),
    amountToBank: Number(withdrawal.netAmount ?? withdrawal.amount ?? 0),
    transferFee: Number(withdrawal.transferFee || 0),
    createdAt: withdrawal.createdAt,
    paystackReference: withdrawal.paystackReference || "",
    paystackTransferCode: withdrawal.paystackTransferCode || "",
    bankName: withdrawal.bankDetails?.bankName || "",
    accountLast4: String(withdrawal.bankDetails?.accountNumber || "").slice(-4),
    organizer: withdrawal.organizer
      ? {
          id: withdrawal.organizer._id,
          name: withdrawal.organizer.name || "Organizer",
          email: withdrawal.organizer.email || "",
        }
      : null,
  };
}

/* Every withdrawal is indexed, not only those with a stored reference: a
   payout is always sent as wd_<withdrawalId>, so even an attempt whose
   reference was never saved back still matches its withdrawal. */
async function loadLinkedWithdrawals() {
  const withdrawals = await Withdrawal.find({})
    .select("organizer amount netAmount transferFee status createdAt bankDetails paystackReference paystackTransferCode")
    .populate("organizer", "name email")
    .lean();

  return buildWithdrawalReferenceMap(withdrawals);
}

const NELSON_ATTRIBUTION = () => ({
  origin: "NELSON",
  originLabel: UNLINKED_TRANSFER_OWNER,
  tag: UNLINKED_TAG,
  initiatedFrom: `${UNLINKED_TRANSFER_OWNER} · ${UNLINKED_TAG.toLowerCase()}`,
  withdrawal: null,
});

/* Paystack did not return the transfer's details (timeout / rate limit),
   so its reference is unknown. Saying "not linked" here would be a guess. */
const UNVERIFIED_ATTRIBUTION = () => ({
  origin: "UNVERIFIED",
  originLabel: "Couldn't verify",
  tag: "Paystack didn't return this transfer's details — refresh to retry",
  initiatedFrom: "Unknown",
  withdrawal: null,
});

function attributeTransfer(references, byReference) {
  const matched = matchWithdrawal(references, byReference);
  if (matched) {
    return {
      origin: "ORGANIZER_WITHDRAWAL",
      originLabel: "Organizer withdrawal",
      tag: "Linked to Tictify withdrawal",
      initiatedFrom: "Organizer account",
      withdrawal: withdrawalSummary(matched),
    };
  }
  return NELSON_ATTRIBUTION();
}

const SETTLEMENT_ATTRIBUTION = () => ({
  origin: "SETTLEMENT",
  originLabel: `Settlement → ${SETTLEMENT_OWNER}`,
  tag: `Paid out to the ${SETTLEMENT_ACCOUNT} settlement account linked to ${SETTLEMENT_OWNER}`,
  initiatedFrom: "Paystack settlement",
  withdrawal: null,
});

function attributeLedger(entry, transfer, byReference) {
  if (/settle/i.test(String(entry.source)) || /settle/i.test(String(entry.reason))) return SETTLEMENT_ATTRIBUTION();
  const isTransfer = String(entry.source).toLowerCase() === "transfer";
  if (isTransfer) {
    const references = [entry.sourceId, transfer?.id, transfer?.reference, transfer?.transfer_code];
    if (!transfer && !matchWithdrawal(references, byReference)) return UNVERIFIED_ATTRIBUTION();
    return attributeTransfer(references, byReference);
  }
  return {
    origin: "PAYSTACK_ACTIVITY",
    originLabel: "Paystack account activity",
    tag: "",
    initiatedFrom: "Not a withdrawal",
    withdrawal: null,
  };
}

function readQuery(req) {
  return {
    page: positiveInt(req.query.page, 1, 100_000),
    perPage: positiveInt(req.query.perPage, 25, 100),
    from: isoDate(req.query.from),
    to: isoDate(req.query.to, true),
    status: ["success", "failed", "abandoned", "reversed", "pending"].includes(req.query.status)
      ? req.query.status
      : undefined,
  };
}

/* The live balance is fetched separately from the list, so a list failure
   must not hide it. */
function providerFailure(res, result, availableBalance = null) {
  return res.status(result.configured ? 502 : 503).json({
    message: result.error,
    configured: result.configured,
    availableBalance,
  });
}

/* GET /api/admin/paystack-activity?view=ledger|transactions|transfers */
export const adminPaystackActivity = async (req, res) => {
  const view = ["ledger", "transactions", "transfers", "settlements"].includes(req.query.view) ? req.query.view : "ledger";
  const query = readQuery(req);

  try {
    if (view === "transactions") {
      const [result, availableBalance] = await Promise.all([getPaystackTransactions(query), getAvailableBalance()]);
      if (result.error && !result.entries.length) return providerFailure(res, result, availableBalance);
      return res.json({ view, configured: result.configured, availableBalance, entries: result.entries, meta: result.meta, fetchedAt: result.fetchedAt, ...historyWindow(query.from), warning: result.error || null });
    }

    if (view === "settlements") {
      const [result, availableBalance] = await Promise.all([getPaystackSettlements(query), getAvailableBalance()]);
      if (result.error && !result.entries.length) return providerFailure(res, result, availableBalance);
      const entries = result.entries.map((settlement) => ({
        ...settlement,
        ...(settlement.subaccountCode
          ? { origin: "SUBACCOUNT", originLabel: settlement.subaccountName || settlement.subaccountCode, tag: "Settled to a subaccount", initiatedFrom: "Paystack settlement", withdrawal: null }
          : SETTLEMENT_ATTRIBUTION()),
      }));
      return res.json({ view, configured: result.configured, availableBalance, entries, meta: result.meta, fetchedAt: result.fetchedAt, ...historyWindow(query.from), warning: result.error || null, unlinkedOwner: UNLINKED_TRANSFER_OWNER, settlementOwner: SETTLEMENT_OWNER, settlementAccount: SETTLEMENT_ACCOUNT });
    }

    if (view === "transfers") {
      const [result, availableBalance, byReference] = await Promise.all([
        getPaystackTransfers(query),
        getAvailableBalance(),
        loadLinkedWithdrawals(),
      ]);
      if (result.error && !result.entries.length) return providerFailure(res, result, availableBalance);
      const entries = result.entries.map((transfer) => ({
        ...transfer,
        ...attributeTransfer([transfer.id, transfer.reference, transfer.transferCode], byReference),
      }));
      return res.json({ view, configured: result.configured, availableBalance, entries, meta: result.meta, fetchedAt: result.fetchedAt, ...historyWindow(query.from), warning: result.error || null, unlinkedOwner: UNLINKED_TRANSFER_OWNER });
    }

    const [activity, availableBalance, byReference] = await Promise.all([
      getPaystackAccountActivity(query),
      getAvailableBalance(),
      loadLinkedWithdrawals(),
    ]);
    if (activity.error && !activity.entries.length) return providerFailure(res, activity, availableBalance);

    const transferIds = activity.entries
      .filter((entry) => String(entry.source).toLowerCase() === "transfer" && entry.sourceId)
      .map((entry) => entry.sourceId);
    const transfersByLedgerId = await getPaystackTransfersByIds(transferIds);

    const entries = activity.entries.map((entry) => {
      const transfer = transfersByLedgerId.get(String(entry.sourceId)) || null;
      return {
        ...entry,
        providerReference: transfer?.reference || "",
        providerTransferCode: transfer?.transfer_code || "",
        providerStatus: transfer?.status || "",
        recipientName: transfer?.recipient?.details?.account_name || transfer?.recipient?.name || "",
        ...attributeLedger(entry, transfer, byReference),
      };
    });
    const unverified = entries.filter((entry) => entry.origin === "UNVERIFIED").length;

    return res.json({
      view,
      configured: activity.configured,
      availableBalance,
      entries,
      meta: activity.meta,
      fetchedAt: activity.fetchedAt,
      ...historyWindow(query.from),
      warning: activity.error
        || (unverified ? `${unverified} transfer${unverified > 1 ? "s" : ""} on this page couldn't be verified with Paystack. Refresh to retry.` : null),
      unlinkedOwner: UNLINKED_TRANSFER_OWNER,
    });
  } catch (error) {
    console.error("ADMIN PAYSTACK ACTIVITY ERROR:", error);
    return res.status(500).json({ message: "Unable to load Paystack account activity" });
  }
};

/* All-time payout totals, NGN only, summed as integer kobo.
   "Paid" counts only transfers Paystack marked success; failed/reversed
   transfers moved no money and are reported apart, as are pending ones. */
export function summarizeTransfers(transfers, byReference) {
  const bucket = () => ({
    count: 0, amountKobo: 0,
    successCount: 0, successKobo: 0, feesKobo: 0,
    pendingCount: 0, pendingKobo: 0,
    failedCount: 0, failedKobo: 0,
  });
  const organizer = bucket();
  const unlinked = bucket();
  const byStatusKobo = {};
  let otherCurrency = 0;

  for (const transfer of transfers) {
    if (transfer.currency && transfer.currency !== "NGN") { otherCurrency += 1; continue; }
    const linked = matchWithdrawal([transfer.id, transfer.reference, transfer.transferCode], byReference);
    const target = linked ? organizer : unlinked;
    const amountKobo = toKobo(transfer.amountKobo ?? Math.round(Number(transfer.amount || 0) * 100));
    const feeKobo = toKobo(transfer.feeKobo ?? Math.round(Number(transfer.fee || 0) * 100));
    const status = String(transfer.status || "unknown").toLowerCase();

    target.count += 1;
    target.amountKobo += amountKobo;
    if (status === "success") {
      target.successCount += 1;
      target.successKobo += amountKobo;
      target.feesKobo += feeKobo;
    } else if (status === "failed" || status === "reversed" || status === "rejected" || status === "abandoned") {
      target.failedCount += 1;
      target.failedKobo += amountKobo;
    } else {
      target.pendingCount += 1;
      target.pendingKobo += amountKobo;
    }
    if (!linked) byStatusKobo[status] = (byStatusKobo[status] || 0) + amountKobo;
  }

  const toNaira = (b) => ({
    count: b.count,
    amount: koboToNaira(b.amountKobo),            // every attempt, any status
    successCount: b.successCount,
    successAmount: koboToNaira(b.successKobo),    // money that actually left
    fees: koboToNaira(b.feesKobo),                // fees on successful transfers
    pendingCount: b.pendingCount,
    pendingAmount: koboToNaira(b.pendingKobo),
    failedCount: b.failedCount,
    failedAmount: koboToNaira(b.failedKobo),
  });
  return {
    organizerWithdrawals: toNaira(organizer),
    unlinked: {
      ...toNaira(unlinked),
      byStatus: Object.fromEntries(Object.entries(byStatusKobo).map(([k, v]) => [k, koboToNaira(v)])),
    },
    totalPaidOut: koboToNaira(organizer.successKobo + unlinked.successKobo),
    otherCurrency,
  };
}

/* GET /api/admin/paystack-activity/summary — all-time accountability.
   Walks every Paystack transfer, splits payouts into organizer withdrawals
   vs. transfers attributed to the unlinked owner (Nelson). Cached briefly
   because it can take many provider calls. */
let summaryCache = { at: 0, data: null };
const SUMMARY_TTL_MS = 30 * 1000; // live figures: the page polls

export const adminPaystackSummary = async (req, res) => {
  try {
    const fresh = req.query.refresh === "1";
    if (!fresh && summaryCache.data && Date.now() - summaryCache.at < SUMMARY_TTL_MS) {
      return res.json({ ...summaryCache.data, cached: true });
    }

    const [allTransfers, totals, availableBalance, byReference] = await Promise.all([
      getAllPaystackTransfers(),
      getPaystackTransactionTotals(),
      getAvailableBalance(),
      loadLinkedWithdrawals(),
    ]);

    const split = summarizeTransfers(allTransfers.entries, byReference);

    const data = {
      generatedAt: new Date().toISOString(),
      ...historyWindow(),
      availableBalance,
      collections: totals,
      transfers: {
        total: allTransfers.entries.length,
        complete: allTransfers.complete,
        warning: allTransfers.error
          || (allTransfers.complete ? null : "Not every transfer page loaded, so these totals may be incomplete."),
        totalPaidOut: split.totalPaidOut,
        otherCurrency: split.otherCurrency,
        organizerWithdrawals: split.organizerWithdrawals,
        unlinked: { owner: UNLINKED_TRANSFER_OWNER, tag: UNLINKED_TAG, ...split.unlinked },
      },
    };
    // Never cache a partial walk: the next visit should try again.
    if (allTransfers.complete) summaryCache = { at: Date.now(), data };
    return res.json({ ...data, cached: false });
  } catch (error) {
    console.error("ADMIN PAYSTACK SUMMARY ERROR:", error);
    return res.status(500).json({ message: "Unable to build Paystack summary" });
  }
};

/* GET /api/admin/paystack-activity/revenue?from=&to=&refresh=1
   Exact, reconciled money figures for the range (default 1 Jan 2026 → now):
   collected, Paystack fee, Tictify fee, ticket revenue, paid to organizers
   (Paystack + manual) and settlements to the owner's settlement account. */
export const adminPaystackRevenue = async (req, res) => {
  try {
    const { from, to } = readQuery(req);
    const data = await getRevenueBreakdown({ from, to, fresh: req.query.refresh === "1" });
    return res.json(data);
  } catch (error) {
    console.error("ADMIN PAYSTACK REVENUE ERROR:", error);
    return res.status(500).json({ message: "Unable to build the revenue breakdown" });
  }
};

/* GET /api/admin/paystack-activity/revenue/evidence?kind=&from=&to=
   The exact records a figure was added up from (same load as the figure). */
export const adminPaystackRevenueEvidence = async (req, res) => {
  try {
    const kind = String(req.query.kind || "");
    if (!EVIDENCE_KINDS.includes(kind)) return res.status(400).json({ message: "Unknown evidence kind" });
    const { from, to } = readQuery(req);
    return res.json(await getRevenueEvidence({ from, to, kind }));
  } catch (error) {
    console.error("ADMIN PAYSTACK EVIDENCE ERROR:", error);
    return res.status(500).json({ message: "Unable to load the records" });
  }
};

/* GET /api/admin/paystack-activity/settlements/:id/transactions
   The customer payments Paystack paid out in one settlement. */
export const adminPaystackSettlementTransactions = async (req, res) => {
  try {
    const result = await getPaystackSettlementTransactions(req.params.id);
    if (result.error && !result.entries.length) return res.status(502).json({ message: result.error });
    const ngn = result.entries.filter((t) => !t.currency || t.currency === "NGN");
    const sum = (pick) => ngn.reduce((kobo, t) => kobo + (pick(t) || 0), 0) / 100;
    return res.json({
      settlementId: req.params.id,
      complete: result.complete,
      warning: result.error || null,
      count: ngn.length,
      totals: { amount: sum((t) => t.amountKobo), paystackFee: sum((t) => t.feesKobo) },
      rows: ngn.map((t) => ({ date: t.paidAt || t.createdAt, reference: t.reference, transactionId: t.id, customer: t.customerEmail, status: t.status, amount: t.amount, paystackFee: t.fees })),
    });
  } catch (error) {
    console.error("ADMIN PAYSTACK SETTLEMENT TX ERROR:", error);
    return res.status(500).json({ message: "Unable to load this settlement" });
  }
};
