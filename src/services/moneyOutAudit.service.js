/* Money-out audit: where every naira that left the Paystack account went,
   using only Paystack's own records, and the places money could leave
   without being counted as the owner's.

   1. Destination accounts: every transfer (any status) grouped by the bank
      account Paystack actually paid, whether or not it matches an organizer
      withdrawal, plus settlements to the settlement account.
   2. Payouts sent to the wrong account: a transfer matched to an organizer
      withdrawal whose Paystack recipient account differs from the bank
      account on that withdrawal. It is counted as an organizer payout but
      the money went somewhere else.
   3. Accounts that received both organizer payouts and owner transfers.
   4. Ledger check: Paystack's balance ledger, grouped per transfer, against
      the transfer list. A ledger transfer debit with no transfer in the list,
      or a debit larger than the transfer plus its fee, is money that left
      the balance without appearing in the transfer figures.
   5. Every other debit of the balance, grouped by Paystack's own label.

   Pure: no I/O. All amounts are integer kobo until the end. */
import { buildWithdrawalReferenceMap, matchWithdrawal } from "../utils/paystackMatch.js";
import { koboToNaira } from "./paystack.service.js";

const naira = koboToNaira;
const isNgn = (row) => !row?.currency || row.currency === "NGN";
const kobo = (row, koboKey, nairaKey) => {
  if (row?.[koboKey] != null) return Number(row[koboKey]) || 0;
  const n = Number(row?.[nairaKey]);
  return Number.isFinite(n) ? Math.round(n * 100) : 0;
};
const last4 = (v) => String(v || "").replace(/\D/g, "").slice(-4);
const words = (v) => String(v || "").toLowerCase().replace(/[^a-z\s]/g, " ").split(/\s+/).filter((w) => w.length >= 3);

/* Two account names are the same person when they share a word of 3+
   letters ("OKAFOR ADA N" vs "Ada Okafor"). Unknown when either is empty. */
export function namesAgree(a, b) {
  const wa = words(a);
  const wb = new Set(words(b));
  if (!wa.length || !wb.size) return null;
  return wa.some((w) => wb.has(w));
}

/* Does the Paystack recipient match the bank account on the withdrawal?
   Returns "" when it matches (or there isn't enough to tell), else why not. */
export function recipientMismatch(transfer, withdrawal) {
  const expected = last4(withdrawal?.bankDetails?.accountNumber);
  const actual = last4(transfer?.accountLast4);
  if (expected && actual && expected !== actual) return `Sent to account ····${actual}, but the withdrawal was for ····${expected}`;
  const agree = namesAgree(transfer?.recipientName, withdrawal?.bankDetails?.accountName);
  if (agree === false && (!expected || !actual)) return `Sent to "${transfer.recipientName}", but the withdrawal was for "${withdrawal.bankDetails.accountName}"`;
  return "";
}

const accountLabel = (t) => [t.recipientName || "Unknown recipient", t.bankName, t.accountLast4 ? `····${t.accountLast4}` : ""].filter(Boolean).join(" · ");
const accountKey = (t) => `${String(t.bankName || "").toLowerCase()}|${last4(t.accountLast4)}|${words(t.recipientName).sort().join(" ")}`;
const SUCCESS_SETTLEMENT = ["success", "successful", "settled", "paid"];

