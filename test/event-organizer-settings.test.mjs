import test, { beforeEach } from "node:test";
import assert from "node:assert/strict";
import mongoose from "mongoose";

mongoose.set("bufferCommands", false);

const { computeAvailability, hideCounts, publicAvailability } = await import("../src/utils/availability.js");
const { guestFilter } = await import("../src/utils/guestList.js");
const Event = (await import("../src/models/Event.js")).default;
const { updateEvent, getEventById } = await import("../src/controllers/event.controller.js");

const ORG = new mongoose.Types.ObjectId();
const tiers = () => [
  { name: "Regular", price: 5000, quantity: 100, sold: 40, reserved: 0 },
  { name: "VIP Table", price: 200000, quantity: 10, sold: 6, reserved: 2, groupSize: 6 },
  { name: "Early Bird", price: 3000, quantity: 50, sold: 50, reserved: 0 },
];

/* ── Hidden sold counts ── */
test("hidden sold counts: the public availability carries no numbers", () => {
  const event = { hideSoldCount: true, capacity: 200, ticketTypes: tiers() };
  const pa = publicAvailability(event);
  assert.equal(pa.hidden, true);
  assert.equal(pa.soldOut, false);
  for (const key of ["capacity", "totalSold", "totalReserved", "remaining"]) assert.equal(key in pa, false, key);
  assert.deepEqual(pa.tiers, [
    { name: "Regular", soldOut: false, lowStock: false, maxPerOrder: 10 },
    { name: "VIP Table", soldOut: false, lowStock: true, maxPerOrder: 2 },
    { name: "Early Bird", soldOut: true, lowStock: false, maxPerOrder: 0 },
  ]);
  // Shown counts are untouched when the organizer doesn't hide them.
  const shown = { capacity: 200, ticketTypes: tiers() };
  assert.deepEqual(publicAvailability(shown), computeAvailability(shown));
});

test("hidden sold counts: the event object loses capacity and per-tier counts", () => {
  const e = hideCounts({ hideSoldCount: true, title: "X", capacity: 200, reservedTickets: 2, ticketsSold: 96, ticketTypes: tiers() });
  assert.equal(e.capacity, undefined);
  assert.equal(e.reservedTickets, undefined);
  assert.equal(e.ticketsSold, undefined);
  assert.deepEqual(e.ticketTypes[1], { name: "VIP Table", price: 200000, groupSize: 6 });
  assert.equal(JSON.stringify(e).includes("sold"), false);
  const shown = hideCounts({ capacity: 200, ticketTypes: tiers() });
  assert.equal(shown.capacity, 200);
  assert.equal(shown.ticketTypes[0].sold, 40);
});

/* ── Guest list by ticket type ── */
test("guest list can be narrowed to one ticket type", () => {
  assert.equal(guestFilter("e1", { ticketType: "VIP Table" }).ticketType, "VIP Table");
  assert.equal("ticketType" in guestFilter("e1", {}), false);
});

/* ── Editing a live event (database replaced by an in-memory event) ── */
let doc;
beforeEach(() => {
  doc = {
    _id: new mongoose.Types.ObjectId(), organizer: ORG, title: "Lagos Live", slug: "lagos-live-x", status: "LIVE",
    date: new Date(Date.now() + 7 * 864e5), endDate: new Date(Date.now() + 8 * 864e5),
    capacity: 160, ticketTypes: tiers(), hideSoldCount: false, saved: 0,
    save: async function save() { this.saved += 1; return this; },
    populate: async function populate() { return this; },
    toObject: function toObject() { const { save, populate, toObject, ...rest } = this; return JSON.parse(JSON.stringify(rest)); }, // eslint-disable-line no-unused-vars
  };
  Event.findById = async (id) => (String(id) === String(doc._id) ? doc : null);
});
async function call(handler, params, body) {
  let code = 200;
  let out;
  const res = { status(c) { code = c; return this; }, json(b) { out = b; return this; } };
  await handler({ params, body, user: { _id: ORG } }, res);
  return { code, body: out };
}

test("a live event's ticket quantities can go up, and down to what is sold or held", async () => {
  const r = await call(updateEvent, { id: String(doc._id) }, { ticketTypes: [{ name: "Regular", quantity: 150 }, { name: "VIP Table", quantity: 8 }] });
  assert.equal(r.code, 200, r.body?.message);
  assert.equal(doc.ticketTypes[0].quantity, 150);
  assert.equal(doc.ticketTypes[1].quantity, 8, "6 sold + 2 held");
  assert.equal(doc.saved, 1);
});

test("a quantity below what is sold is refused with a reason, not silently ignored", async () => {
  const r = await call(updateEvent, { id: String(doc._id) }, { ticketTypes: [{ name: "VIP Table", quantity: 7 }] });
  assert.equal(r.code, 400);
  assert.match(r.body.message, /VIP Table can't go below 8/);
  assert.equal(doc.ticketTypes[1].quantity, 10);
  assert.equal(doc.saved, 0);
  const bad = await call(updateEvent, { id: String(doc._id) }, { ticketTypes: [{ name: "Regular", quantity: 2.5 }] });
  assert.equal(bad.code, 400);
  assert.match(bad.body.message, /whole number/);
});

test("the organizer can turn hidden sold counts on, and the public page then shows none", async () => {
  const r = await call(updateEvent, { id: String(doc._id) }, { hideSoldCount: true });
  assert.equal(r.code, 200);
  assert.equal(doc.hideSoldCount, true);
  const pub = await call(getEventById, { id: String(doc._id) }, {});
  assert.equal(pub.code, 200, pub.body?.message);
  assert.equal(pub.body.availability.hidden, true);
  assert.equal(pub.body.capacity, undefined);
  assert.equal(pub.body.ticketTypes.some((t) => "sold" in t || "quantity" in t), false);
  assert.equal(pub.body.isSelling, true);
});
