import test from "node:test";
import assert from "node:assert/strict";
import { buildGuestDocument, guestFilter, ticketStatus } from "../src/utils/guestList.js";

const event = { _id: "e1", title: "Lagos Live", date: "2027-02-14T18:00:00Z", location: "Eko Hotel", city: "Lagos" };
const tickets = [
  { guestName: "tolu bakare", buyerEmail: "tolu@x.com", guestPhone: "+2348011111111", ticketType: "VIP", groupSize: 2, admittedCount: 2, scanned: true, paymentRef: "TCK-1", createdAt: "2027-01-02T10:00:00Z" },
  { guestName: "Ada Okafor", buyerEmail: "ada@x.com", guestPhone: "", ticketType: "Regular", groupSize: 1, admittedCount: 0, paymentRef: "TCK-2" },
  { guestName: "", buyerEmail: "zed@x.com", guestKind: "INVITE", ticketType: "Guest", groupSize: 4, admittedCount: 1 },
  { guestName: "Ada Okafor", buyerEmail: "ADA@x.com", guestPhone: "08022222222", guestKind: "COMPLIMENTARY", ticketType: "Regular" },
];

test("guest document: one row per ticket, sorted by name, with contact details", () => {
  const doc = buildGuestDocument({ event, organizerName: "Motive Africa", tickets, generatedAt: "2027-01-02T12:00:00Z" });
  assert.equal(doc.event.title, "Lagos Live");
  assert.equal(doc.event.organizerName, "Motive Africa");
  assert.deepEqual(doc.guests.map((g) => [g.no, g.name || g.email]), [[1, "Ada Okafor"], [2, "Ada Okafor"], [3, "tolu bakare"], [4, "zed@x.com"]]);
  const tolu = doc.guests[2];
  assert.deepEqual(
    { email: tolu.email, phone: tolu.phone, kind: tolu.kind, ticket: tolu.ticketType, admits: tolu.admits, status: tolu.status, ref: tolu.reference },
    { email: "tolu@x.com", phone: "+2348011111111", kind: "Paid", ticket: "VIP", admits: 2, status: "Checked in", ref: "TCK-1" },
  );
  assert.equal(doc.guests[3].kind, "Invited");
  assert.equal(doc.guests[3].status, "Partly checked in");
  assert.deepEqual(doc.summary, {
    tickets: 4, admits: 8, checkedIn: 3, withPhone: 2, uniqueEmails: 3,
    byKind: { Paid: 2, Complimentary: 1, Invited: 1 },
  });
  assert.equal(doc.generatedAt, "2027-01-02T12:00:00.000Z");
});

test("ticket status labels", () => {
  assert.equal(ticketStatus({ voided: true, scanned: true }), "Revoked");
  assert.equal(ticketStatus({ scanned: true }), "Checked in");
  assert.equal(ticketStatus({ admittedCount: 1 }), "Partly checked in");
  assert.equal(ticketStatus({}), "Not checked in");
});

test("guest filter: revoked tickets are left out unless asked for", () => {
  assert.deepEqual(guestFilter("e1", {}), { event: "e1", voided: { $ne: true } });
  assert.equal(guestFilter("e1", { status: "revoked" }).voided, true);
  assert.deepEqual(guestFilter("e1", { kind: "paid" }).guestKind, { $in: ["PAID", null] });
});