export function buildMoneyOutAudit({
  transfers = [], settlements = [], ledger = [], withdrawals = [],
  ownerName = "Nelson", settlementAccount = "Moniepoint",
  settlementDestinations = null, // from classifySettlements
} = {}) {
  const byReference = buildWithdrawalReferenceMap(withdrawals);
  const accounts = new Map();
  const mismatches = [];
  const transfersById = new Map();
  let transferOutKobo = 0; // successful transfers, amount + fee

  for (const tr of transfers) {
    if (!isNgn(tr)) continue;
    const amount = kobo(tr, "amountKobo", "amount");
    const fee = kobo(tr, "feeKobo", "fee");
    const status = String(tr.status || "").toLowerCase();
    const ok = status === "success";
    if (tr.id != null) transfersById.set(String(tr.id), { amount, fee, status, tr });

    const key = accountKey(tr);
    const acc = accounts.get(key) || {
      account: accountLabel(tr), bank: tr.bankName || "", accountLast4: tr.accountLast4 || "",
      paidKobo: 0, feesKobo: 0, count: 0, organizerKobo: 0, organizerCount: 0, ownerKobo: 0, ownerCount: 0,
      notPaidCount: 0, organizers: new Set(), firstAt: null, lastAt: null,
    };
    const at = tr.transferredAt || tr.createdAt || null;
    if (!ok) { acc.notPaidCount += 1; accounts.set(key, acc); continue; }

    transferOutKobo += amount + fee;
    acc.paidKobo += amount; acc.feesKobo += fee; acc.count += 1;
    if (at && (!acc.firstAt || at < acc.firstAt)) acc.firstAt = at;
    if (at && (!acc.lastAt || at > acc.lastAt)) acc.lastAt = at;

    const match = matchWithdrawal([tr.id, tr.reference, tr.transferCode], byReference);
    if (match) {
      const organizer = match.organizer?.name || match.bankDetails?.accountName || "Organizer";
      acc.organizerKobo += amount; acc.organizerCount += 1; acc.organizers.add(organizer);
      const why = recipientMismatch(tr, match);
      if (why) {
        mismatches.push({
          date: at, transferId: tr.id ?? "", reference: tr.reference || "", amount: naira(amount), organizer,
          organizerEmail: match.organizer?.email || "",
          expected: [match.bankDetails?.accountName, match.bankDetails?.bankName, last4(match.bankDetails?.accountNumber) ? `····${last4(match.bankDetails.accountNumber)}` : ""].filter(Boolean).join(" · "),
          actual: accountLabel(tr), reason: why,
        });
      }
    } else {
      acc.ownerKobo += amount; acc.ownerCount += 1;
    }
    accounts.set(key, acc);
  }

  // Settlements: Paystack paying out to the business settlement account
  let settledKobo = 0;
  let settledCount = 0;
  let intoBalanceKobo = 0;
  let intoBalanceCount = 0;
  for (const st of settlements) {
    if (!isNgn(st) || st.subaccountCode) continue;
    if (!SUCCESS_SETTLEMENT.includes(String(st.status || "").toLowerCase())) continue;
    // Settled into the Paystack balance: it stayed in Paystack, and any of it
    // that left later did so by a transfer, counted below.
    if (settlementDestinations?.get(String(st.id))?.destination === "balance") {
      intoBalanceKobo += Number(st.paidKobo) || 0;
      intoBalanceCount += 1;
      continue;
    }
    settledKobo += Number(st.paidKobo) || 0;
    settledCount += 1;
  }

  // Ledger, grouped per transfer (a transfer and its fee may be separate rows;
  // a reversal adds a credit back to the same transfer)
  const ledgerByTransfer = new Map();
  const otherOut = new Map();
  let ledgerOutKobo = 0;
  for (const e of ledger) {
    if (!isNgn(e)) continue;
    const d = Number(e.differenceKobo) || 0;
    if (d < 0) ledgerOutKobo += -d;
    const source = String(e.source || "");
    if (source.toLowerCase() === "transfer" && e.sourceId != null) {
      const g = ledgerByTransfer.get(String(e.sourceId)) || { sourceId: String(e.sourceId), netKobo: 0, firstAt: e.createdAt, reasons: new Set() };
      g.netKobo += d;
      if (e.reason) g.reasons.add(e.reason);
      if (e.createdAt && e.createdAt < g.firstAt) g.firstAt = e.createdAt;
      ledgerByTransfer.set(String(e.sourceId), g);
    } else if (d < 0) {
      const label = source || "Paystack";
      const g = otherOut.get(label) || { label, outKobo: 0, count: 0, rows: [] };
      g.outKobo += -d; g.count += 1;
      if (g.rows.length < 200) g.rows.push({ date: e.createdAt, ledgerId: e.id ?? "", sourceId: e.sourceId ?? "", reason: e.reason || "", amount: naira(-d) });
      otherOut.set(label, g);
    }
  }

  const missing = [];
  const overdrawn = [];
  let ledgerTransferOutKobo = 0;
  for (const g of ledgerByTransfer.values()) {
    const out = -g.netKobo;
    if (out <= 0) continue; // fully reversed, or a credit
    ledgerTransferOutKobo += out;
    const listed = transfersById.get(g.sourceId);
    if (!listed) {
      missing.push({ date: g.firstAt, transferId: g.sourceId, amount: naira(out), reason: [...g.reasons].join("; ") });
    } else {
      const expected = listed.status === "success" ? listed.amount + listed.fee : 0;
      if (out > expected + 1) {
        overdrawn.push({
          date: g.firstAt, transferId: g.sourceId, reference: listed.tr.reference || "", recipient: accountLabel(listed.tr),
          status: listed.status, listed: naira(expected), ledger: naira(out), extra: naira(out - expected),
        });
      }
    }
  }
  missing.sort((a, b) => new Date(b.date) - new Date(a.date));
  overdrawn.sort((a, b) => new Date(b.date) - new Date(a.date));
  mismatches.sort((a, b) => new Date(b.date) - new Date(a.date));

  const mismatchKobo = mismatches.reduce((s, m) => s + Math.round(m.amount * 100), 0);
  const missingKobo = missing.reduce((s, m) => s + Math.round(m.amount * 100), 0);
  const overdrawnKobo = overdrawn.reduce((s, m) => s + Math.round(m.extra * 100), 0);
  const ownerTransferKobo = [...accounts.values()].reduce((s, a) => s + a.ownerKobo, 0);

  const accountRows = [...accounts.values()]
    .filter((a) => a.count > 0 || a.notPaidCount > 0)
    .sort((a, b) => b.paidKobo - a.paidKobo)
    .map((a) => ({
      account: a.account, bank: a.bank, accountLast4: a.accountLast4,
      paid: naira(a.paidKobo), fees: naira(a.feesKobo), count: a.count,
      asOrganizerPayout: naira(a.organizerKobo), organizerCount: a.organizerCount, organizers: [...a.organizers].slice(0, 10),
      notLinked: naira(a.ownerKobo), notLinkedCount: a.ownerCount, notPaidCount: a.notPaidCount,
      both: a.organizerKobo > 0 && a.ownerKobo > 0,
      firstAt: a.firstAt, lastAt: a.lastAt,
    }));

  return {
    ownerName,
    shownAsOwner: {
      settlements: naira(settledKobo), settlementCount: settledCount, settlementAccount,
      settlementsIntoBalance: naira(intoBalanceKobo), settlementsIntoBalanceCount: intoBalanceCount,
      transfers: naira(ownerTransferKobo),
      total: naira(settledKobo + ownerTransferKobo),
    },
    notShownAsOwner: {
      sentToWrongAccount: naira(mismatchKobo), sentToWrongAccountCount: mismatches.length,
      missingFromTransferList: naira(missingKobo), missingFromTransferListCount: missing.length,
      ledgerChargedMore: naira(overdrawnKobo), ledgerChargedMoreCount: overdrawn.length,
      total: naira(mismatchKobo + missingKobo + overdrawnKobo),
    },
    ledgerCheck: {
      ledgerTransferOut: naira(ledgerTransferOutKobo),
      transferListOut: naira(transferOutKobo),
      difference: naira(ledgerTransferOutKobo - transferOutKobo),
      ledgerOut: naira(ledgerOutKobo),
      hasLedger: ledger.length > 0,
    },
    accounts: accountRows,
    sharedAccounts: accountRows.filter((a) => a.both).length,
    mismatches,
    missing,
    overdrawn,
    otherOut: [...otherOut.values()].sort((a, b) => b.outKobo - a.outKobo).map((g) => ({ label: g.label, out: naira(g.outKobo), count: g.count, rows: g.rows })),
  };
}
