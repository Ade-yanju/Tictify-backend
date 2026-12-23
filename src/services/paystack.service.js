/* =====================================================
   PAYSTACK PAYOUTS
   One place for transfer logic used by the automatic
   payout flow after organizer confirmation.

   NOTE: Paystack transfers are ASYNC. The API accepting a
   transfer does NOT mean the money moved — the final word
   arrives via the transfer.success / transfer.failed /
   transfer.reversed webhook events (handled in
   webhook.controller.js).
===================================================== */

const PAYSTACK_SECRET_KEY = process.env.PAYSTACK_SECRET_KEY;
const PAYSTACK_API = "https://api.paystack.co";

export const paystackConfigured = Boolean(
  PAYSTACK_SECRET_KEY && PAYSTACK_SECRET_KEY.startsWith("sk_"),
);

function paystackHeaders() {
  return { Authorization: `Bearer ${PAYSTACK_SECRET_KEY}` };
}

/* Keep dashboard calls bounded. A temporary Paystack outage should not make
   the whole admin dashboard hang indefinitely. */
async function paystackGet(path, query = {}) {
  const url = new URL(`${PAYSTACK_API}${path}`);
  Object.entries(query).forEach(([key, value]) => {
    if (value != null) url.searchParams.set(key, String(value));
  });

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 8_000);

  try {
    const response = await fetch(url, {
      headers: paystackHeaders(),
      signal: controller.signal,
    });
    const body = await response.json().catch(() => ({}));
    if (!response.ok || !body.status) {
      throw new Error(body.message || `Paystack request failed (${response.status})`);
    }
    return body;
  } finally {
    clearTimeout(timeout);
  }
}

/* Paystack money is integer kobo. Keep the kobo integer for every sum and
   only divide by 100 for display, so totals never pick up float drift. */
export function toKobo(value) {
  const n = Number(value);
  return Number.isFinite(n) ? Math.round(n) : 0;
}
export const koboToNaira = (kobo) => toKobo(kobo) / 100;

function paystackError(message, category = "TRANSIENT") {
  const error = new Error(message || "Paystack request failed");
  error.category = category;
  return error;
}

function normalizeLedgerEntry(entry = {}) {
  return {
    id: entry.id,
    differenceKobo: toKobo(entry.difference),
    balanceKobo: toKobo(entry.balance),
    difference: koboToNaira(entry.difference),
    balance: koboToNaira(entry.balance),
    currency: entry.currency || "NGN",
    reason: entry.reason || "",
    source: entry.model_responsible || "Paystack",
    sourceId: entry.model_row || null,
    createdAt: entry.createdAt || entry.created_at || null,
  };
}

function normalizeLedgerEntries(entries = []) {
  return entries
    .filter((entry) => !entry.currency || entry.currency === "NGN")
    .map(normalizeLedgerEntry);
}

function classifyTransferError(message = "") {
  const text = String(message).toLowerCase();
  if (/duplicate|already exists|unique reference|reference already/.test(text)) {
    return "RECONCILIATION_REQUIRED";
  }
  if (/insufficient|balance|funds|settlement/.test(text)) {
    return "PAYSTACK_BALANCE_LOW";
  }
  if (/otp|one[- ]time password|transfer confirmation/.test(text)) {
    return "TRANSFER_OTP_REQUIRED";
  }
  if (/recipient|account|bank|nuban/.test(text)) {
    return "INVALID_RECIPIENT";
  }
  return "TRANSIENT";
}

/* Withdrawal fee — flat ₦100 charged to the withdrawer:
   ₦50 stamp duty + ₦50 platform/maintenance fee.
   (Covers Paystack's ₦10-₦50 transfer cost; the rest is margin.)
   Example: withdraw ₦25,000 → bank receives ₦24,900, wallet → ₦0. */
export const STAMP_DUTY = 50;
export const PLATFORM_WITHDRAWAL_FEE = 50;
export function transferFee() {
  return STAMP_DUTY + PLATFORM_WITHDRAWAL_FEE; // ₦100 flat
}

