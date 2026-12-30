import test from "node:test";
import assert from "node:assert/strict";
import { normalizeTicketReference, referenceCandidates } from "../src/utils/ticketReference.js";
import { isUnlimitedPath } from "../src/middlewares/security.middleware.js";

test("references typed by guests are put back in stored form", () => {
  const stored = "TICTIFY-902f06ac401a6ed933eb";
  for (const typed of [
    "TICTIFY - 902f06ac401a6ed933eb", // as written in a guest's email
    "tictify-902F06AC401A6ED933EB",
    "TICTIFY902f06ac401a6ed933eb",
    "  TICTIFY-902f06ac401a6ed933eb \n",
    "TICTIFY- 902f 06ac 401a 6ed9 33eb",
  ]) {
    assert.equal(normalizeTicketReference(typed), stored, typed);
  }
});

test("every reference format keeps its own case rules", () => {
  assert.equal(normalizeTicketReference("tictify-inst-ABCDEF0123456789abcd"), "TICTIFY-INST-abcdef0123456789abcd");
  assert.equal(normalizeTicketReference("free-ABCDEF0123456789"), "FREE-abcdef0123456789");
  assert.equal(normalizeTicketReference("inv-65f0c0ffee0123456789abcd"), "INV-65F0C0FFEE0123456789ABCD");
  assert.equal(normalizeTicketReference("SOME_OLD_REF"), "SOME_OLD_REF");
  assert.equal(normalizeTicketReference(""), "");
  assert.equal(normalizeTicketReference(null), "");
});

test("lookups try the tidied form and the raw text", () => {
  assert.deepEqual(referenceCandidates("TICTIFY - 902f06ac401a6ed933eb"), ["TICTIFY-902f06ac401a6ed933eb", "TICTIFY - 902f06ac401a6ed933eb"]);
  assert.deepEqual(referenceCandidates("TICTIFY-902f06ac401a6ed933eb"), ["TICTIFY-902f06ac401a6ed933eb"]);
  assert.deepEqual(referenceCandidates("   "), []);
});

test("the success page's ticket checks are never rate limited", () => {
  assert.equal(isUnlimitedPath("/api/tickets/by-reference/TICTIFY-902f06ac401a6ed933eb"), true);
  assert.equal(isUnlimitedPath("/api/tickets/my-tickets"), false);
});
