import { test } from "node:test";
import assert from "node:assert/strict";
import { buildRevenueBreakdown } from "../src/services/paystackRevenue.service.js";
import {
  isManualPayout, isPaidOut, payoutChannel, withdrawalDisplayStatus,
} from "../src/utils/withdrawalStatus.js";
import { computeFees } from "../src/utils/paymentFees.js";

test("manual payouts: APPROVED with no Paystack reference is paid, not processing", () => {
  const manual = { status: "APPROVED" };
  const inFlight = { status: "APPROVED", paystackReference: "wd_abc" };
  assert.equal(isManualPayout(manual), true);
  assert.equal(isPaidOut(manual), true);
  assert.equal(withdrawalDisplayStatus(manual), "SUCCESS");
  assert.equal(payoutChannel(manual), "MANUAL");

  assert.equal(isManualPayout(inFlight), false);
  assert.equal(isPaidOut(inFlight), false);
  assert.equal(withdrawalDisplayStatus(inFlight), "PROCESSING");
  assert.equal(payoutChannel(inFlight), "PAYSTACK");

  assert.equal(withdrawalDisplayStatus({ status: "PAID", paystackReference: "x" }), "SUCCESS");
  assert.equal(isPaidOut({ status: "SUCCESS", paystackReference: "x" }), true);
  assert.equal(isPaidOut({ status: "FAILED", paystackReference: "x" }), false);
  assert.equal(isPaidOut({ status: "PENDING" }), false);
  assert.equal(isManualPayout({ status: "APPROVED", paystackReference: "  " }), true, "blank reference is no reference");
});

const FROM = "2025-12-31T23:00:00.000Z";
const TO = "2026-12-23T22:59:59.999Z";

test("revenue: parts add up exactly to what Paystack collected", () => {
  // Direct order: ₦5,000 subtotal → guest paid ₦5,327 (ticket 5,000 + Tictify 150 + processing 177)
  const fees = computeFees(5000);
  const direct = { reference: "T1", organizerAmount: 5000, platformFee: fees.platformFee, processingFee: fees.processingFee, paymentType: "DIRECT_TICKET" };
  // Installment plan: subtotal 10,000 + Tictify 250 = 10,250 principal, two parts
  const plan = { _id: "P1", status: "PAID", ticketSubtotal: 10000, platformFee: 250 };
  const inst1 = { reference: "I1", installmentPlan: "P1", paymentType: "INSTALLMENT", processingFee: 100, platformFee: 250 };
  const inst2 = { reference: "I2", installmentPlan: "P1", paymentType: "INSTALLMENT", processingFee: 90.5 };
  // An unfinished plan: its deposit is held, not revenue yet
  const openPlan = { _id: "P2", status: "PARTIALLY_PAID", ticketSubtotal: 20000, platformFee: 450 };
  const inst3 = { reference: "I3", installmentPlan: "P2", paymentType: "INSTALLMENT", processingFee: 60 };

  const transactions = [
    { reference: "T1", status: "success", currency: "NGN", amountKobo: 532700, feesKobo: 17990 },
    { reference: "I1", status: "success", currency: "NGN", amountKobo: 525000, feesKobo: 8875 },   // 5,150 principal + 100
    { reference: "I2", status: "success", currency: "NGN", amountKobo: 519050, feesKobo: 8786 },   // 5,100 principal + 90.50
    { reference: "I3", status: "success", currency: "NGN", amountKobo: 406000, feesKobo: 6090 },   // 4,000 principal + 60
    { reference: "AFF-1", status: "success", currency: "NGN", amountKobo: 100000, feesKobo: 1500 }, // ₦1,000 membership
    { reference: "MYSTERY", status: "success", currency: "NGN", amountKobo: 250001, feesKobo: 3750 },
    { reference: "USD-1", status: "success", currency: "USD", amountKobo: 999900, feesKobo: 0 },
  ];

  const r = buildRevenueBreakdown({
    transactions,
    paymentsByRef: new Map([direct, inst1, inst2, inst3].map((p) => [p.reference, p])),
    plansById: new Map([[plan._id, plan], [openPlan._id, openPlan]]),
    signupsByRef: new Map([["AFF-1", { reference: "AFF-1" }]]),
    from: FROM, to: TO,
  });

  assert.equal(r.headline.totalCollected, 23327.51);  // NGN only, to the kobo
  assert.equal(r.headline.paystackFees, 469.91);
  assert.equal(r.headline.ticketRevenue, 15000);      // 5,000 direct + 10,000 completed plan
  assert.equal(r.headline.tictifyFees, 400);          // 150 direct + 250 plan (counted once)
  assert.equal(r.collected.parts.processingFeesCharged, 427.5); // 177 + 100 + 90.50 + 60
  assert.equal(r.collected.parts.installmentDepositsHeld, 4000);
  assert.equal(r.collected.parts.affiliateMemberships, 1000);
  assert.equal(r.collected.parts.unmatched, 2500.01);
  assert.equal(r.collected.parts.differenceVsRecords, 0);
  assert.equal(r.collected.partsAddUp, true);
  assert.equal(r.collected.completedInstallmentPlans, 1);
  assert.equal(r.collected.installmentPlansHeld, 1);
  assert.equal(r.collected.unmatchedPayments[0].reference, "MYSTERY");
  assert.equal(r.collected.otherCurrencyPayments, 1);
  // processing charged on ticket payments minus Paystack's real fee on them
  assert.equal(r.paystackFees.onTicketPayments, 417.41);
  assert.equal(r.paystackFees.processingFeeMargin, 10.09);
});

