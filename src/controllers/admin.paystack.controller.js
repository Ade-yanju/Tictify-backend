import Withdrawal from "../models/Withdrawal.js";
import {
  getPaystackAccountActivity,
  getAvailableBalance,
  getPaystackTransfer,
  getPaystackTransactions,
  getPaystackTransfers,
  getAllPaystackTransfers,
  getPaystackTransactionTotals,
  PAYSTACK_HISTORY_FROM,
} from "../services/paystack.service.js";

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

/* Accept YYYY-MM-DD only; Paystack takes ISO date strings. */
function isoDate(value, endOfDay = false) {
  if (!value || !/^\d{4}-\d{2}-\d{2}$/.test(String(value))) return undefined;
  return endOfDay ? `${value}T23:59:59.999Z` : `${value}T00:00:00.000Z`;
}

function withdrawalReferenceSet(withdrawal) {
  return [
    withdrawal.paystackReference,
    withdrawal.paystackTransferCode,
    `wd_${withdrawal._id}`,
    String(withdrawal._id),
  ]
    .filter(Boolean)
    .map(String);
}

function withdrawalSummary(withdrawal) {
  if (!withdrawal) return null;
  return {
    id: withdrawal._id,
    status: withdrawal.status === "APPROVED" ? "PROCESSING" : withdrawal.status === "PAID" ? "SUCCESS" : withdrawal.status,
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

async function loadLinkedWithdrawals() {
  const withdrawals = await Withdrawal.find({
    $or: [
      { paystackReference: { $exists: true, $ne: "" } },
      { paystackTransferCode: { $exists: true, $ne: "" } },
    ],
  })
    .select("organizer amount netAmount transferFee status createdAt bankDetails paystackReference paystackTransferCode")
    .populate("organizer", "name email")
    .lean();

  const byReference = new Map();
  for (const withdrawal of withdrawals) {
    for (const reference of withdrawalReferenceSet(withdrawal)) byReference.set(reference, withdrawal);
  }
  return byReference;
}

function matchWithdrawal(references, byReference) {
  for (const reference of references.filter(Boolean).map(String)) {
    const match = byReference.get(reference);
    if (match) return match;
  }
  return null;
}

const NELSON_ATTRIBUTION = () => ({
  origin: "NELSON",
  originLabel: UNLINKED_TRANSFER_OWNER,
  tag: UNLINKED_TAG,
  initiatedFrom: `${UNLINKED_TRANSFER_OWNER} · ${UNLINKED_TAG.toLowerCase()}`,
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

function attributeLedger(entry, transfer, byReference) {
  const isTransfer = String(entry.source).toLowerCase() === "transfer";
  if (isTransfer) {
    return attributeTransfer(
      [entry.sourceId, transfer?.id, transfer?.reference, transfer?.transfer_code],
      byReference,
    );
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

function providerFailure(res, result) {
  return res.status(result.configured ? 502 : 503).json({
    message: result.error,
    configured: result.configured,
  });
}

/* GET /api/admin/paystack-activity?view=ledger|transactions|transfers */
export const adminPaystackActivity = async (req, res) => {
  const view = ["ledger", "transactions", "transfers"].includes(req.query.view) ? req.query.view : "ledger";
  const query = readQuery(req);

  try {
    if (view === "transactions") {
      const [result, availableBalance] = await Promise.all([getPaystackTransactions(query), getAvailableBalance()]);
      if (result.error && !result.entries.length) return providerFailure(res, result);
      return res.json({ view, configured: result.configured, availableBalance, entries: result.entries, meta: result.meta, fetchedAt: result.fetchedAt, historyFrom: query.from || PAYSTACK_HISTORY_FROM, warning: result.error || null });
    }

    if (view === "transfers") {
      const [result, availableBalance, byReference] = await Promise.all([
        getPaystackTransfers(query),
        getAvailableBalance(),
        loadLinkedWithdrawals(),
      ]);
      if (result.error && !result.entries.length) return providerFailure(res, result);
      const entries = result.entries.map((transfer) => ({
        ...transfer,
        ...attributeTransfer([transfer.id, transfer.reference, transfer.transferCode], byReference),
      }));
      return res.json({ view, configured: result.configured, availableBalance, entries, meta: result.meta, fetchedAt: result.fetchedAt, historyFrom: query.from || PAYSTACK_HISTORY_FROM, warning: result.error || null, unlinkedOwner: UNLINKED_TRANSFER_OWNER });
    }

    const [activity, availableBalance, byReference] = await Promise.all([
      getPaystackAccountActivity(query),
      getAvailableBalance(),
      loadLinkedWithdrawals(),
    ]);
    if (activity.error && !activity.entries.length) return providerFailure(res, activity);

    const transferEntries = activity.entries.filter(
      (entry) => String(entry.source).toLowerCase() === "transfer" && entry.sourceId,
    );
    const transferDetails = await Promise.all(
      transferEntries.map(async (entry) => [String(entry.sourceId), await getPaystackTransfer(entry.sourceId)]),
    );
    const transfersByLedgerId = new Map(transferDetails);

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

    return res.json({
      view,
      configured: activity.configured,
      availableBalance,
      entries,
      meta: activity.meta,
      fetchedAt: activity.fetchedAt,
      historyFrom: query.from || PAYSTACK_HISTORY_FROM,
      warning: activity.error || null,
      unlinkedOwner: UNLINKED_TRANSFER_OWNER,
    });
  } catch (error) {
    console.error("ADMIN PAYSTACK ACTIVITY ERROR:", error);
    return res.status(500).json({ message: "Unable to load Paystack account activity" });
  }
};

/* GET /api/admin/paystack-activity/summary — all-time accountability.
   Walks every Paystack transfer, splits payouts into organizer withdrawals
   vs. transfers attributed to the unlinked owner (Nelson). Cached briefly
   because it can take many provider calls. */
let summaryCache = { at: 0, data: null };
const SUMMARY_TTL_MS = 5 * 60 * 1000;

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

    const bucket = () => ({ count: 0, amount: 0, fees: 0, successCount: 0, successAmount: 0 });
    const organizer = bucket();
    const nelson = bucket();
    const nelsonByStatus = {};

    for (const transfer of allTransfers.entries) {
      const linked = matchWithdrawal([transfer.id, transfer.reference, transfer.transferCode], byReference);
      const target = linked ? organizer : nelson;
      target.count += 1;
      target.amount += transfer.amount;
      target.fees += transfer.fee;
      if (transfer.status === "success") {
        target.successCount += 1;
        target.successAmount += transfer.amount;
      }
      if (!linked) nelsonByStatus[transfer.status || "unknown"] = (nelsonByStatus[transfer.status || "unknown"] || 0) + transfer.amount;
    }

    const data = {
      generatedAt: new Date().toISOString(),
      historyFrom: PAYSTACK_HISTORY_FROM,
      availableBalance,
      collections: totals,
      transfers: {
        total: allTransfers.entries.length,
        complete: allTransfers.complete,
        warning: allTransfers.error,
        organizerWithdrawals: organizer,
        unlinked: { owner: UNLINKED_TRANSFER_OWNER, tag: UNLINKED_TAG, ...nelson, byStatus: nelsonByStatus },
      },
    };
    summaryCache = { at: Date.now(), data };
    return res.json({ ...data, cached: false });
  } catch (error) {
    console.error("ADMIN PAYSTACK SUMMARY ERROR:", error);
    return res.status(500).json({ message: "Unable to build Paystack summary" });
  }
};
