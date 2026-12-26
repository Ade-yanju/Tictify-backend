import test from "node:test";
import assert from "node:assert/strict";
import { summarizeOrganizerMoney, walletEntryKind, paymentShare } from "../src/services/organizerMoney.service.js";

const id = (n) => n.toString(16).padStart(24, "0");
const strip = ({ _classified, ...s }) => s;

test("the reported row — made ₦316k, wallet ₦116k: a manual copy of a Paystack payout is not counted twice", () => {
  const r = summarizeOrganizerMoney({
    ticketEarnings: 316000,
    withdrawals: [
      { _id: id(1), status: "APPROVED", amount: 200000, createdAt: "2026-03-01T10:00:00Z" },                                 // old approval, no evidence
      { _id: id(2), status: "SUCCESS", amount: 200000, paystackReference: `wd_${id(2)}`, createdAt: "2026-03-04T10:00:00Z" }, // paid through Paystack
    ],
    withdrawalLedger: [{ type: "DEBIT", reference: `WD-HOLD-${id(2)}` }],
    walletBalance: 116000,
  });
  assert.equal(r.withdrawn, 200000);
  assert.equal(r.notCounted, 200000);
  assert.equal(r._classified[0].evidence, "duplicate");
  assert.equal(r.addsUp, true);
  assert.equal(r.overWithdrawn, false);
});

test("the reported row — an old approval marked paid but unaffordable is held back, never counted above earnings", () => {
  const r = strip(summarizeOrganizerMoney({
    ticketEarnings: 316000,
    withdrawals: [
      { _id: id(1), status: "SUCCESS", amount: 200000, paystackReference: "wd_x", createdAt: "2026-02-01T10:00:00Z" },
      { _id: id(2), status: "PAID", amount: 200000, paidAt: "2026-05-01T10:00:00Z" },  // no wallet record, different time
    ],
    walletBalance: 116000,
  }));
  assert.equal(r.withdrawn, 200000);
  assert.ok(r.withdrawn <= r.made);
  assert.equal(r.notCounted, 200000);
  assert.equal(r.addsUp, true);
});

test("live case — two manual ₦200k payouts, both with database evidence, made ₦316k, wallet ₦116k", () => {
  const r = summarizeOrganizerMoney({
    ticketEarnings: 316000,
    withdrawals: [
      { _id: id(1), status: "APPROVED", amount: 200000, netAmount: 199900, transferFee: 100, createdAt: "2026-02-10T10:00:00Z" },
      { _id: id(2), status: "SUCCESS", amount: 200000, netAmount: 200000, transferFee: 0, paidAt: "2026-04-02T10:00:00Z" },
    ],
    withdrawalLedger: [
      { type: "DEBIT", reference: `WD-HOLD-${id(1)}` },
      { type: "DEBIT", reference: `WD-HOLD-${id(2)}` },
    ],
    walletBalance: 116000,
  });
  assert.equal(r.withdrawn, 200000);          // never more than made
  assert.ok(r.withdrawn <= r.made);
  assert.equal(r.notCounted, 200000);
  assert.equal(r.overWithdrawn, false);       // not a "sales missing" case — nothing was paid through Paystack
  assert.equal(r.addsUp, true);
  const held = r._classified.find((c) => c.counted === "review");
  assert.equal(held.w._id, id(2));            // newest of equal evidence is held back
  assert.equal(held.heldBackEvidence, "walletDebited");
});

test("a refund under any WD-…-<id> name cancels the wallet deduction", () => {
  const r = summarizeOrganizerMoney({
    ticketEarnings: 50000,
    withdrawals: [{ _id: id(7), status: "APPROVED", amount: 20000 }],
    withdrawalLedger: [{ type: "DEBIT", reference: `WD-HOLD-${id(7)}` }, { type: "CREDIT", reference: `WD-REVERSAL-${id(7)}` }],
    walletBalance: 50000,
  });
  assert.equal(r._classified[0].counted, "review");
  assert.equal(r.withdrawn, 0);
  assert.equal(r.addsUp, true);
});

