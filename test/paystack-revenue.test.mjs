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
