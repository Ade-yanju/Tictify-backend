/* Settlement timeline: when Paystack paid money straight out to the
   settlement bank account (Nelson's Moniepoint), when that stopped and the
   money stayed in the Paystack balance, and what left in each period.

   Before automated withdrawals, Paystack settled every payment to the
   settlement account. After, money stays in the Paystack balance and leaves
   only by transfer: a transfer that matches a Tictify withdrawal is an
   organizer payout; every other one is the owner's, since only the owner
   can send from the balance. Paystack can still settle to the bank later
   (for example its rule that funds settle automatically when no transfer is
   made for 90 days), so each settlement is judged on its own evidence.

   1. Where each settlement went. Paystack's balance ledger is the proof:
      a settlement the ledger credits to the balance stayed in Paystack; a
      settlement with no ledger credit (or one the ledger takes back out)
      was paid to the settlement bank account.
   2. How each customer payment was handled: the first settlement after a
      payment is the one that picks it up. Paid to the bank if that
      settlement went to the bank and came within `gapDays`; otherwise kept
      in the Paystack balance.
   3. Periods: consecutive payments handled the same way, with the money
      collected, settled to the bank, settled into the balance, paid to
      organizers and sent to the owner inside each one.

   Pure: no I/O. All amounts are integer kobo until the end. */
import { buildWithdrawalReferenceMap, matchWithdrawal } from "../utils/paystackMatch.js";
import { koboToNaira } from "./paystack.service.js";

const naira = koboToNaira;
const DAY = 24 * 60 * 60 * 1000;
const isNgn = (row) => !row?.currency || row.currency === "NGN";
const SUCCESS_SETTLEMENT = ["success", "successful", "settled", "paid"];
const kobo = (row, koboKey, nairaKey) => {
  if (row?.[koboKey] != null) return Number(row[koboKey]) || 0;
  const n = Number(row?.[nairaKey]);
  return Number.isFinite(n) ? Math.round(n * 100) : 0;
};
const time = (v) => {
  const t = v ? new Date(v).getTime() : NaN;
  return Number.isNaN(t) ? null : t;
};
const iso = (t) => (t == null ? null : new Date(t).toISOString());
const settlementAt = (st) => time(st.settlementDate) ?? time(st.createdAt);
const isSettlementEntry = (e) => /settle/i.test(String(e?.source || ""));

/* Where each successful settlement went: Map(id → { destination, evidence }).
   destination is "bank" (paid to the settlement account) or "balance"
   (credited to the Paystack balance, so it stayed in Paystack). */
export function classifySettlements(settlements = [], ledger = []) {
  const bySource = new Map();
  const loose = []; // settlement ledger rows with no settlement id
  for (const e of ledger) {
    if (!isNgn(e) || !isSettlementEntry(e)) continue;
    if (e.sourceId == null || e.sourceId === "") { loose.push({ e, used: false }); continue; }
    const g = bySource.get(String(e.sourceId)) || { netKobo: 0, ids: [] };
    g.netKobo += Number(e.differenceKobo) || 0;
    if (e.id != null) g.ids.push(e.id);
    bySource.set(String(e.sourceId), g);
  }

  const result = new Map();
  for (const st of settlements) {
    if (!isNgn(st) || st.subaccountCode || st.id == null) continue;
    if (!SUCCESS_SETTLEMENT.includes(String(st.status || "").toLowerCase())) continue;
    const amount = Number(st.paidKobo) || 0;
    const g = bySource.get(String(st.id));
    if (g && g.netKobo > 0) {
      result.set(String(st.id), { destination: "balance", evidence: `Paystack's balance ledger credits this settlement to the balance (+${naira(g.netKobo)}, ledger ${g.ids.join(", ")})` });
      continue;
    }
    if (g) {
      result.set(String(st.id), { destination: "bank", evidence: `Paystack's balance ledger shows this settlement leaving the balance (ledger ${g.ids.join(", ")})` });
      continue;
    }
    // A settlement ledger credit without a settlement id: same amount, within 2 days.
    const at = settlementAt(st);
    const hit = loose.find((l) => !l.used && Number(l.e.differenceKobo) === amount && amount > 0
      && at != null && time(l.e.createdAt) != null && Math.abs(time(l.e.createdAt) - at) <= 2 * DAY);
    if (hit) {
      hit.used = true;
      result.set(String(st.id), { destination: "balance", evidence: `A balance-ledger settlement credit of the same amount on ${String(hit.e.createdAt).slice(0, 10)} (ledger ${hit.e.id ?? "?"})` });
      continue;
    }
    result.set(String(st.id), { destination: "bank", evidence: "No balance-ledger entry puts this settlement in the Paystack balance, so Paystack paid it to the settlement account" });
  }
  return result;
}

