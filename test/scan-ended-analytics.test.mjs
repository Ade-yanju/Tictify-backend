import test, { afterEach } from "node:test";
import assert from "node:assert/strict";
import mongoose from "mongoose";

mongoose.set("bufferCommands", false);

const Ticket = (await import("../src/models/Ticket.js")).default;
const { performScan, eventHasEnded } = await import("../src/controllers/ticket.controller.js");
const { analyticsRange, lagosYear } = await import("../src/controllers/admin.analytics.controller.js");

const ORG = new mongoose.Types.ObjectId();
const EVENT_ID = new mongoose.Types.ObjectId();
const HOUR = 3600e3;
const organizer = { _id: ORG, role: "organizer" };

const realFindOne = Ticket.findOne;
const realUpdate = Ticket.findOneAndUpdate;
afterEach(() => {
  Ticket.findOne = realFindOne;
  Ticket.findOneAndUpdate = realUpdate;
});

/* Serves one ticket for the given event. findOneAndUpdate (the admit
   itself) throws a marker, so reaching it proves the ended check passed. */
function stubTicket(event) {
  const ticket = {
    _id: new mongoose.Types.ObjectId(),
    paymentRef: "TCK-1",
    qrCode: "abc",
    buyerEmail: "guest@example.com",
    guestName: "Tolu",
    organizer: ORG,
    groupSize: 1,
    admittedCount: 0,
    event: { _id: EVENT_ID, organizer: ORG, status: "LIVE", ...event },
  };
  Ticket.findOne = () => ({ collation: () => ({ populate: async () => ticket }) });
  let admitCalls = 0;
  Ticket.findOneAndUpdate = async () => {
    admitCalls += 1;
    throw new Error("REACHED_ADMIT");
  };
  return { calls: () => admitCalls };
}

const scan = (extra = {}) =>
  performScan({ code: "abc", eventId: String(EVENT_ID), actingUser: organizer, ...extra });

test("eventHasEnded: endDate decides; no endDate falls back to ENDED status", () => {
  const now = Date.now();
  assert.equal(eventHasEnded({ endDate: new Date(now - HOUR) }), true);
  assert.equal(eventHasEnded({ endDate: new Date(now + HOUR) }), false);
  assert.equal(eventHasEnded({ status: "ENDED" }), true);
  assert.equal(eventHasEnded({ status: "LIVE" }), false);
  // a time before the end is judged at that time
  assert.equal(eventHasEnded({ endDate: new Date(now - HOUR) }, new Date(now - 2 * HOUR)), false);
  // a future or broken timestamp is treated as now
  assert.equal(eventHasEnded({ endDate: new Date(now - HOUR) }, new Date(now + 5 * HOUR)), true);
  assert.equal(eventHasEnded({ endDate: new Date(now - HOUR) }, "not a date"), true);
});

test("scan: an ended event's ticket is refused for entry and nothing is admitted", async () => {
  const s = stubTicket({ status: "ENDED", endDate: new Date(Date.now() - HOUR) });
  const r = await scan();
  assert.equal(r.admitted, false);
  assert.equal(r.reason, "EVENT_ENDED");
  assert.equal(r.status, 410);
  assert.match(r.message, /ended/);
  assert.equal(s.calls(), 0);
});

test("scan: a live event still reaches the admit step", async () => {
  const s = stubTicket({ endDate: new Date(Date.now() + HOUR) });
  await assert.rejects(scan(), /REACHED_ADMIT/);
  assert.equal(s.calls(), 1);
});

test("scan: an offline admit recorded before the end still syncs", async () => {
  const end = Date.now() - HOUR;
  const s = stubTicket({ status: "ENDED", endDate: new Date(end) });
  await assert.rejects(scan({ source: "offline", at: new Date(end - 10 * 60e3).toISOString() }), /REACHED_ADMIT/);
  assert.equal(s.calls(), 1);
});

test("scan: an offline admit after the end, or with a future timestamp, is refused", async () => {
  const end = Date.now() - HOUR;
  stubTicket({ endDate: new Date(end) });
  assert.equal((await scan({ source: "offline", at: new Date(end + 60e3).toISOString() })).reason, "EVENT_ENDED");
  assert.equal((await scan({ source: "offline", at: new Date(Date.now() + 9 * HOUR).toISOString() })).reason, "EVENT_ENDED");
});

test("scan: exit scans are not blocked after the end", async () => {
  stubTicket({ endDate: new Date(Date.now() - HOUR), allowReentry: true });
  const r = await scan({ mode: "EXIT" }).catch((e) => ({ thrown: e.message }));
  assert.notEqual(r.reason, "EVENT_ENDED");
});