/* What Paystack charges us to send a Nigerian transfer (published NGN bands),
   including the ₦50 statutory stamp duty for transfers of ₦10,000 or more.
   This is used before payout so the balance check matches the provider debit. */
export function paystackTransferCharge(amount) {
  const transferFee = amount <= 5000 ? 10 : amount <= 50000 ? 25 : 50;
  const stampDuty = amount >= 10000 ? 50 : 0;
  return transferFee + stampDuty;
}

/* Available (settled) NGN balance in naira, or null if the check failed.
   Transfers can only spend this — money still settling doesn't count. */
export async function getAvailableBalance() {
  if (!paystackConfigured) return null;
  try {
    const body = await paystackGet("/balance");
    const ngn = (body.data || []).find((b) => b.currency === "NGN");
    return ngn ? koboToNaira(ngn.balance) : null;
  } catch {
    return null;
  }
}

/* Bank codes and account-name resolution are also provider-owned data. Keep
   both behind the backend so the browser never becomes the authority for a
   bank code or for whether an account can receive money. */
export async function getPaystackBanks() {
  if (!paystackConfigured) return [];
  const body = await paystackGet("/bank", {
    country: "nigeria",
    currency: "NGN",
    perPage: 100,
  });
  return (body.data || [])
    .filter((bank) => bank?.active !== false && bank?.code && bank?.name)
    .map((bank) => ({
      code: String(bank.code),
      name: String(bank.name),
    }))
    .sort((a, b) => a.name.localeCompare(b.name));
}

export async function resolvePaystackAccount({ accountNumber, bankCode }) {
  if (!paystackConfigured) return null;
  const body = await paystackGet("/bank/resolve", {
    account_number: accountNumber,
    bank_code: bankCode,
  });
  return body.data || null;
}

function normalizeTransfer(transfer = {}) {
  const details = transfer.recipient?.details || {};
  return {
    id: transfer.id,
    amountKobo: toKobo(transfer.amount),
    feeKobo: toKobo(transfer.fee_charged ?? transfer.fees),
    amount: koboToNaira(transfer.amount),
    fee: koboToNaira(transfer.fee_charged ?? transfer.fees),
    currency: transfer.currency || "NGN",
    status: transfer.status || "",
    reason: transfer.reason || "",
    reference: transfer.reference || "",
    transferCode: transfer.transfer_code || "",
    recipientName: details.account_name || transfer.recipient?.name || "",
    bankName: details.bank_name || "",
    accountLast4: String(details.account_number || "").slice(-4),
    createdAt: transfer.createdAt || transfer.created_at || null,
    transferredAt: transfer.transferred_at || null,
  };
}

function normalizeTransaction(tx = {}) {
  return {
    id: tx.id,
    amountKobo: toKobo(tx.amount),
    feesKobo: toKobo(tx.fees),
    amount: koboToNaira(tx.amount),
    fees: koboToNaira(tx.fees),
    currency: tx.currency || "NGN",
    status: tx.status || "",
    reference: tx.reference || "",
    channel: tx.channel || tx.authorization?.channel || "",
    cardType: tx.authorization?.card_type || "",
    bank: tx.authorization?.bank || "",
    countryCode: tx.authorization?.country_code || "",
    customerEmail: tx.customer?.email || "",
    customerName: [tx.customer?.first_name, tx.customer?.last_name].filter(Boolean).join(" "),
    gatewayResponse: tx.gateway_response || "",
    paidAt: tx.paid_at || tx.paidAt || null,
    createdAt: tx.createdAt || tx.created_at || null,
    metadata: tx.metadata && typeof tx.metadata === "object" ? tx.metadata : null,
  };
}

/* Where the company's Paystack history starts: 1 January 2026, 00:00
   Lagos time (UTC+1). Every history call runs from here up to "now" unless
   the admin picks a range. Override with PAYSTACK_HISTORY_FROM (any date
   Date() parses, e.g. 2026-01-01T00:00:00+01:00). */
