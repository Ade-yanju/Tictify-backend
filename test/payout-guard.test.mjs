import test from "node:test";
import assert from "node:assert/strict";
import { decideTransfer, transfersInApprovalRequest, withdrawalIdFromReference } from "../src/services/payoutGuard.service.js";

const id = "65a1b2c3d4e5f60718293a4b";
const withdrawal = { _id: id, status: "PENDING", amount: 10100, netAmount: 10000, bankDetails: { accountNumber: "0123456789" } };
const transfer = { reference: `wd_${id}`, amountKobo: 1000000, accountNumber: "0123456789" };

test("withdrawal id is read from first-try and retry references only", () => {
  assert.equal(withdrawalIdFromReference(`wd_${id}`), id);
  assert.equal(withdrawalIdFromReference(`wd_${id}_r2`), id);
  assert.equal(withdrawalIdFromReference("TRF_abc"), null);
  assert.equal(withdrawalIdFromReference(`xwd_${id}`), null);
});

test("approves a held withdrawal for its exact amount", () => {
  assert.equal(decideTransfer({ transfer, withdrawal, held: true }).approve, true);
  assert.equal(decideTransfer({ transfer, withdrawal: { ...withdrawal, status: "PROCESSING" }, held: true }).approve, true);
});

test("refuses anything that is not reflected on an organizer's wallet", () => {
  const no = (args) => assert.equal(decideTransfer(args).approve, false);
  no({ transfer: { ...transfer, reference: "manual-payout-1" }, withdrawal: null, held: false }); // dashboard / API transfer
  no({ transfer, withdrawal: null, held: false });                                               // made-up withdrawal id
  no({ transfer, withdrawal, held: false });                                                     // wallet never debited
  no({ transfer: { ...transfer, amountKobo: 1000001 }, withdrawal, held: true });                // amount changed
  no({ transfer: { ...transfer, accountNumber: "9999999999" }, withdrawal, held: true });        // different account
  no({ transfer, withdrawal: { ...withdrawal, status: "SUCCESS" }, held: true });                // already paid
  no({ transfer, withdrawal: { ...withdrawal, status: "FAILED" }, held: true });                 // refunded
  no({ transfer: { ...transfer, reference: null }, withdrawal, held: true });
});

test("reads single and bulk approval payloads", () => {
  assert.equal(transfersInApprovalRequest({ reference: "a", amount: 100 }).length, 1);
  assert.deepEqual(transfersInApprovalRequest({ transfers: [{ reference: "a", amount: 100 }, { reference: "b", amount: 200 }] }).map((t) => t.reference), ["a", "b"]);
  assert.equal(transfersInApprovalRequest([{ reference: "a", amount: 1 }])[0].amountKobo, 1);
  assert.equal(transfersInApprovalRequest({ data: { reference: "a", amount: 5, recipient: { details: { account_number: "01" } } } })[0].accountNumber, "01");
  assert.equal(transfersInApprovalRequest(null).length, 0);
});