test("scan: cancelled and unauthorized still win over ended", async () => {
  stubTicket({ status: "CANCELLED", endDate: new Date(Date.now() - HOUR) });
  assert.equal((await scan()).reason, "CANCELLED");
  stubTicket({ endDate: new Date(Date.now() - HOUR) });
  const other = { _id: new mongoose.Types.ObjectId(), role: "organizer" };
  assert.equal((await scan({ actingUser: other })).reason, "FORBIDDEN");
});

test("analytics range: a year is its Lagos calendar year; 'all' has no bounds", () => {
  const r = analyticsRange("2026");
  assert.equal(r.year, 2026);
  assert.equal(r.createdAt.$gte.toISOString(), "2025-12-31T23:00:00.000Z");
  assert.equal(r.createdAt.$lt.toISOString(), "2026-12-31T23:00:00.000Z");
  assert.deepEqual(analyticsRange("all"), { year: "all", createdAt: null });
  // junk falls back to the current Lagos year
  const now = new Date("2027-01-02T12:00:00Z");
  assert.equal(analyticsRange("20x6", now).year, 2027);
  assert.equal(analyticsRange(undefined, now).year, 2027);
  // 00:30 on 1 Jan in Lagos is still 31 Dec in UTC — it belongs to the new year
  assert.equal(lagosYear(new Date("2026-12-31T23:30:00Z")), 2027);
});

test("analytics: January 2026 and January 2027 stay separate; years are listed", async () => {
  const Payment = (await import("../src/models/Payment.js")).default;
  const Event = (await import("../src/models/Event.js")).default;
  const { adminAnalytics } = await import("../src/controllers/admin.analytics.controller.js");
  const real = { p: Payment.aggregate, t: Ticket.aggregate, e: Event.aggregate };
  const seen = [];
  Payment.aggregate = async (pipeline) => {
    seen.push(pipeline);
    const group = pipeline.find((s) => s.$group)?.$group;
    if (group && group._id && group._id.y) {
      return [
        { _id: { y: 2027, m: 1 }, total: 50000, platformFees: 1500 },
        { _id: { y: 2026, m: 1 }, total: 20000, platformFees: 600 },
        { _id: { y: 2026, m: 3 }, total: 10000, platformFees: 300 },
      ];
    }
    if (group && group._id && group._id.$year) {
      return [
        { _id: 2027, revenue: 50000, platformFees: 1500, organizerRevenue: 48000, ticketsSold: 5, orders: 4 },
        { _id: 2026, revenue: 30000, platformFees: 900, organizerRevenue: 29000, ticketsSold: 3, orders: 3 },
      ];
    }
    return [];
  };
  Ticket.aggregate = async () => [];
  Event.aggregate = async () => [];
  try {
    let body;
    const res = { json: (b) => { body = b; return res; }, status: () => res };
    await adminAnalytics({ query: { year: "all" } }, res);
    assert.equal(body.year, "all");
    assert.deepEqual(body.revenueByMonth.map((r) => [r.key, r.total]), [["2026-01", 20000], ["2026-03", 10000], ["2027-01", 50000]]);
    assert.deepEqual(body.years.map((y) => [y.year, y.revenue]), [[2027, 50000], [2026, 30000]]);
    // only the current Lagos year is flagged as in progress
    assert.deepEqual(body.years.map((y) => [y.year, y.inProgress]), [[2027, lagosYear() === 2027], [2026, lagosYear() === 2026]]);
    // the monthly pipeline groups by year AND month in Lagos time, and "all" has no date filter
    const monthly = seen.find((p) => p.find((s) => s.$group)?.$group._id.y);
    assert.equal(monthly[1].$group._id.y.$year.timezone, "Africa/Lagos");
    assert.equal("createdAt" in monthly[0].$match, false);

    seen.length = 0;
    await adminAnalytics({ query: { year: "2026" } }, res);
    assert.equal(body.year, 2026);
    const scoped = seen.find((p) => p.find((s) => s.$group)?.$group._id.y);
    assert.equal(scoped[0].$match.createdAt.$gte.toISOString(), "2025-12-31T23:00:00.000Z");
    // the year list is never filtered by the selected year
    const yearly = seen.find((p) => p.find((s) => s.$group)?.$group._id.$year);
    assert.deepEqual(yearly[0].$match, { status: "SUCCESS" });
    // top sellers follow the selected year
    const tops = seen.filter((p) => p.some((s) => s.$limit === 5));
    assert.equal(tops.length, 2);
    for (const p of tops) assert.ok(p[0].$match.createdAt, "top lists scoped to the year");
  } finally {
    Payment.aggregate = real.p;
    Ticket.aggregate = real.t;
    Event.aggregate = real.e;
  }
});