export const DEFAULT_HISTORY_FROM = "2026-01-01T00:00:00.000+01:00";
export const PAYSTACK_HISTORY_FROM = (() => {
  const raw = process.env.PAYSTACK_HISTORY_FROM;
  const d = new Date(raw || DEFAULT_HISTORY_FROM);
  return Number.isNaN(d.getTime()) ? new Date(DEFAULT_HISTORY_FROM).toISOString() : d.toISOString();
})();

/* Paystack rejects list queries whose "from" is more than 1095 days ago
   ("From must be within the last 1095 days"), which made the whole ledger
   and transfer history fail. List calls are clamped to the oldest date the
   API serves, kept one day inside the limit so clock skew can't trip it. */
export const PAYSTACK_MAX_LOOKBACK_DAYS = 1095;
const DAY_MS = 24 * 60 * 60 * 1000;

export function paystackEarliestFrom(now = Date.now()) {
  return new Date(now - (PAYSTACK_MAX_LOOKBACK_DAYS - 1) * DAY_MS).toISOString();
}

/* The "from" actually sent to Paystack for a list call. */
export function effectiveHistoryFrom(from, now = Date.now()) {
  const requested = from || PAYSTACK_HISTORY_FROM;
  const earliest = paystackEarliestFrom(now);
  return new Date(requested).getTime() < new Date(earliest).getTime() ? earliest : requested;
}

function dateQuery({ from, to } = {}, { clamp = true } = {}) {
  return {
    from: clamp ? effectiveHistoryFrom(from) : from || PAYSTACK_HISTORY_FROM,
    to: to || new Date().toISOString(),
  };
}

/* All-time collections (customer payments). Paystack paginates from the very
   first transaction, so walking pages gives the complete history. */
export async function getPaystackTransactions({ page = 1, perPage = 25, status, from, to } = {}) {
  const empty = { configured: paystackConfigured, entries: [], meta: { total: 0, page, perPage, pageCount: 0 }, error: null };
  if (!paystackConfigured) return { ...empty, error: "Paystack is not configured" };
  try {
    const body = await paystackGet("/transaction", {
      perPage,
      page,
      status: status || undefined,
      ...dateQuery({ from, to }),
    });
    return { ...empty, entries: (body.data || []).map(normalizeTransaction), meta: body.meta || empty.meta, fetchedAt: new Date().toISOString() };
  } catch (error) {
    return { ...empty, error: error.message || "Paystack transactions unavailable" };
  }
}

/* All-time payouts (transfers) from the Paystack balance. */
export async function getPaystackTransfers({ page = 1, perPage = 25, from, to } = {}) {
  const empty = { configured: paystackConfigured, entries: [], meta: { total: 0, page, perPage, pageCount: 0 }, error: null };
  if (!paystackConfigured) return { ...empty, error: "Paystack is not configured" };
  try {
    const body = await paystackGet("/transfer", { perPage, page, ...dateQuery({ from, to }) });
    return { ...empty, entries: (body.data || []).map(normalizeTransfer), meta: body.meta || empty.meta, fetchedAt: new Date().toISOString() };
  } catch (error) {
    return { ...empty, error: error.message || "Paystack transfers unavailable" };
  }
}

/* Walks every transfer page (bounded) for all-time payout accountability. */
/* Walk every page of a Paystack list (100 per page) inside the history
   window. "complete" is only true when the last page was reached, so a
   partial walk is never mistaken for the full figure. A record that moves
   between pages while walking is listed once (deduped by id). */
async function walkPaystackList(path, { query = {}, normalize, label, maxPages = 1000 }) {
  if (!paystackConfigured) return { entries: [], complete: false, error: "Paystack is not configured" };
  const entries = [];
  const seen = new Set();
  try {
    for (let page = 1; page <= maxPages; page += 1) {
      const body = await paystackGet(path, { perPage: 100, page, ...query });
      const rows = body.data || [];
      for (const row of rows) {
        const key = row?.id ?? row?.reference;
        if (key != null && seen.has(String(key))) continue;
        if (key != null) seen.add(String(key));
        entries.push(normalize(row));
      }
      const pageCount = Number(body.meta?.pageCount || 0);
      if (!rows.length || (pageCount && page >= pageCount) || (!pageCount && rows.length < 100)) {
        return { entries, complete: true, error: null, fetchedAt: new Date().toISOString() };
      }
    }
    return { entries, complete: false, error: `Stopped after ${maxPages * 100} ${label}` };
  } catch (error) {
    return { entries, complete: false, error: error.message || `Paystack ${label} unavailable` };
  }
}

