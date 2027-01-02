import test, { beforeEach } from "node:test";
import assert from "node:assert/strict";
import mongoose from "mongoose";

// No database: notifications fail fast instead of waiting for a connection.
mongoose.set("bufferCommands", false);

const { canOrganizerCancel, CANCELLABLE_PENDING_FILTER } = await import("../src/utils/withdrawalStatus.js");
const Withdrawal = (await import("../src/models/Withdrawal.js")).default;
const Wallet = (await import("../src/models/Wallet.js")).default;
const WalletTransaction = (await import("../src/models/WalletTransaction.js")).default;
const { cancelWithdrawal } = await import("../src/controllers/withdrawal.controller.js");

/* A tiny in-memory stand-in for the MongoDB calls the cancel makes. Filter
   rules match MongoDB's: `field: null` matches missing or null, `$in` with
   null matches missing too. */
const empty = (v) => v === undefined || v === null;
function matches(doc, filter) {
  return Object.entries(filter).every(([key, want]) => {
    const have = key === "_id" || key === "organizer" ? String(doc[key]) : doc[key];
    if (want === null) return empty(have);
    if (want && typeof want === "object" && "$in" in want) return want.$in.some((v) => (v === null ? empty(have) : have === v));
    return have === (key === "_id" || key === "organizer" ? String(want) : want);
  });
}
let docs;
let wallet;
let ledger;
const asDoc = (d) => ({ ...d, toObject: () => ({ ...d }) });

beforeEach(() => {
  docs = [];
  wallet = { balance: 0 };
  ledger = [];
  Withdrawal.findOneAndUpdate = async (filter, update) => {
    const d = docs.find((x) => matches(x, filter));
    if (!d) return null;
    Object.assign(d, update.$set || {});
    for (const k of Object.keys(update.$unset || {})) delete d[k];
    return asDoc(d);
  };
  Withdrawal.findOne = (filter) => ({ lean: async () => { const d = docs.find((x) => matches(x, filter)); return d ? { ...d } : null; } });
  Wallet.findOneAndUpdate = async (_filter, update) => { wallet.balance += update.$inc.balance; return wallet; };
  WalletTransaction.create = async (rows) => { ledger.push(...rows); return rows; };
  mongoose.startSession = async () => ({ withTransaction: async (fn) => fn(), endSession: async () => {} });
});

const ORG = new mongoose.Types.ObjectId();
const OTHER = new mongoose.Types.ObjectId();
const add = (o) => { const d = { _id: new mongoose.Types.ObjectId(), organizer: ORG, amount: 20000, netAmount: 19900, transferFee: 100, bankDetails: { bankName: "GTBank", accountNumber: "0123456789" }, createdAt: new Date(), ...o }; docs.push(d); return d; };
async function cancel(id, user = ORG) {
  let code = 200;
  let body;
  const res = { status(c) { code = c; return this; }, json(b) { body = b; return this; } };
  await cancelWithdrawal({ user: { id: String(user) }, params: { withdrawalId: String(id) } }, res);
  return { code, body };
}

test("who can cancel: waiting for the code, or queued and never sent to Paystack", () => {
  assert.equal(canOrganizerCancel({ status: "AWAITING_OTP" }), true);
  assert.equal(canOrganizerCancel({ status: "PENDING" }), true);
  assert.equal(canOrganizerCancel({ status: "PENDING", lastAttemptAt: new Date() }), false, "a payout attempt was made");
  assert.equal(canOrganizerCancel({ status: "PENDING", paystackReference: "wd_x" }), false);
  assert.equal(canOrganizerCancel({ status: "PENDING", paystackTransferCode: "TRF_x" }), false);
  for (const status of ["PROCESSING", "SUCCESS", "PAID", "APPROVED", "FAILED", "REJECTED", "EXPIRED", "CANCELLED"]) {
    assert.equal(canOrganizerCancel({ status }), false, status);
  }
  // The filter used by cancel and by the confirm step's claim says the same.
  assert.equal(matches({ status: "PENDING" }, CANCELLABLE_PENDING_FILTER), true);
  assert.equal(matches({ status: "PENDING", paystackReference: "" }, CANCELLABLE_PENDING_FILTER), true);
  assert.equal(matches({ status: "PENDING", lastAttemptAt: new Date() }, CANCELLABLE_PENDING_FILTER), false);
  assert.equal(matches({ status: "PENDING", paystackReference: "wd_1" }, CANCELLABLE_PENDING_FILTER), false);
});

test("cancelling while waiting for the code closes it and touches no money", async () => {
  const w = add({ status: "AWAITING_OTP", otpHash: "h", otpExpires: new Date(Date.now() + 60000) });
  const { code, body } = await cancel(w._id);
  assert.equal(code, 200);
  assert.equal(w.status, "CANCELLED");
  assert.ok(w.cancelledAt instanceof Date);
  assert.equal(w.otpHash, undefined, "the code can't be used afterwards");
  assert.equal(wallet.balance, 0);
  assert.equal(ledger.length, 0);
  assert.match(body.message, /No money left your wallet/);
  assert.equal(body.withdrawal.status, "CANCELLED");
  assert.equal(body.withdrawal.canCancel, false);
});

test("cancelling a queued withdrawal returns the held funds once", async () => {
  const w = add({ status: "PENDING", failureCode: "PAYSTACK_BALANCE_LOW", nextAttemptAt: new Date() });
  const first = await cancel(w._id);
  assert.equal(first.code, 200);
  assert.equal(w.status, "CANCELLED");
  assert.equal(w.cancelRefunded, true);
  assert.equal(wallet.balance, 20000);
  assert.deepEqual(ledger.map((r) => [r.type, r.amount, r.reference]), [["CREDIT", 20000, `WD-CANCEL-REFUND-${w._id}`]]);
  assert.match(first.body.withdrawal.message, /back in your wallet/);

  const again = await cancel(w._id);
  assert.equal(again.code, 409);
  assert.match(again.body.message, /already cancelled/);
  assert.equal(wallet.balance, 20000, "no second refund");
});

test("a withdrawal Paystack may already be sending can't be cancelled", async () => {
  const attempted = add({ status: "PENDING", lastAttemptAt: new Date(), failureCode: "TRANSIENT" });
  const sent = add({ status: "PROCESSING", paystackReference: "wd_1", paystackTransferCode: "TRF_1" });
  const done = add({ status: "SUCCESS", paystackReference: "wd_2" });
  for (const w of [attempted, sent]) {
    const r = await cancel(w._id);
    assert.equal(r.code, 409);
    assert.match(r.body.message, /already been sent to the bank/);
    assert.notEqual(w.status, "CANCELLED");
  }
  const r = await cancel(done._id);
  assert.equal(r.code, 409);
  assert.match(r.body.message, /already finished/);
  assert.equal(wallet.balance, 0);
  assert.equal(ledger.length, 0);
});

test("nobody can cancel someone else's withdrawal", async () => {
  const w = add({ status: "AWAITING_OTP" });
  const r = await cancel(w._id, OTHER);
  assert.equal(r.code, 404);
  assert.equal(w.status, "AWAITING_OTP");
  assert.equal((await cancel("not-an-id")).code, 404);
});
