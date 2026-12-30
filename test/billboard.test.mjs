import test from "node:test";
import assert from "node:assert/strict";

const bb = await import("../src/services/billboard.service.js");
const BillboardBooking = (await import("../src/models/BillboardBooking.js")).default;
const { buildRevenueBreakdown } = await import("../src/services/paystackRevenue.service.js");

const quiet = async (fn) => {
  const [w, e, l] = [console.warn, console.error, console.log];
  console.warn = console.error = console.log = () => {};
  try { return await fn(); } finally { Object.assign(console, { warn: w, error: e, log: l }); }
};

const goodForm = (over = {}) => ({
  audience: "organizer", plan: "org-standard", name: "Ada Obi", email: "ADA@Example.com", phone: "0810 876 9456",
  company: "Wrap Events", headline: "THE WRAP '26 tickets on sale", message: "Lagos, 27 Dec", ctaLabel: "Get tickets",
  linkUrl: "https://www.tictify.ng/events/the-wrap", eventName: "The Wrap", eventDate: "2027-01-20", eventVenue: "Eko Hotel",
  agree: "true", ...over,
});

test("plans match the price list", () => {
  const p = (a) => bb.BILLBOARD_PLANS[a].plans.map((x) => [x.key, x.name, x.price, x.days]);
  assert.deepEqual(p("organizer"), [["org-basic", "Basic", 75000, 7], ["org-standard", "Standard", 125000, 14], ["org-premium", "Premium", 200000, 30]]);
  assert.deepEqual(p("business"), [["biz-starter", "Starter", 50000, 7], ["biz-growth", "Growth", 100000, 14], ["biz-premium", "Premium", 200000, 30]]);
  const premium = bb.findPlan("business", "biz-premium");
  assert.equal(premium.weight, 8);
  assert.equal(premium.leads, true);
  assert.equal(premium.weeklyReport, true);
  assert.equal(premium.highlights.length, 6);
  assert.equal(bb.BILLBOARD_PLANS.business.shared.length, 6);
  assert.equal(bb.findPlan("business", "org-basic"), null, "a plan from the other list is refused");
  // airtime follows payment: one share per ₦25,000
  assert.deepEqual([50000, 75000, 100000, 125000, 200000].map(bb.airtimeShares), [2, 3, 4, 5, 8]);
  assert.equal(bb.publicCard({ _id: "x", amount: 125000, plan: { price: 125000 }, creative: {}, contact: {} }).weight, 5);
});

test("the booking form is checked and the price comes from the plan, not the form", () => {
  const { data, errors } = bb.readBookingForm(goodForm({ amount: 1, price: 1 }), new Date("2026-12-30T10:00:00Z"));
  assert.deepEqual(errors, []);
  assert.equal(data.amount, 125000);
  assert.equal(data.plan.days, 14);
  assert.equal(data.contact.email, "ada@example.com");
  assert.equal(data.contact.phone, "08108769456");
  assert.equal(data.eventDetails.name, "The Wrap");

  const bad = bb.readBookingForm({ audience: "organizer", plan: "nope", linkUrl: "javascript:alert(1)" });
  assert.ok(bad.errors.includes("Choose a plan"));
  assert.ok(bad.errors.some((e) => /link people should visit/.test(e)));
  assert.ok(bad.errors.some((e) => /advertising terms/.test(e)));
  assert.ok(bad.errors.some((e) => /event name/.test(e)));

  const past = bb.readBookingForm(goodForm({ preferredStart: "2026-12-01" }), new Date("2026-12-30T10:00:00Z"));
  assert.ok(past.errors.includes("Start date can't be in the past"));
  assert.equal(bb.safeLink("mybrand.ng/shop"), "https://mybrand.ng/shop");
  assert.equal(bb.safeLink("/events/x"), "/events/x");
  assert.ok(!bb.safeLink("//evil.com").startsWith("/"), "never treated as a Tictify page");
});

test("outside brands give company details; businesses must give an industry", () => {
  const biz = (over) => goodForm({ audience: "business", plan: "biz-growth", eventName: "", ...over });
  const ok = bb.readBookingForm(biz({ industry: "Telecoms", website: "mybrand.ng", rcNumber: "rc 123-4567", address: " 12 Allen Avenue,  Ikeja " }), new Date("2026-12-30T10:00:00Z"));
  assert.deepEqual(ok.errors, []);
  assert.equal(ok.data.contact.website, "https://mybrand.ng/");
  assert.equal(ok.data.contact.industry, "Telecoms");
  assert.equal(ok.data.contact.rcNumber, "RC1234567");
  assert.equal(ok.data.contact.address, "12 Allen Avenue, Ikeja");

  assert.ok(bb.readBookingForm(biz({})).errors.includes("Choose your industry"));
  assert.ok(bb.readBookingForm(biz({ industry: "Crypto casino" })).errors.includes("Choose an industry from the list"));
  assert.ok(bb.readBookingForm(biz({ industry: "Telecoms", rcNumber: "ABC" })).errors.some((e) => /CAC number/.test(e)));
  assert.ok(bb.readBookingForm(biz({ industry: "Telecoms", website: "javascript:alert(1)" })).errors.some((e) => /company website/.test(e)));
  assert.ok(bb.readBookingForm(biz({ industry: "Telecoms", website: "/events" })).errors.some((e) => /company website/.test(e)));
  // Organizers don't have to fill the company details
  assert.deepEqual(bb.readBookingForm(goodForm(), new Date("2026-12-30T10:00:00Z")).errors, []);
  assert.equal(bb.cacNumber("BN 765432"), "BN765432");
  assert.equal(bb.cacNumber("1234567"), "RC1234567");
  assert.equal(bb.cacNumber(""), "");
  assert.equal(bb.cacNumber("RC12"), null);
});