export async function getAllPaystackTransfers({ from, to, maxPages = 1000 } = {}) {
  return walkPaystackList("/transfer", { query: dateQuery({ from, to }), normalize: normalizeTransfer, label: "transfers", maxPages });
}

/* Every customer payment in the window (default: successful only). */
export async function getAllPaystackTransactions({ from, to, status = "success", maxPages = 1000 } = {}) {
  return walkPaystackList("/transaction", {
    query: { ...dateQuery({ from, to }), ...(status ? { status } : {}) },
    normalize: normalizeTransaction,
    label: "transactions",
    maxPages,
  });
}

/* ── Settlements: Paystack paying the balance out to the business's own
   settlement bank account (not a transfer). Amounts are kobo. When Paystack
   sends effective_amount (after refunds/chargebacks deducted) that is what
   reached the bank; otherwise total_amount. ── */
function normalizeSettlement(settlement = {}) {
  const totalKobo = toKobo(settlement.total_amount);
  const effective = settlement.effective_amount;
  const paidKobo = effective != null && effective !== "" ? toKobo(effective) : totalKobo;
  const subaccount = settlement.subaccount && typeof settlement.subaccount === "object"
    ? settlement.subaccount
    : null;
  return {
    id: settlement.id,
    status: String(settlement.status || "").toLowerCase(),
    currency: settlement.currency || "NGN",
    paidKobo,
    totalKobo,
    feesKobo: toKobo(settlement.total_fees),
    processedKobo: toKobo(settlement.total_processed),
    deductionsKobo: toKobo(settlement.deductions),
    amount: koboToNaira(paidKobo),
    totalAmount: koboToNaira(totalKobo),
    fees: koboToNaira(settlement.total_fees),
    processed: koboToNaira(settlement.total_processed),
    deductions: koboToNaira(settlement.deductions),
    settlementDate: settlement.settlement_date || settlement.settlementDate || null,
    createdAt: settlement.createdAt || settlement.created_at || null,
    settledBy: settlement.settled_by || null,
    subaccountCode: subaccount?.subaccount_code || (typeof settlement.subaccount === "string" ? settlement.subaccount : ""),
    subaccountName: subaccount?.business_name || "",
  };
}

export async function getPaystackSettlements({ page = 1, perPage = 25, from, to } = {}) {
  const empty = { configured: paystackConfigured, entries: [], meta: { total: 0, page, perPage, pageCount: 0 }, error: null };
  if (!paystackConfigured) return { ...empty, error: "Paystack is not configured" };
  try {
    const body = await paystackGet("/settlement", { perPage, page, ...dateQuery({ from, to }) });
    return { ...empty, entries: (body.data || []).map(normalizeSettlement), meta: body.meta || empty.meta, fetchedAt: new Date().toISOString() };
  } catch (error) {
    return { ...empty, error: error.message || "Paystack settlements unavailable" };
  }
}

export async function getAllPaystackSettlements({ from, to, maxPages = 200 } = {}) {
  return walkPaystackList("/settlement", { query: dateQuery({ from, to }), normalize: normalizeSettlement, label: "settlements", maxPages });
}

/* Every movement of the Paystack balance in the window — Paystack's own
   running balance, used to prove where money came from and went. */
export async function getAllPaystackLedger({ from, to, maxPages = 1000 } = {}) {
  return walkPaystackList("/balance/ledger", { query: dateQuery({ from, to }), normalize: normalizeLedgerEntry, label: "ledger entries", maxPages });
}