test("revenue: a Tictify record that disagrees with Paystack shows as a difference, never hidden", () => {
  const r = buildRevenueBreakdown({
    transactions: [{ reference: "T9", status: "success", amountKobo: 532800, feesKobo: 0 }],
    paymentsByRef: new Map([["T9", { reference: "T9", organizerAmount: 5000, platformFee: 150, processingFee: 177 }]]),
  });
  assert.equal(r.collected.parts.differenceVsRecords, 1);
  assert.equal(r.collected.partsAddUp, true);
});

test("paid to organizers: Paystack and manual payouts both counted, in range, to the bank amount", () => {
  const ada = { name: "Ada", email: "ada@example.com" };
  const withdrawals = [
    // Paystack payout, succeeded
    { _id: "w1", status: "SUCCESS", paystackReference: "wd_1", amount: 25000, transferFee: 100, netAmount: 24900, paidAt: "2026-03-01T10:00:00Z", organizer: ada },
    // manual payout (legacy APPROVED, no reference)
    { _id: "w2", status: "APPROVED", amount: 10000, transferFee: 0, approvedAt: "2026-02-10T09:00:00Z", organizer: ada, bankDetails: { bankName: "Moniepoint", accountNumber: "0123456789" } },
    // manual payout recorded as PAID with no reference
    { _id: "w3", status: "PAID", amount: 5000.5, transferFee: 0, netAmount: 5000.5, paidAt: "2026-04-01T09:00:00Z", organizer: ada },
    // before the range — not counted
    { _id: "w4", status: "APPROVED", amount: 99999, approvedAt: "2025-11-01T09:00:00Z", organizer: ada },
    // still in flight with Paystack
    { _id: "w5", status: "APPROVED", paystackReference: "wd_5", amount: 7000, netAmount: 6900, createdAt: "2026-12-22T09:00:00Z", organizer: ada },
    // failed — never counted as paid
    { _id: "w6", status: "FAILED", paystackReference: "wd_6", amount: 3000, paidAt: "2026-05-01T09:00:00Z", organizer: ada },
  ];
  const r = buildRevenueBreakdown({ withdrawals, from: FROM, to: TO });
  assert.equal(r.headline.paidToOrganizers, 39900.5);
  assert.equal(r.withdrawals.paidCount, 3);
  assert.deepEqual(
    { ...r.withdrawals.viaPaystack },
    { count: 1, amountToBank: 24900, walletDebited: 25000, fees: 100 },
  );
  assert.equal(r.withdrawals.manual.count, 2);
  assert.equal(r.withdrawals.manual.amountToBank, 15000.5);
  assert.equal(r.withdrawals.manual.items[0].id, "w3"); // newest first
  assert.equal(r.withdrawals.manual.items[1].accountLast4, "6789");
  assert.equal(r.withdrawals.inFlight.count, 1);
  assert.equal(r.withdrawals.inFlight.amountToBank, 6900);
});

