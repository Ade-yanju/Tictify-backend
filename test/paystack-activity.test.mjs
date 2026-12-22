import { test } from "node:test";
import assert from "node:assert/strict";
import { toKobo, koboToNaira } from "../src/services/paystack.service.js";
import { isoDate, matchWithdrawal, summarizeTransfers } from "../src/controllers/admin.paystack.controller.js";

const WD_ID = "65a1f0c2b3d4e5f6a7b8c9d0";
const withdrawal = { _id: WD_ID, paystackReference: `wd_${WD_ID}_lq1x9`, organizer: { name: "Ada" } };
const byReference = new Map([
  [`wd_${WD_ID}`, withdrawal],
  [`wd_${WD_ID}_lq1x9`, withdrawal],
  [WD_ID, withdrawal],
]);

test("kobo → naira is exact, no float drift", () => {
  assert.equal(koboToNaira(123456), 1234.56);
  assert.equal(koboToNaira("10"), 0.1);
  assert.equal(toKobo(undefined), 0);
  assert.equal(toKobo("abc"), 0);
  // 0.1 + 0.2 in naira would drift; summing kobo does not.
  assert.equal(koboToNaira(toKobo(10) + toKobo(20)), 0.3);
});

test("date filters cover whole Lagos days (UTC+1)", () => {
  assert.equal(isoDate("2026-12-01"), "2026-11-30T23:00:00.000Z");
  assert.equal(isoDate("2026-12-01", true), "2026-12-01T22:59:59.999Z");
  assert.equal(isoDate("01/12/2026"), undefined);
  assert.equal(isoDate(""), undefined);
});

test("a retried payout (wd_<id>_<suffix>) still matches its withdrawal", () => {
  assert.equal(matchWithdrawal([123, `wd_${WD_ID}_abc12`, "TRF_x"], byReference), withdrawal);
  assert.equal(matchWithdrawal([`wd_${WD_ID}`], byReference), withdrawal);
  assert.equal(matchWithdrawal(["some-manual-ref", 999], byReference), null);
  assert.equal(matchWithdrawal([null, "", undefined], byReference), null);
});

test("summary: paid totals count only successful NGN transfers, in exact kobo", () => {
  const transfers = [
    // organizer withdrawal, succeeded
    { id: 1, reference: `wd_${WD_ID}_lq1x9`, status: "success", currency: "NGN", amountKobo: 2490010, feeKobo: 5000 },
    // same withdrawal, an earlier failed attempt — moved no money
    { id: 2, reference: `wd_${WD_ID}`, status: "failed", currency: "NGN", amountKobo: 2490010, feeKobo: 0 },
    // manual payouts from the dashboard (unlinked)
    { id: 3, reference: "manual-1", status: "success", currency: "NGN", amountKobo: 10, feeKobo: 1000 },
    { id: 4, reference: "manual-2", status: "success", currency: "NGN", amountKobo: 20, feeKobo: 1000 },
    { id: 5, reference: "manual-3", status: "reversed", currency: "NGN", amountKobo: 500000, feeKobo: 0 },
    { id: 6, reference: "manual-4", status: "pending", currency: "NGN", amountKobo: 300000, feeKobo: 0 },
    // other currency is never mixed into naira totals
    { id: 7, reference: "usd-1", status: "success", currency: "USD", amountKobo: 999999, feeKobo: 0 },
  ];
  const s = summarizeTransfers(transfers, byReference);

  assert.deepEqual(s.organizerWithdrawals, {
    count: 2, amount: 49800.2,
    successCount: 1, successAmount: 24900.1, fees: 50,
    pendingCount: 0, pendingAmount: 0,
    failedCount: 1, failedAmount: 24900.1,
  });
  assert.equal(s.unlinked.count, 4);
  assert.equal(s.unlinked.successCount, 2);
  assert.equal(s.unlinked.successAmount, 0.3);   // 10 + 20 kobo, exactly
  assert.equal(s.unlinked.fees, 20);
  assert.equal(s.unlinked.failedAmount, 5000);
  assert.equal(s.unlinked.pendingAmount, 3000);
  assert.deepEqual(s.unlinked.byStatus, { success: 0.3, reversed: 5000, pending: 3000 });
  assert.equal(s.totalPaidOut, 24900.4);
  assert.equal(s.otherCurrency, 1);
});

test("history never asks Paystack for more than 1095 days back", async () => {
  const { effectiveHistoryFrom, paystackEarliestFrom, PAYSTACK_MAX_LOOKBACK_DAYS } = await import("../src/services/paystack.service.js");
  const now = Date.parse("2026-12-22T12:00:00.000Z");
  const earliest = paystackEarliestFrom(now);
  const ageDays = (now - Date.parse(earliest)) / 864e5;
  assert.ok(ageDays < PAYSTACK_MAX_LOOKBACK_DAYS, "stays inside Paystack's limit");
  assert.equal(ageDays, PAYSTACK_MAX_LOOKBACK_DAYS - 1);
  // the old default (2015) is clamped instead of being rejected by Paystack
  assert.equal(effectiveHistoryFrom("2015-01-01T00:00:00.000Z", now), earliest);
  // a start inside the window is left exactly as chosen
  assert.equal(effectiveHistoryFrom("2026-01-31T23:00:00.000Z", now), "2026-01-31T23:00:00.000Z");
});