/* The customer payments Paystack bundled into one settlement. */
export async function getPaystackSettlementTransactions(settlementId, { maxPages = 50 } = {}) {
  if (settlementId == null || !/^\d+$/.test(String(settlementId))) {
    return { entries: [], complete: false, error: "Invalid settlement id" };
  }
  return walkPaystackList(`/settlement/${settlementId}/transactions`, { normalize: normalizeTransaction, label: "settlement transactions", maxPages });
}

/* All-time collection totals straight from Paystack. */
export async function getPaystackTransactionTotals({ from, to } = {}) {
  if (!paystackConfigured) return null;
  try {
    // Same start date as the lists; this endpoint is not subject to the 1095-day cap.
    const body = await paystackGet("/transaction/totals", dateQuery({ from, to }, { clamp: false }));
    const data = body.data || {};
    const ngnVolume = (data.total_volume_by_currency || []).find((row) => row.currency === "NGN");
    const ngnPending = (data.pending_transfers_by_currency || []).find((row) => row.currency === "NGN");
    return {
      totalTransactions: Number(data.total_transactions || 0),
      totalVolume: koboToNaira(ngnVolume?.amount ?? data.total_volume),
      pendingTransfers: koboToNaira(ngnPending?.amount ?? data.pending_transfers),
    };
  } catch {
    return null;
  }
}

/* Paystack balance ledger page used by the dedicated admin activity screen. */
export async function getPaystackAccountActivity({ page = 1, perPage = 25, from, to } = {}) {
  const empty = {
    configured: paystackConfigured,
    entries: [],
    meta: { total: 0, skipped: 0, perPage, page, pageCount: 0 },
    fetchedAt: null,
    error: null,
  };

  if (!paystackConfigured) return { ...empty, error: "Paystack is not configured" };

  try {
    const body = await paystackGet("/balance/ledger", { perPage, page, ...dateQuery({ from, to }) });
    return {
      ...empty,
      entries: normalizeLedgerEntries(body.data || []),
      meta: body.meta || empty.meta,
      fetchedAt: new Date().toISOString(),
    };
  } catch (error) {
    return { ...empty, error: error.message || "Paystack ledger unavailable" };
  }
}

/* A balance-ledger Transfer row exposes Paystack's internal model_row. Fetch
   its transfer record so the admin screen can match the provider reference to
   Tictify's local organizer withdrawal without guessing from amount/date. */
const FINAL_TRANSFER_STATUSES = new Set(["success", "failed", "reversed"]);
const transferLookupCache = new Map();

export async function getPaystackTransfer(idOrCode) {
  if (!paystackConfigured || idOrCode == null || idOrCode === "") return null;
  const key = String(idOrCode);
  if (transferLookupCache.has(key)) return transferLookupCache.get(key);
  try {
    const body = await paystackGet(`/transfer/${encodeURIComponent(key)}`);
    const transfer = body.data || null;
    // A finished transfer never changes again, so it is safe to remember.
    if (transfer && FINAL_TRANSFER_STATUSES.has(transfer.status)) {
      if (transferLookupCache.size > 5000) transferLookupCache.clear();
      transferLookupCache.set(key, transfer);
    }
    return transfer;
  } catch {
    return null;
  }
}

/* Look up many transfers without firing them all at once: a burst of 100
   parallel calls gets rate-limited, and a failed lookup must never be
   mistaken for "this payout has no owner". Returns Map(id -> transfer|null). */
export async function getPaystackTransfersByIds(ids, concurrency = 4) {
  const unique = [...new Set(ids.filter((id) => id != null && id !== "").map(String))];
  const found = new Map();
  let cursor = 0;
  const worker = async () => {
    while (cursor < unique.length) {
      const id = unique[cursor++];
      found.set(id, await getPaystackTransfer(id));
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, unique.length) }, worker));
  return found;
}

/* Live Paystack account view for admin reporting. The ledger endpoint is
   intentionally limited to the latest page: the database aggregates below
   remain the all-time Tictify audit totals, while these entries reconcile the
   account's actual recent pay-ins and pay-outs. */
