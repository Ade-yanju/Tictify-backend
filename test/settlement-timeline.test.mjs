import test from "node:test";
import assert from "node:assert/strict";
import { buildSettlementTimeline, classifySettlements } from "../src/services/settlementTimeline.service.js";
import { buildMoneyOutAudit } from "../src/services/moneyOutAudit.service.js";
import { buildRevenueBreakdown } from "../src/services/paystackRevenue.service.js";

const W1 = "c".repeat(24);
const withdrawals = [{ _id: W1, organizer: { name: "Ada Events" }, bankDetails: { accountName: "ADA OKAFOR", bankName: "GTBank", accountNumber: "0000001111" } }];
const day = (d, h = 12) => `2026-01-${String(d).padStart(2, "0")}T${String(h).padStart(2, "0")}:00:00.000Z`;

// Jan 1–5: ₦10,000 a day, settled to the bank the next day (no ledger entry).
// Jan 6–9: ₦20,000 a day, settled INTO the balance (ledger credits).
// Jan 10: ₦5,000, Paystack settles it to the bank on Jan 11 (e.g. its 90-day rule).
// Jan 12–13: ₦30,000 a day, no settlement at all: stays in the balance.
const transactions = [];
for (let d = 1; d <= 5; d += 1) transactions.push({ status: "success", amountKobo: 1000000, paidAt: day(d, 10) });
for (let d = 6; d <= 9; d += 1) transactions.push({ status: "success", amountKobo: 2000000, paidAt: day(d, 10) });
transactions.push({ status: "success", amountKobo: 500000, paidAt: day(10, 10) });
transactions.push({ status: "success", amountKobo: 3000000, paidAt: day(12, 10) });
transactions.push({ status: "success", amountKobo: 3000000, paidAt: day(13, 10) });

const settlements = [];
for (let d = 1; d <= 5; d += 1) settlements.push({ id: d, status: "success", paidKobo: 1000000, settlementDate: day(d + 1, 9) });
for (let d = 6; d <= 9; d += 1) settlements.push({ id: d, status: "success", paidKobo: 2000000, settlementDate: day(d + 1, 9) });
settlements.push({ id: 10, status: "success", paidKobo: 500000, settlementDate: day(11, 9) });
settlements.push({ id: 99, status: "success", paidKobo: 700000, subaccountCode: "ACCT_x", settlementDate: day(3) });

const ledger = [
  // settlements 6 and 7 credited with their settlement id
  { id: 106, source: "Settlement", sourceId: 6, differenceKobo: 2000000, createdAt: day(7, 9) },
  { id: 107, source: "Settlement", sourceId: 7, differenceKobo: 2000000, createdAt: day(8, 9) },
  // settlements 8 and 9 credited without an id: matched by amount + date
  { id: 108, source: "Settlement", sourceId: null, differenceKobo: 2000000, createdAt: day(9, 10) },
  { id: 109, source: "Settlement", sourceId: null, differenceKobo: 2000000, createdAt: day(10, 8) },
  // payment money landing in the balance
  { id: 112, source: "Transaction", sourceId: 5012, differenceKobo: 3000000, createdAt: day(12, 10) },
];

const transfers = [
  { id: 1, status: "success", reference: `wd_${W1}`, amountKobo: 1500000, transferredAt: day(8, 15) },
  { id: 2, status: "success", reference: "nelson-1", amountKobo: 4000000, transferredAt: day(9, 15) },
  { id: 3, status: "success", reference: "nelson-2", amountKobo: 2500000, transferredAt: day(13, 15) },
  { id: 4, status: "failed", reference: "nelson-3", amountKobo: 9900000, transferredAt: day(13, 16) },
];