test("settlements: main-account settlements go to the owner, split by status", () => {
  const settlements = [
    { id: 1, status: "success", currency: "NGN", paidKobo: 12345678, feesKobo: 5000 },
    { id: 2, status: "success", currency: "NGN", paidKobo: 22, feesKobo: 0 },
    { id: 3, status: "pending", currency: "NGN", paidKobo: 50000 },
    { id: 4, status: "failed", currency: "NGN", paidKobo: 70000 },
    { id: 5, status: "success", currency: "NGN", paidKobo: 999, subaccountCode: "ACCT_x" },
  ];
  const r = buildRevenueBreakdown({ settlements, settlementOwner: "Nelson", settlementAccount: "Moniepoint" });
  assert.equal(r.headline.settledToOwner, 123457);
  assert.equal(r.settlements.settledCount, 2);
  assert.equal(r.settlements.pending, 500);
  assert.equal(r.settlements.failed, 700);
  assert.equal(r.settlements.fees, 50);
  assert.equal(r.settlements.toSubaccountsCount, 1);
  assert.equal(r.settlements.owner, "Nelson");
  assert.equal(r.settlements.account, "Moniepoint");
});

test("money linked to Nelson: auto-settlements and balance transfers are kept apart", () => {
  const WD = "65a1f0c2b3d4e5f6a7b8c9d0";
  const withdrawals = [
    { _id: WD, status: "SUCCESS", paystackReference: `wd_${WD}`, amount: 25000, netAmount: 24900, paidAt: "2026-03-01T10:00:00Z", organizer: { name: "Ada" } },
  ];
  const settlements = [
    { id: 1, status: "success", currency: "NGN", paidKobo: 10000050 },  // ₦100,000.50 auto-settled
    { id: 2, status: "pending", currency: "NGN", paidKobo: 200000 },
  ];
  const transfers = [
    // organizer payout (retry reference) — not Nelson's
    { id: 10, reference: `wd_${WD}_lq1x9`, status: "success", currency: "NGN", amountKobo: 2490000, feeKobo: 5000 },
    // transfers someone started from the balance
    { id: 11, reference: "manual-a", status: "success", currency: "NGN", amountKobo: 5000025, feeKobo: 5000, recipientName: "NELSON A.", bankName: "Moniepoint MFB", accountLast4: "4410" },
    { id: 12, reference: "manual-b", status: "success", currency: "NGN", amountKobo: 1000000, feeKobo: 2500, recipientName: "NELSON A.", bankName: "Moniepoint MFB", accountLast4: "4410" },
    { id: 13, reference: "manual-c", status: "success", currency: "NGN", amountKobo: 300000, feeKobo: 1000, recipientName: "OTHER PERSON", bankName: "GTBank", accountLast4: "0001" },
    { id: 14, reference: "manual-d", status: "failed", currency: "NGN", amountKobo: 700000 },
    { id: 15, reference: "manual-e", status: "pending", currency: "NGN", amountKobo: 400000 },
  ];
  const r = buildRevenueBreakdown({ withdrawals, settlements, transfers, availableBalance: 12345.67, from: FROM, to: TO });

  // type 1 — straight to the settlement account, no transfer
  assert.equal(r.owner.autoSettled.amount, 100000.5);
  assert.equal(r.owner.autoSettled.count, 1);
  assert.equal(r.owner.autoSettled.pending, 2000);
  // type 2 — left the balance by a transfer someone started
  assert.equal(r.owner.fromBalance.amount, 63000.25);
  assert.equal(r.owner.fromBalance.count, 3);
  assert.equal(r.owner.fromBalance.fees, 85);
  assert.equal(r.owner.fromBalance.failed, 7000);
  assert.equal(r.owner.fromBalance.pending, 4000);
  assert.deepEqual(r.owner.fromBalance.recipients[0], { recipient: "NELSON A. · Moniepoint MFB · ····4410", count: 2, amount: 60000.25 });
  assert.equal(r.owner.fromBalance.recipients[1].recipient, "OTHER PERSON · GTBank · ····0001");
  // kept separate, then totalled
  assert.equal(r.owner.total, 163000.75);
  assert.equal(r.headline.linkedToOwner, 163000.75);
  assert.equal(r.owner.stillInBalance, 12345.67);
  assert.equal(r.owner.organizerTransfersPaid, 24900);
});