test("a run gets its full days from when it starts, never in the past", () => {
  const now = new Date("2026-12-30T12:00:00Z");
  const booking = { plan: { days: 7 }, preferredStart: new Date("2027-01-02T09:00:00Z") };
  const s1 = bb.scheduleFor(booking, null, now);
  assert.equal(s1.startsAt.toISOString(), "2027-01-02T09:00:00.000Z");
  assert.equal(s1.endsAt.toISOString(), "2027-01-09T09:00:00.000Z");
  const s2 = bb.scheduleFor({ plan: { days: 14 } }, new Date("2026-12-01"), now);
  assert.equal(s2.startsAt.toISOString(), now.toISOString());
  assert.equal(s2.endsAt - s2.startsAt, 14 * 24 * 3600 * 1000);

  const live = { status: "APPROVED", paused: false, startsAt: new Date("2026-12-29"), endsAt: new Date("2027-01-05") };
  assert.equal(bb.isLive(live, now), true);
  assert.equal(bb.statusLabel(live, now), "Live");
  assert.equal(bb.isLive({ ...live, paused: true }, now), false);
  assert.equal(bb.statusLabel({ ...live, startsAt: new Date("2027-01-01") }, now), "Scheduled");
});

test("the private link token is checked exactly", () => {
  const token = bb.newAccessToken();
  const booking = { accessTokenHash: bb.hashToken(token) };
  assert.equal(bb.tokenMatches(booking, token), true);
  assert.equal(bb.tokenMatches(booking, token + "x"), false);
  assert.equal(bb.tokenMatches(booking, ""), false);
  assert.match(bb.newReference(), /^TFAD-[A-F0-9]{16}$/);
});

test("payment: a short amount is not accepted, a full one moves to review once", async () => {
  const doc = { _id: "b1", reference: "TFAD-1", status: "PENDING_PAYMENT", amount: 75000, plan: { name: "Basic", days: 7 }, contact: { email: "a@b.co", company: "X" }, creative: { headline: "Hi" }, audience: "organizer" };
  const orig = { f: BillboardBooking.findOne, u: BillboardBooking.updateOne, fu: BillboardBooking.findOneAndUpdate };
  const writes = [];
  BillboardBooking.findOne = async () => ({ ...doc });
  BillboardBooking.updateOne = async (q, u) => { writes.push(u.$set.status); return { modifiedCount: 1 }; };
  let calls = 0;
  BillboardBooking.findOneAndUpdate = async (q, u) => { calls += 1; return calls === 1 ? { ...doc, ...u.$set } : null; };
  try {
    const short = await quiet(() => bb.markBookingPaid("TFAD-1", { amountKobo: 7_499_900, currency: "NGN" }));
    assert.deepEqual(short, { ok: false, reason: "amount" });
    assert.deepEqual(writes, ["UNDERPAID"]);

    const paid = await quiet(() => bb.markBookingPaid("TFAD-1", { amountKobo: 7_500_000, currency: "NGN", channel: "card" }));
    assert.equal(paid.ok, true);
    assert.equal(paid.booking.status, "PAID");
    const again = await quiet(() => bb.markBookingPaid("TFAD-1", { amountKobo: 7_500_000, currency: "NGN" }));
    assert.equal(again.already, true, "the second confirmation changes nothing");
  } finally {
    Object.assign(BillboardBooking, { findOne: orig.f, updateOne: orig.u, findOneAndUpdate: orig.fu });
  }
});

test("revenue page: advert payments get their own line, parts still add up", () => {
  const r = buildRevenueBreakdown({
    transactions: [
      { reference: "TFAD-AAAA", status: "success", currency: "NGN", amountKobo: 7_500_000, feesKobo: 200_000 },
      { reference: "MYSTERY", status: "success", currency: "NGN", amountKobo: 100_000, feesKobo: 1_500 },
    ],
    advertsByRef: new Map([["TFAD-AAAA", { reference: "TFAD-AAAA", contact: { company: "Wrap" }, plan: { name: "Basic" } }]]),
    from: "2026-01-01T00:00:00Z", to: "2026-12-31T00:00:00Z",
  });
  assert.equal(r.collected.parts.advertBookings, 75000);
  assert.equal(r.headline.advertRevenue, 75000);
  assert.equal(r.collected.advertBookingCount, 1);
  assert.equal(r.collected.parts.unmatched, 1000);
  assert.equal(r.collected.partsAddUp, true);
});