test("classifySettlements: ledger credit → stayed in Paystack, otherwise paid to the bank", () => {
  const where = classifySettlements(settlements, ledger);
  for (const id of [1, 2, 3, 4, 5, 10]) assert.equal(where.get(String(id)).destination, "bank", `settlement ${id}`);
  for (const id of [6, 7, 8, 9]) assert.equal(where.get(String(id)).destination, "balance", `settlement ${id}`);
  assert.match(where.get("6").evidence, /ledger 106/);
  assert.match(where.get("8").evidence, /same amount/);
  assert.equal(where.has("99"), false, "subaccount settlements are not the business's");
});

test("buildSettlementTimeline: when bank settlement ran, stopped, and what left in each period", () => {
  const tl = buildSettlementTimeline({ transactions, settlements, transfers, ledger, withdrawals, gapDays: 7 });
  assert.deepEqual(tl.periods.map((p) => p.kind), ["bank", "kept", "bank", "kept"]);
  const [p1, p2, p3, p4] = tl.periods;

  assert.equal(p1.from, day(1, 10));
  assert.equal(p1.payments, 5);
  assert.equal(p1.collected, 50000);
  assert.equal(p1.settledToBank, 50000);
  assert.equal(p1.settledToBankCount, 5);
  assert.equal(p1.lastSettlementAt, day(6, 9));

  assert.equal(p2.from, day(6, 10));
  assert.equal(p2.collected, 80000);
  assert.equal(p2.settledToBank, 0);
  assert.equal(p2.settledToBalance, 80000);
  assert.equal(p2.toOrganizers, 15000);
  assert.equal(p2.toOwner, 40000);
  assert.equal(p2.ownerTotal, 40000);

  assert.equal(p3.from, day(10, 10));
  assert.equal(p3.settledToBank, 5000);
  assert.equal(p3.ownerTotal, 5000);

  assert.equal(p4.from, day(12, 10));
  assert.equal(p4.to, null);
  assert.equal(p4.collected, 60000);
  assert.equal(p4.toOwner, 25000, "failed transfer is not counted");

  assert.equal(tl.currentMode, "kept");
  assert.equal(tl.totals.settledToBank, 55000);
  assert.equal(tl.totals.settledToBalance, 80000);
  assert.equal(tl.totals.toOwner, 65000);
  assert.equal(tl.totals.ownerTotal, 120000);
  assert.deepEqual(tl.bankAfterSwitch, { count: 1, amount: 5000 });

  const m = Object.fromEntries(tl.milestones.map((x) => [x.key, x]));
  assert.equal(m.firstBankSettlement.date, day(2, 9));
  assert.equal(m.lastBankSettlement.date, day(11, 9));
  assert.equal(m.keptSince.date, day(12, 10));
  assert.equal(m.firstBalanceSettlement.date, day(7, 9));
  assert.equal(m.firstBalanceCredit.date, day(7, 9));
  assert.equal(m.firstOrganizerTransfer.date, day(8, 15));
  assert.equal(m.firstOwnerTransfer.date, day(9, 15));
  assert.equal(tl.settlements.length, 10);
});

test("settlements that stayed in Paystack are not counted as the owner's", () => {
  const settlementDestinations = classifySettlements(settlements, ledger);
  const audit = buildMoneyOutAudit({ transfers, settlements, ledger, withdrawals, settlementDestinations });
  assert.equal(audit.shownAsOwner.settlements, 55000);
  assert.equal(audit.shownAsOwner.settlementsIntoBalance, 80000);
  assert.equal(audit.shownAsOwner.transfers, 65000);
  assert.equal(audit.shownAsOwner.total, 120000);

  const r = buildRevenueBreakdown({ transactions, settlements, transfers, withdrawals, settlementDestinations });
  assert.equal(r.headline.settledToOwner, 55000);
  assert.equal(r.headline.linkedToOwner, 120000);
  assert.equal(r.settlements.intoBalance, 80000);
  assert.equal(r.settlements.intoBalanceCount, 4);

  // Without the ledger evidence every settlement is still treated as paid out.
  const old = buildMoneyOutAudit({ transfers, settlements, ledger: [], withdrawals });
  assert.equal(old.shownAsOwner.settlements, 135000);
});