export async function getPaystackAccountSnapshot({ perPage = 20 } = {}) {
  const empty = {
    configured: paystackConfigured,
    currency: "NGN",
    balance: null,
    balanceFetchedAt: null,
    ledger: [],
    ledgerMeta: null,
    ledgerFetchedAt: null,
    recentMoneyIn: 0,
    recentMoneyOut: 0,
    recentNetChange: 0,
    error: null,
  };

  if (!paystackConfigured) {
    return { ...empty, error: "Paystack is not configured" };
  }

  const [balanceResult, ledgerResult] = await Promise.allSettled([
    paystackGet("/balance"),
    paystackGet("/balance/ledger", { perPage, page: 1 }),
  ]);

  const snapshot = { ...empty };
  const errors = [];

  if (balanceResult.status === "fulfilled") {
    const ngn = (balanceResult.value.data || []).find(
      (item) => item.currency === "NGN",
    );
    if (ngn) {
      snapshot.balance = Number(ngn.balance || 0) / 100;
      snapshot.balanceFetchedAt = new Date().toISOString();
    } else {
      errors.push("Paystack returned no NGN balance");
    }
  } else {
    errors.push(balanceResult.reason?.message || "Balance unavailable");
  }

  if (ledgerResult.status === "fulfilled") {
    const sourceEntries = (ledgerResult.value.data || []).filter(
      (entry) => !entry.currency || entry.currency === "NGN",
    );
    const ledger = normalizeLedgerEntries(sourceEntries);

    snapshot.ledger = ledger;
    snapshot.ledgerMeta = ledgerResult.value.meta || null;
    snapshot.ledgerFetchedAt = new Date().toISOString();
    snapshot.recentMoneyIn = ledger.reduce(
      (total, entry) => total + (entry.difference > 0 ? entry.difference : 0),
      0,
    );
    snapshot.recentMoneyOut = ledger.reduce(
      (total, entry) => total + (entry.difference < 0 ? Math.abs(entry.difference) : 0),
      0,
    );
    snapshot.recentNetChange = ledger.reduce(
      (total, entry) => total + entry.difference,
      0,
    );
  } else {
    errors.push(ledgerResult.reason?.message || "Ledger unavailable");
  }

  snapshot.error = errors.length ? errors.join("; ") : null;
  return snapshot;
}

/*
 * Reconcile an ambiguous transfer before retrying it.
 *
 * Paystack documents GET /transfer/:id_or_code, not the old
 * /transfer/verify/:reference path. A transfer reference is not guaranteed
 * to work as the path identifier, so the list fallback also searches by
 * reference. This is what prevents a timeout/duplicate-reference response
 * from creating a second payout attempt.
 */
async function findTransferByReference(reference) {
  if (!reference) return null;

  try {
    const direct = await paystackGet(
      `/transfer/${encodeURIComponent(reference)}`,
    );
    if (direct.data?.reference === reference) return direct.data;
  } catch {
    // Fall through to the documented transfer list search.
  }

  try {
    // The transfer was just initiated, so it should be near the first page.
    // A bounded search keeps a broken Paystack response from blocking payout.
    for (let page = 1; page <= 3; page += 1) {
      const body = await paystackGet("/transfer", {
        perPage: 100,
        page,
      });
      const match = (body.data || []).find(
        (transfer) => transfer.reference === reference,
      );
      if (match) return match;
      if ((body.data || []).length < 100) break;
    }
  } catch {
    // The caller will retry the same idempotent reference later.
  }

  return null;
}

function nextTransferReference(reference) {
  const suffix = Date.now().toString(36);
  return `${String(reference || "wd")}_${suffix}`.slice(0, 50);
}

/* Create (or reuse) a transfer recipient, then fire the transfer.
   Returns { reference, transferCode, status } or throws with a
   human-readable message. */