test("evidence: every figure's records add up to exactly that figure", async () => {
  const fees = computeFees(5000);
  const plan = { _id: "P1", status: "PAID", ticketSubtotal: 10000, platformFee: 250 };
  const r = buildRevenueBreakdown({
    transactions: [
      { reference: "T1", status: "success", amountKobo: 532700, feesKobo: 17990, paidAt: "2026-02-01T10:00:00Z" },
      { reference: "I1", status: "success", amountKobo: 525000, feesKobo: 8875, paidAt: "2026-02-02T10:00:00Z" },
      { reference: "I2", status: "success", amountKobo: 519050, feesKobo: 8786, paidAt: "2026-02-03T10:00:00Z" },
      { reference: "X", status: "success", amountKobo: 1, feesKobo: 0, paidAt: "2026-02-04T10:00:00Z" },
    ],
    paymentsByRef: new Map([
      ["T1", { reference: "T1", organizerAmount: 5000, platformFee: fees.platformFee, processingFee: fees.processingFee }],
      ["I1", { reference: "I1", installmentPlan: "P1", paymentType: "INSTALLMENT", processingFee: 100 }],
      ["I2", { reference: "I2", installmentPlan: "P1", paymentType: "INSTALLMENT", processingFee: 90.5 }],
    ]),
    plansById: new Map([["P1", plan]]),
    settlements: [
      { id: 7, status: "success", paidKobo: 100050, settlementDate: "2026-02-05T00:00:00Z" },
      { id: 8, status: "pending", paidKobo: 999, settlementDate: "2026-02-06T00:00:00Z" },
    ],
    transfers: [{ id: 9, reference: "m1", status: "success", amountKobo: 250025, feeKobo: 1000 }, { id: 10, reference: "m2", status: "failed", amountKobo: 5 }],
    withdrawals: [{ _id: "w1", status: "APPROVED", amount: 10000, approvedAt: "2026-02-10T09:00:00Z" }],
  });
  const e = r.evidence;
  assert.equal(e.collected.count, 4);
  assert.equal(e.collected.totals.amount, r.headline.totalCollected);
  assert.equal(e.collected.totals.paystackFee, r.headline.paystackFees);
  assert.equal(e.collected.totals.tictifyFee, r.headline.tictifyFees);
  assert.equal(e.collected.totals.ticketRevenue, r.headline.ticketRevenue);
  // the plan's revenue sits on its final payment only
  const i2 = e.collected.rows.find((row) => row.reference === "I2");
  const i1 = e.collected.rows.find((row) => row.reference === "I1");
  assert.equal(i2.ticketRevenue, 10000);
  assert.equal(i2.tictifyFee, 250);
  assert.equal(i1.ticketRevenue, 0);
  assert.equal(e.collected.rows.find((row) => row.reference === "X").kind, "Not matched to a Tictify record");

  assert.equal(e.autoSettled.totals.amount, r.owner.autoSettled.amount);
  assert.equal(e.autoSettled.rows.length, 2);           // pending is listed…
  assert.equal(e.autoSettled.count, 1);                 // …but not counted
  assert.equal(e.fromBalance.totals.amount, r.owner.fromBalance.amount);
  assert.equal(e.fromBalance.rows.find((row) => row.reference === "m2").counted, false);
  assert.equal(e.paidToOrganizers.totals.amount, r.headline.paidToOrganizers);
  assert.equal(e.paidToOrganizers.rows[0].channel, "Manual (outside Paystack)");
  // newest first
  assert.equal(e.collected.rows[0].reference, "X");
});

test("ledger: grouped by Paystack's own labels and chained from Paystack's running balance", async () => {
  const { summarizeLedger } = await import("../src/services/paystackRevenue.service.js");
  const entries = [
    // Paystack lists newest first; amounts in kobo
    { id: 4, createdAt: "2026-02-04T10:00:00Z", source: "Transfer", differenceKobo: -250025, balanceKobo: 150000 },
    { id: 3, createdAt: "2026-02-03T10:00:00Z", source: "Topup", differenceKobo: 300000, balanceKobo: 400025 },
    { id: 2, createdAt: "2026-02-02T10:00:00Z", source: "Settlement", differenceKobo: -514710, balanceKobo: 100025 },
    { id: 1, createdAt: "2026-02-01T10:00:00Z", source: "Transaction", differenceKobo: 514710, balanceKobo: 614735 },
  ];
  const l = summarizeLedger(entries);
  assert.equal(l.opening, 1000.25);
  assert.equal(l.closing, 1500);
  assert.equal(l.totalIn, 8147.1);
  assert.equal(l.totalOut, 7647.35);
  assert.equal(l.addsUp, true);
  assert.equal(l.chainBreaks, 0);
  assert.deepEqual(l.categories.find((g) => g.label === "Topup"), { label: "Topup", in: 3000, inCount: 1, out: 0, outCount: 0 });
  assert.equal(l.rows[0].ledgerId, 4);
  // a gap in Paystack's chain is reported, never smoothed over
  const broken = summarizeLedger([{ ...entries[0], balanceKobo: 150001 }, ...entries.slice(1)]);
  assert.equal(broken.chainBreaks, 1);
});
