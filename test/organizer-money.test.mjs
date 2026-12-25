import test from "node:test";
import assert from "node:assert/strict";
import { summarizeOrganizerMoney, walletEntryKind } from "../src/services/organizerMoney.service.js";

test("made − held − withdrawn − processing = wallet balance, to the kobo", () => {
  const r = summarizeOrganizerMoney({
    ticketEarnings: 100000.1,
    walletEntries: [
      { type: "DEBIT", amount: 1500.05, reference: "AFF-TCT-1" },          // affiliate cut
      { type: "CREDIT", amount: 250, reference: "COMM-TCT-9" },            // commission earned
      { type: "DEBIT", amount: 5000, reference: "CANCEL-ev1" },            // held for refunds
      { type: "DEBIT", amount: 20000, reference: "WD-HOLD-w1" },           // withdrawal entries are ignored…
      { type: "CREDIT", amount: 9999, reference: "WD-TRANSFER-FAIL-w3" },  // …the Withdrawal records count instead
    ],
    withdrawals: [
      { status: "SUCCESS", amount: 20000, netAmount: 19950, transferFee: 50, paystackReference: "wd_1" },
      { status: "APPROVED", amount: 10000 },                                // manual payout, no reference
      { status: "PROCESSING", amount: 3000, paystackReference: "wd_2" },
      { status: "FAILED", amount: 9999, paystackReference: "wd_3" },        // refunded: not counted
      { status: "APPROVED", amount: 700, paystackReference: "wd_4" },       // waiting on Paystack
    ],
    walletBalance: 59350.05,
  });
  assert.equal(r.made, 98750.05);
  assert.equal(r.withdrawn, 30000);
  assert.equal(r.withdrawnToBank, 29950);
  assert.equal(r.withdrawalCount, 2);
  assert.equal(r.manualWithdrawalCount, 1);
  assert.equal(r.processing, 3700);
  assert.equal(r.processingCount, 2);
  assert.equal(r.heldForRefunds, 5000);
  assert.equal(r.expectedLeft, 60050.05);
  assert.equal(r.addsUp, false);                 // wallet is 700 short of the records
  assert.equal(r.difference, -700);
});

test("adds up exactly when the wallet matches the records", () => {
  const r = summarizeOrganizerMoney({ ticketEarnings: 5000, withdrawals: [{ status: "PAID", amount: 2000, paystackReference: "x" }], walletBalance: 3000 });
  assert.equal(r.addsUp, true);
  assert.equal(r.difference, 0);
  assert.equal(r.left, 3000);
});

test("organizer with no wallet yet: left is 0 and flagged", () => {
  const r = summarizeOrganizerMoney({ ticketEarnings: 0, walletBalance: null });
  assert.equal(r.hasWallet, false);
  assert.equal(r.left, 0);
  assert.equal(r.addsUp, true);
});

test("wallet entry kinds", () => {
  assert.equal(walletEntryKind({ type: "DEBIT", reference: "WD-HOLD-1" }), null);
  assert.equal(walletEntryKind({ type: "DEBIT", reference: "CANCEL-1" }), "heldForRefunds");
  assert.equal(walletEntryKind({ type: "DEBIT", reference: "AFF-x" }), "affiliateCuts");
  assert.equal(walletEntryKind({ type: "CREDIT", reference: "AFF-x-IN" }), "commissionsEarned");
});