export async function payoutToBank({ amount, bankDetails, reason, reference, recipientCode }) {
  if (!paystackConfigured) {
    throw paystackError("Paystack is not configured", "PAYSTACK_NOT_CONFIGURED");
  }

  const headers = {
    Authorization: `Bearer ${PAYSTACK_SECRET_KEY}`,
    "Content-Type": "application/json",
  };

  /* 1. Recipient */
  let recipient = recipientCode ? { data: { recipient_code: recipientCode } } : null;
  if (!recipient) {
    const recipientController = new AbortController();
    const recipientTimeout = setTimeout(() => recipientController.abort(), 8_000);
    let recipientRes;
    try {
      recipientRes = await fetch("https://api.paystack.co/transferrecipient", {
        method: "POST",
        headers,
        signal: recipientController.signal,
        body: JSON.stringify({
          type: "nuban",
          name: bankDetails.accountName,
          account_number: bankDetails.accountNumber,
          bank_code: bankDetails.bankCode,
          currency: "NGN",
        }),
      });
    } finally {
      clearTimeout(recipientTimeout);
    }
    recipient = await recipientRes.json();
    if (!recipient.status) {
      throw paystackError(
        recipient.message || "Bank account could not be verified",
        "INVALID_RECIPIENT",
      );
    }
  }

  /* 2. Transfer (amount in kobo) */
  const transferController = new AbortController();
  const transferTimeout = setTimeout(() => transferController.abort(), 8_000);
  let transferRes;
  try {
    transferRes = await fetch("https://api.paystack.co/transfer", {
      method: "POST",
      headers,
      signal: transferController.signal,
      body: JSON.stringify({
        source: "balance",
        amount: Math.round(amount * 100),
        recipient: recipient.data.recipient_code,
        reason: reason || "Tictify payout",
        ...(reference ? { reference } : {}),
      }),
    });
  } catch (error) {
    /* A timeout is ambiguous: Paystack may have accepted the transfer. */
    const existing = await findTransferByReference(reference);
    if (existing && ["pending", "success"].includes(existing.status)) {
      return {
        reference: existing.reference,
        transferCode: existing.transfer_code,
        status: existing.status,
        recipientCode: recipient.data.recipient_code,
      };
    }
    if (existing && ["failed", "reversed"].includes(existing.status)) {
      // A confirmed failed/reversed transfer cannot be retried with its old
      // unique reference. It moved no money, so a new idempotency key is safe.
      return payoutToBank({
        amount,
        bankDetails,
        reason,
        reference: nextTransferReference(reference),
        recipientCode: recipient.data.recipient_code,
      });
    }
    throw paystackError(
      error?.name === "AbortError"
        ? "Paystack transfer response timed out"
        : error?.message,
      "RECONCILIATION_REQUIRED",
    );
  } finally {
    clearTimeout(transferTimeout);
  }
  const transfer = await transferRes.json();
  if (!transfer.status) {
    // If the request was accepted but the response was lost, recover the
    // existing transfer by its unique reference before any retry.
    const existing = await findTransferByReference(reference);
    if (existing && ["pending", "success"].includes(existing.status)) {
      return {
        reference: existing.reference,
        transferCode: existing.transfer_code,
        status: existing.status,
        recipientCode: recipient.data.recipient_code,
      };
    }
    if (existing && ["failed", "reversed"].includes(existing.status)) {
      // The old reference is permanently consumed after a confirmed failure.
      return payoutToBank({
        amount,
        bankDetails,
        reason,
        reference: nextTransferReference(reference),
        recipientCode: recipient.data.recipient_code,
      });
    }
    throw paystackError(
      transfer.message || "Transfer failed",
      classifyTransferError(transfer.message),
    );
  }

  if (transfer.data?.status === "otp") {
    throw paystackError(
      "Paystack transfer OTP is enabled; disable transfer confirmation in Paystack before going live",
      "TRANSFER_OTP_REQUIRED",
    );
  }

  return {
    reference: transfer.data.reference,
    transferCode: transfer.data.transfer_code,
    status: transfer.data.status, // "pending" | "success" | "otp" ...
    recipientCode: recipient.data.recipient_code,
  };
}