test("manual payouts count only with evidence", () => {
  const r = summarizeOrganizerMoney({
    ticketEarnings: 100000,
    withdrawals: [
      { _id: id(1), status: "APPROVED", amount: 10000 },                              // no evidence → review
      { _id: id(2), status: "APPROVED", amount: 20000 },                              // wallet debited → counted
      { _id: id(3), status: "SUCCESS", amount: 5000, recordedManually: true },        // recorded by admin → counted
      { _id: id(4), status: "APPROVED", amount: 7000 },                               // debited then refunded → review
      { _id: id(5), status: "PROCESSING", amount: 3000, paystackReference: "wd_5" },  // in flight
      { _id: id(6), status: "FAILED", amount: 9999, paystackReference: "wd_6" },      // not money
    ],
    withdrawalLedger: [
      { type: "DEBIT", reference: `WD-HOLD-${id(2)}` },
      { type: "DEBIT", reference: `WD-HOLD-${id(4)}` }, { type: "CREDIT", reference: `WD-ADMIN-REFUND-${id(4)}` },
    ],
    walletBalance: 72000,
  });
  const by = Object.fromEntries(r._classified.map((c) => [c.w._id, c.counted]));
  assert.deepEqual(by, { [id(1)]: "review", [id(2)]: "withdrawn", [id(3)]: "withdrawn", [id(4)]: "review", [id(5)]: "processing", [id(6)]: "none" });
  assert.equal(r.withdrawn, 25000);
  assert.equal(r.processing, 3000);
  assert.equal(r.expectedLeft, 72000);
  assert.equal(r.addsUp, true);
});

test("strong evidence is never hidden: if Paystack-confirmed payouts exceed earnings it is flagged", () => {
  const r = summarizeOrganizerMoney({ ticketEarnings: 1000, withdrawals: [{ _id: id(1), status: "SUCCESS", amount: 5000, paystackReference: "wd_1" }], walletBalance: 0 });
  assert.equal(r.withdrawn, 5000);
  assert.equal(r.overWithdrawn, true);
});

test("made − held − withdrawn − processing = wallet, with commissions, affiliate cuts and refund holds", () => {
  const r = summarizeOrganizerMoney({
    ticketEarnings: 100000.1,
    walletEntries: [
      { type: "DEBIT", amount: 1500.05, reference: "AFF-TCT-1" },
      { type: "CREDIT", amount: 250, reference: "COMM-TCT-9" },
      { type: "DEBIT", amount: 5000, reference: "CANCEL-ev1" },
      { type: "DEBIT", amount: 20000, reference: "WD-HOLD-w1" },  // withdrawal ledger rows are not earnings
    ],
    withdrawals: [{ _id: id(1), status: "SUCCESS", amount: 20000, netAmount: 19950, transferFee: 50, paystackReference: "wd_1" }],
    walletBalance: 73750.05,
  });
  assert.equal(r.made, 98750.05);
  assert.equal(r.withdrawnToBank, 19950);
  assert.equal(r.addsUp, true);
});

test("older payments without organizerAmount get their share rebuilt", () => {
  assert.equal(paymentShare({ amount: 5302.5, platformFee: 150, processingFee: 152.5 }), 5000);
  assert.equal(paymentShare({ amount: 5302.5, organizerAmount: 5000 }), 5000);
  assert.equal(paymentShare({ amount: 0 }), 0);
});

test("wallet entry kinds", () => {
  assert.equal(walletEntryKind({ type: "DEBIT", reference: "WD-HOLD-1" }), null);
  assert.equal(walletEntryKind({ type: "DEBIT", reference: "CANCEL-1" }), "heldForRefunds");
  assert.equal(walletEntryKind({ type: "DEBIT", reference: "AFF-x" }), "affiliateCuts");
  assert.equal(walletEntryKind({ type: "CREDIT", reference: "AFF-x-IN" }), "commissionsEarned");
});
