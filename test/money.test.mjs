import { test } from "node:test";
import assert from "node:assert/strict";
import { computeFees } from "../src/controllers/payment.controller.js";
import { transferFee } from "../src/services/paystack.service.js";

test("computeFees: ₦5,000 ticket → guest pays 5,327, organizer gets 5,000", () => {
  const f = computeFees(5000);
  assert.equal(f.platformFee, 150);      // ₦50 + 2%
  assert.equal(f.processingFee, 177);    // 1.5% of 5,150 + 100
  assert.equal(f.total, 5327);
});

test("computeFees: under ₦2,500 waives the ₦100 processing flat fee", () => {
  const f = computeFees(1000);
  assert.equal(f.platformFee, 70);
  assert.equal(f.processingFee, 16);     // 1.5% of 1,070, no +100
  assert.equal(f.total, 1086);
});

test("computeFees: processing fee caps at ₦2,000", () => {
  const f = computeFees(1_000_000);
  assert.equal(f.processingFee, 2000);
});

test("withdrawal fee: flat ₦100 (₦50 stamp duty + ₦50 platform)", () => {
  assert.equal(transferFee(500), 100);
  assert.equal(transferFee(25000), 100);
  assert.equal(transferFee(5000000), 100);
  // the user's own example: withdraw 25,000 → bank gets 24,900
  assert.equal(25000 - transferFee(25000), 24900);
});

test("order fees: 3 × ₦5,000 in one order is cheaper than 3 separate orders", () => {
  const oneOrder = computeFees(15000).total - 15000;
  const threeOrders = 3 * (computeFees(5000).total - 5000);
  assert.ok(oneOrder < threeOrders);
});

test("Paystack transfer charge bands — sweep must budget these correctly", async () => {
  /* What Paystack deducts from the balance for one transfer: its fee band
     (₦10 up to ₦5,000 · ₦25 up to ₦50,000 · ₦50 above) plus ₦50 stamp duty
     on transfers of ₦10,000 or more. The payout sweep only sends a transfer
     when the settled balance covers amount + this charge. */
  const { paystackTransferCharge } = await import("../src/services/paystack.service.js");
  assert.equal(paystackTransferCharge(5000), 10);   // ≤ ₦5,000, no stamp duty
  assert.equal(paystackTransferCharge(9999), 25);   // ₦5,001–₦50,000, under ₦10,000
  assert.equal(paystackTransferCharge(10000), 75);  // stamp duty starts at ₦10,000
  assert.equal(paystackTransferCharge(24900), 75);
  assert.equal(paystackTransferCharge(50000), 75);
  assert.equal(paystackTransferCharge(50001), 100); // > ₦50,000
});
