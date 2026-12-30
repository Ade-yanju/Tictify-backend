import test from "node:test";
import assert from "node:assert/strict";
import { advertRevenueReport, bucketOf, lagosDay, monthOf } from "../src/services/advertRevenue.service.js";

const b = (over) => ({
  reference: over.reference, status: "ENDED", audience: "organizer",
  plan: { key: "basic", name: "Basic", price: 75000 }, contact: { company: "Co" },
  payment: { amountKobo: 7500000, currency: "NGN", channel: "card", transactionId: "1" },
  paidAt: new Date("2026-11-10T10:00:00Z"), refund: { status: "" }, impressions: 1000, clicks: 20, ...over,
});

const bookings = [
  b({ reference: "TFAD-1" }), // earned 75k, Nov
  b({ reference: "TFAD-2", status: "APPROVED", audience: "business", plan: { key: "growth", name: "Growth", price: 100000 }, payment: { amountKobo: 10000000, currency: "NGN", channel: "bank_transfer" }, paidAt: new Date("2026-12-02T09:00:00Z") }),
  b({ reference: "TFAD-3", status: "PAID", paidAt: new Date("2026-12-05T09:00:00Z") }), // awaiting review
  b({ reference: "TFAD-4", status: "REJECTED", refund: { status: "processed" }, paidAt: new Date("2026-12-06T09:00:00Z") }),
  b({ reference: "TFAD-5", status: "REJECTED", refund: { status: "pending" }, paidAt: new Date("2026-12-07T09:00:00Z") }),
  b({ reference: "TFAD-6", status: "REJECTED", refund: { status: "failed" }, paidAt: new Date("2026-12-08T09:00:00Z") }),
  b({ reference: "TFAD-7", status: "UNDERPAID", payment: { amountKobo: 5000000, currency: "NGN", channel: "card" }, paidAt: null, updatedAt: new Date("2026-12-09T09:00:00Z") }),
  b({ reference: "TFAD-8", status: "PENDING_PAYMENT", payment: { amountKobo: 0 }, paidAt: null }), // not money
];

test("buckets by status and refund", () => {
  assert.deepEqual(bookings.map(bucketOf), ["earned", "earned", "awaitingReview", "refunded", "refundInProgress", "rejectedNotRefunded", "shortPayments", null]);
});

test("totals come from what Paystack confirmed, and refunds come off", () => {
  const r = advertRevenueReport(bookings);
  // received: 75k x5 (1,3,4,5,6) + 100k + 50k = 525k
  assert.equal(r.totals.received, 525000);
  assert.equal(r.totals.refunded, 75000);
  assert.equal(r.totals.refundInProgress, 75000);
  assert.equal(r.totals.kept, 375000);
  assert.equal(r.totals.bookings, 7);
  assert.equal(r.totals.partsAddUp, true);
  assert.deepEqual(r.buckets.earned, { amount: 175000, count: 2 });
  assert.deepEqual(r.buckets.shortPayments, { amount: 50000, count: 1 });
  assert.equal(r.bookings.length, 7);
  assert.equal(r.bookings[0].reference, "TFAD-7"); // newest first
  assert.equal(r.bookings[0].paidAtFromPaystack, false);
  assert.deepEqual(r.byMonth.map((m) => [m.month, m.received, m.refunded, m.kept]), [["2026-11", 75000, 0, 75000], ["2026-12", 450000, 150000, 300000]]);
  assert.deepEqual(r.byAudience.business, { kept: 100000, count: 1 });
  assert.equal(r.earnedPerformance.impressions, 2000);
  assert.equal(r.earnedPerformance.clickRate, 2);
  assert.equal(r.earnedPerformance.revenuePer1000Views, 87500); // 175k / 2000 views x 1000
});

test("date range uses Lagos days, end day included", () => {
  const r = advertRevenueReport(bookings, { from: lagosDay("2026-12-01"), to: lagosDay("2026-12-05", true) });
  assert.deepEqual(r.bookings.map((x) => x.reference).sort(), ["TFAD-2", "TFAD-3"]);
  assert.equal(lagosDay("2026-13-40"), null);
  assert.equal(lagosDay("junk"), null);
  assert.equal(monthOf(new Date("2026-11-30T23:30:00Z")), "2026-12"); // already December in Lagos
});
