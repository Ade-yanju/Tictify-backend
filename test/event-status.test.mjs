import test, { afterEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import mongoose from "mongoose";

mongoose.set("bufferCommands", false);

const Event = (await import("../src/models/Event.js")).default;
const { soldOutEndedFilter, reopenSoldOutEvents } = await import("../src/utils/eventStatus.js");
const { endEvent, getPublicEvents } = await import("../src/controllers/event.controller.js");

const real = { findById: Event.findById, updateMany: Event.updateMany, find: Event.find };
afterEach(() => Object.assign(Event, real));

const fakeRes = () => {
  const res = { code: 200, body: null };
  res.status = (c) => { res.code = c; return res; };
  res.json = (b) => { res.body = b; return res; };
  return res;
};

test("selling out no longer switches an event to ENDED anywhere", () => {
  for (const f of [
    "src/controllers/payment.controller.js",
    "src/controllers/webhook.controller.js",
    "src/services/installment.service.js",
  ]) {
    const src = fs.readFileSync(f, "utf8");
    assert.doesNotMatch(src, /capacity\)\s*event\.status\s*=\s*"ENDED"/, f);
    assert.doesNotMatch(src, /left === 0\)\s*\{\s*event\.status\s*=\s*"ENDED"/, f);
  }
});

test("repair filter: only sold-out ENDED events whose end is still ahead, never manual ends", () => {
  const now = new Date("2027-01-02T12:00:00Z");
  const f = soldOutEndedFilter(now);
  assert.equal(f.status, "ENDED");
  assert.deepEqual(f.endDate, { $gt: now });
  assert.deepEqual(f.endedManually, { $ne: true });
  assert.deepEqual(f.capacity, { $gt: 0 });
  // sold + held must reach capacity
  const [sum, cap] = f.$expr.$gte;
  assert.deepEqual(sum.$add.map((x) => x.$sum.$ifNull[0]), ["$ticketTypes.sold", "$ticketTypes.reserved"]);
  assert.deepEqual(cap, { $ifNull: ["$capacity", 0] });
});

test("repair sets those events back to LIVE and reports the count", async () => {
  let call;
  Event.updateMany = async (filter, update) => { call = { filter, update }; return { modifiedCount: 1 }; };
  assert.equal(await reopenSoldOutEvents(), 1);
  assert.deepEqual(call.update, { $set: { status: "LIVE" } });
  assert.equal(call.filter.status, "ENDED");
});

test("end event: only the owner can end it, and it is marked as a manual end", async () => {
  const owner = new mongoose.Types.ObjectId();
  const doc = { _id: new mongoose.Types.ObjectId(), organizer: owner, status: "LIVE", saved: 0, async save() { this.saved += 1; } };
  Event.findById = async (id) => (String(id) === String(doc._id) ? doc : null);

  const stranger = fakeRes();
  await endEvent({ params: { id: String(doc._id) }, user: { _id: new mongoose.Types.ObjectId() } }, stranger);
  assert.equal(stranger.code, 404);
  assert.equal(doc.status, "LIVE");
  assert.equal(doc.saved, 0);

  const mine = fakeRes();
  await endEvent({ params: { id: String(doc._id) }, user: { _id: owner } }, mine);
  assert.equal(mine.code, 200);
  assert.equal(doc.status, "ENDED");
  assert.equal(doc.endedManually, true);
});

test("end event: a cancelled event stays cancelled", async () => {
  const owner = new mongoose.Types.ObjectId();
  const doc = { _id: new mongoose.Types.ObjectId(), organizer: owner, status: "CANCELLED", async save() {} };
  Event.findById = async () => doc;
  const res = fakeRes();
  await endEvent({ params: { id: String(doc._id) }, user: { _id: owner } }, res);
  assert.equal(res.code, 400);
  assert.equal(doc.status, "CANCELLED");
});

test("public events sweep never relabels a cancelled event as ENDED", async () => {
  let sweep;
  Event.updateMany = async (filter) => { sweep = filter; return {}; };
  Event.find = () => ({ populate: () => ({ sort: async () => [] }) });
  await getPublicEvents({}, fakeRes());
  assert.deepEqual(sweep.status, { $nin: ["ENDED", "CANCELLED"] });
});

test("the Event model has endedManually, off by default", () => {
  assert.equal(new Event({}).endedManually, false);
});