export function buildSettlementTimeline({
  transactions = [], settlements = [], transfers = [], ledger = [], withdrawals = [],
  destinations = null, gapDays = 7, from = null, settlementAccount = "Moniepoint", ownerName = "Nelson",
} = {}) {
  const where = destinations || classifySettlements(settlements, ledger);
  const gap = gapDays * DAY;

  // Successful settlements, oldest first, with where each went.
  const sts = settlements
    .filter((st) => isNgn(st) && !st.subaccountCode && SUCCESS_SETTLEMENT.includes(String(st.status || "").toLowerCase()))
    .map((st) => ({
      id: st.id ?? "", at: settlementAt(st), amount: Number(st.paidKobo) || 0,
      destination: where.get(String(st.id))?.destination || "bank",
      evidence: where.get(String(st.id))?.evidence || "",
      settledBy: st.settledBy || "",
    }))
    .filter((s) => s.at != null)
    .sort((a, b) => a.at - b.at);
  // The first settlement (either kind) at or after t (binary search).
  const nextSettlement = (t) => {
    let lo = 0;
    let hi = sts.length;
    while (lo < hi) { const mid = (lo + hi) >> 1; if (sts[mid].at < t) lo = mid + 1; else hi = mid; }
    return lo < sts.length ? sts[lo] : null;
  };

  const pays = transactions
    .filter((tx) => String(tx.status || "success").toLowerCase() === "success" && isNgn(tx))
    .map((tx) => ({ at: time(tx.paidAt) ?? time(tx.createdAt), amount: kobo(tx, "amountKobo", "amount") }))
    .filter((p) => p.at != null)
    .sort((a, b) => a.at - b.at);

  // Periods of payments handled the same way.
  const periods = [];
  for (const p of pays) {
    const next = nextSettlement(p.at);
    const mode = next && next.destination === "bank" && next.at - p.at <= gap ? "bank" : "kept";
    let cur = periods[periods.length - 1];
    if (!cur || cur.kind !== mode) {
      cur = {
        kind: mode, fromAt: p.at, lastPaymentAt: p.at, payments: 0, collectedKobo: 0,
        bankCount: 0, bankKobo: 0, balanceCount: 0, balanceKobo: 0,
        organizerCount: 0, organizerKobo: 0, ownerCount: 0, ownerKobo: 0,
        firstSettlementAt: null, lastSettlementAt: null,
      };
      periods.push(cur);
    }
    cur.lastPaymentAt = p.at;
    cur.payments += 1;
    cur.collectedKobo += p.amount;
  }
  if (!periods.length && sts.length) {
    // No payments in range: still show the settlements.
    periods.push({
      kind: "bank", fromAt: sts[0].at, lastPaymentAt: null, payments: 0, collectedKobo: 0,
      bankCount: 0, bankKobo: 0, balanceCount: 0, balanceKobo: 0,
      organizerCount: 0, organizerKobo: 0, ownerCount: 0, ownerKobo: 0, firstSettlementAt: null, lastSettlementAt: null,
    });
  }
  const periodAt = (t) => {
    let idx = 0;
    for (let i = 0; i < periods.length; i += 1) if (periods[i].fromAt <= t) idx = i;
    return idx;
  };

  const settlementRows = [];
  for (const s of sts) {
    if (!periods.length) break;
    let idx = periodAt(s.at);
    // A bank settlement just after a bank period ends pays for that period.
    if (s.destination === "bank" && periods[idx].kind === "kept" && idx > 0
      && periods[idx - 1].kind === "bank" && s.at - periods[idx - 1].lastPaymentAt <= gap) idx -= 1;
    const p = periods[idx];
    if (s.destination === "bank") { p.bankCount += 1; p.bankKobo += s.amount; } else { p.balanceCount += 1; p.balanceKobo += s.amount; }
    if (p.firstSettlementAt == null || s.at < p.firstSettlementAt) p.firstSettlementAt = s.at;
    if (p.lastSettlementAt == null || s.at > p.lastSettlementAt) p.lastSettlementAt = s.at;
    settlementRows.push({ date: iso(s.at), settlementId: s.id, amount: naira(s.amount), destination: s.destination, evidence: s.evidence, settledBy: s.settledBy, period: idx + 1 });
  }

  // Transfers out of the balance, by period.
  const byReference = buildWithdrawalReferenceMap(withdrawals);
  let firstOrganizerAt = null;
  let firstOwnerAt = null;
  for (const tr of transfers) {
    if (!isNgn(tr) || String(tr.status || "").toLowerCase() !== "success") continue;
    const at = time(tr.transferredAt) ?? time(tr.createdAt);
    if (at == null) continue;
    const amount = kobo(tr, "amountKobo", "amount");
    const organizer = !!matchWithdrawal([tr.id, tr.reference, tr.transferCode], byReference);
    if (organizer && (firstOrganizerAt == null || at < firstOrganizerAt)) firstOrganizerAt = at;
    if (!organizer && (firstOwnerAt == null || at < firstOwnerAt)) firstOwnerAt = at;
    if (!periods.length) continue;
    const p = periods[periodAt(at)];
    if (organizer) { p.organizerCount += 1; p.organizerKobo += amount; } else { p.ownerCount += 1; p.ownerKobo += amount; }
  }

  // Payment money landing in the balance, per Paystack's ledger.
  let firstBalanceCreditAt = null;
  for (const e of ledger) {
    if (!isNgn(e) || (Number(e.differenceKobo) || 0) <= 0) continue;
    if (!/transaction|charge|payment/i.test(String(e.source || "")) && !isSettlementEntry(e)) continue;
    const at = time(e.createdAt);
    if (at != null && (firstBalanceCreditAt == null || at < firstBalanceCreditAt)) firstBalanceCreditAt = at;
  }

  const bank = sts.filter((s) => s.destination === "bank");
  const intoBalance = sts.filter((s) => s.destination === "balance");
  const lastBankPeriod = [...periods].reverse().find((p) => p.kind === "bank");
  const lastPeriod = periods[periods.length - 1] || null;
  const keptSince = lastPeriod?.kind === "kept" ? lastPeriod.fromAt : null;
  // Bank settlements that came after money had started staying in Paystack.
  const firstKeptIdx = periods.findIndex((p) => p.kind === "kept");
  const bankAfterSwitch = firstKeptIdx < 0 ? [] : settlementRows.filter((r) => r.destination === "bank" && r.period - 1 > firstKeptIdx);

  const milestones = [
    { key: "firstPayment", label: "First customer payment", date: iso(pays[0]?.at ?? null) },
    { key: "firstBankSettlement", label: `First settlement paid to ${settlementAccount}`, date: iso(bank[0]?.at ?? null), amount: bank[0] ? naira(bank[0].amount) : null, settlementId: bank[0]?.id ?? "" },
    { key: "lastBankSettlement", label: `Last settlement paid to ${settlementAccount}`, date: iso(bank[bank.length - 1]?.at ?? null), amount: bank.length ? naira(bank[bank.length - 1].amount) : null, settlementId: bank[bank.length - 1]?.id ?? "" },
    { key: "keptSince", label: "Money has stayed in the Paystack balance since", date: iso(keptSince) },
    { key: "firstBalanceSettlement", label: "First settlement into the Paystack balance", date: iso(intoBalance[0]?.at ?? null), amount: intoBalance[0] ? naira(intoBalance[0].amount) : null, settlementId: intoBalance[0]?.id ?? "" },
    { key: "firstBalanceCredit", label: "First payment money seen in the balance ledger", date: iso(firstBalanceCreditAt) },
    { key: "firstOrganizerTransfer", label: "First automated organizer payout", date: iso(firstOrganizerAt) },
    { key: "firstOwnerTransfer", label: `First transfer not linked to a withdrawal (${ownerName})`, date: iso(firstOwnerAt) },
  ];

  const sum = (key) => periods.reduce((s, p) => s + p[key], 0);
  return {
    gapDays,
    rangeFrom: from || null,
    settlementAccount,
    ownerName,
    currentMode: lastPeriod ? lastPeriod.kind : null,
    lastBankPeriodEnd: iso(lastBankPeriod ? (lastBankPeriod.lastSettlementAt ?? lastBankPeriod.lastPaymentAt) : null),
    milestones,
    periods: periods.map((p, i) => ({
      number: i + 1,
      kind: p.kind,
      from: iso(p.fromAt),
      to: i + 1 < periods.length ? iso(periods[i + 1].fromAt) : null,
      lastPaymentAt: iso(p.lastPaymentAt),
      firstSettlementAt: iso(p.firstSettlementAt),
      lastSettlementAt: iso(p.lastSettlementAt),
      payments: p.payments,
      collected: naira(p.collectedKobo),
      settledToBank: naira(p.bankKobo), settledToBankCount: p.bankCount,
      settledToBalance: naira(p.balanceKobo), settledToBalanceCount: p.balanceCount,
      toOrganizers: naira(p.organizerKobo), toOrganizersCount: p.organizerCount,
      toOwner: naira(p.ownerKobo), toOwnerCount: p.ownerCount,
      ownerTotal: naira(p.bankKobo + p.ownerKobo),
    })),
    totals: {
      collected: naira(sum("collectedKobo")),
      settledToBank: naira(sum("bankKobo")), settledToBankCount: sum("bankCount"),
      settledToBalance: naira(sum("balanceKobo")), settledToBalanceCount: sum("balanceCount"),
      toOrganizers: naira(sum("organizerKobo")),
      toOwner: naira(sum("ownerKobo")),
      ownerTotal: naira(sum("bankKobo") + sum("ownerKobo")),
    },
    // Paid to the bank after money had started staying in Paystack.
    bankAfterSwitch: { count: bankAfterSwitch.length, amount: Math.round(bankAfterSwitch.reduce((s, x) => s + x.amount * 100, 0)) / 100 },
    settlements: settlementRows.reverse().slice(0, 1000),
  };
}
