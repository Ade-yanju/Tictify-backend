import test from "node:test";
import assert from "node:assert/strict";
import { buildMoneyOutAudit, namesAgree, recipientMismatch } from "../src/services/moneyOutAudit.service.js";

const W1 = "a".repeat(24), W2 = "b".repeat(24);
const withdrawals = [
  { _id: W1, organizer: { name: "Ada Events", email: "ada@x.com" }, bankDetails: { accountName: "OKAFOR ADA", bankName: "GTBank", accountNumber: "0123451111" } },
  { _id: W2, organizer: { name: "Tolu Shows", email: "tolu@x.com" }, bankDetails: { accountName: "TOLU BAKARE", bankName: "Access", accountNumber: "0099882222" } },
];
const tr = (o) => ({ currency: "NGN", status: "success", feeKobo: 5000, ...o });
const transfers = [
  // organizer payout to the right account
  tr({ id: 1, reference: `wd_${W1}`, amountKobo: 10000000, recipientName: "ADA OKAFOR", bankName: "GTBank", accountLast4: "1111", createdAt: "2026-03-01T10:00:00Z" }),
  // organizer payout that went to Nelson's account instead
  tr({ id: 2, reference: `wd_${W2}`, amountKobo: 20000000, recipientName: "NELSON IDOWU", bankName: "Moniepoint", accountLast4: "9999", createdAt: "2026-04-01T10:00:00Z" }),
  // hand transfer to Nelson (not linked to any withdrawal)
  tr({ id: 3, reference: "manual-1", amountKobo: 30000000, recipientName: "NELSON IDOWU", bankName: "Moniepoint", accountLast4: "9999", createdAt: "2026-05-01T10:00:00Z" }),
  // failed transfer: not money out
  tr({ id: 4, reference: "manual-2", status: "failed", amountKobo: 50000000, recipientName: "NELSON IDOWU", bankName: "Moniepoint", accountLast4: "9999" }),
];
const settlements = [
  { currency: "NGN", status: "success", paidKobo: 40000000 },
  { currency: "NGN", status: "pending", paidKobo: 7000000 },
  { currency: "NGN", status: "success", paidKobo: 1000000, subaccountCode: "ACCT_x" },
];
const L = (o) => ({ currency: "NGN", ...o });
const ledger = [
  L({ id: 10, source: "Transfer", sourceId: 1, differenceKobo: -10000000, createdAt: "2026-03-01T10:00:00Z" }),
  L({ id: 11, source: "Transfer", sourceId: 1, differenceKobo: -5000, reason: "Transfer fee", createdAt: "2026-03-01T10:00:01Z" }),
  L({ id: 12, source: "Transfer", sourceId: 2, differenceKobo: -20005000, createdAt: "2026-04-01T10:00:00Z" }),
  // ledger charged 10,000 more than transfer 3 plus its fee
  L({ id: 13, source: "Transfer", sourceId: 3, differenceKobo: -31005000, createdAt: "2026-05-01T10:00:00Z" }),
  // failed transfer 4: debit then reversal, net 0
  L({ id: 14, source: "Transfer", sourceId: 4, differenceKobo: -50005000, createdAt: "2026-05-02T10:00:00Z" }),
  L({ id: 15, source: "Transfer", sourceId: 4, differenceKobo: 50005000, createdAt: "2026-05-02T11:00:00Z" }),
  // a transfer the /transfer list never returned
  L({ id: 16, source: "Transfer", sourceId: 777, differenceKobo: -25000000, reason: "Payout", createdAt: "2026-06-01T10:00:00Z" }),
  // other debits
  L({ id: 17, source: "Refund", sourceId: 5, differenceKobo: -300000, createdAt: "2026-06-02T10:00:00Z" }),
  L({ id: 18, source: "Transaction", sourceId: 6, differenceKobo: 9000000, createdAt: "2026-06-03T10:00:00Z" }),
];

test("account names are compared by shared words", () => {
  assert.equal(namesAgree("OKAFOR ADA N", "Ada Okafor"), true);
  assert.equal(namesAgree("NELSON IDOWU", "TOLU BAKARE"), false);
  assert.equal(namesAgree("", "X Y"), null);
  assert.equal(recipientMismatch({ accountLast4: "9999" }, withdrawals[1]), "Sent to account ····9999, but the withdrawal was for ····2222");
  assert.equal(recipientMismatch({ accountLast4: "1111", recipientName: "ADA OKAFOR" }, withdrawals[0]), "");
  assert.match(recipientMismatch({ accountLast4: "", recipientName: "NELSON IDOWU" }, withdrawals[1]), /Sent to "NELSON IDOWU"/);
});

test("finds money that left without being counted as the owner's", () => {
  const a = buildMoneyOutAudit({ transfers, settlements, ledger, withdrawals, ownerName: "Nelson" });
  // What the page already shows as Nelson's: settlement 400k + hand transfer 300k
  assert.deepEqual(a.shownAsOwner, { settlements: 400000, settlementCount: 1, settlementAccount: "Moniepoint", settlementsIntoBalance: 0, settlementsIntoBalanceCount: 0, transfers: 300000, total: 700000 });
  // Not shown: 200k payout sent to the wrong account, 250k ledger-only transfer, 10k overcharge
  assert.equal(a.notShownAsOwner.sentToWrongAccount, 200000);
  assert.equal(a.notShownAsOwner.missingFromTransferList, 250000);
  assert.equal(a.notShownAsOwner.ledgerChargedMore, 10000);
  assert.equal(a.notShownAsOwner.total, 460000);
  assert.equal(a.mismatches[0].organizer, "Tolu Shows");
  assert.equal(a.missing[0].transferId, "777");
  assert.equal(a.overdrawn[0].extra, 10000);

  // Nelson's account received both an "organizer payout" and a hand transfer
  const nelson = a.accounts.find((x) => x.accountLast4 === "9999");
  assert.equal(nelson.paid, 500000);
  assert.equal(nelson.asOrganizerPayout, 200000);
  assert.equal(nelson.notLinked, 300000);
  assert.equal(nelson.notPaidCount, 1);
  assert.equal(nelson.both, true);
  assert.equal(a.sharedAccounts, 1);

  // Ledger transfer debits: 100,050 + 200,050 + 310,050 + 0 (reversed) + 250,000 = 860,150
  // Transfer list (successful, with fees): 100,050 + 200,050 + 300,050 = 600,150
  assert.equal(a.ledgerCheck.ledgerTransferOut, 860150);
  assert.equal(a.ledgerCheck.difference, 260000); // the 250,000 missing + 10,000 overcharge
  assert.equal(a.ledgerCheck.transferListOut, 600150);
  assert.deepEqual(a.otherOut.map((g) => [g.label, g.out, g.count]), [["Refund", 3000, 1]]);
});
