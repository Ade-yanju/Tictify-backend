import test from "node:test";
import assert from "node:assert/strict";

const { AD_LEVELS, levelOf, liveShares, pickByLevel, adminCreateAd } = await import("../src/controllers/ad.controller.js");

test("levels and their shares", () => {
  assert.deepEqual(Object.entries(AD_LEVELS).map(([k, v]) => [k, v.label, v.shares]), [["low", "Low", 1], ["normal", "Normal", 2], ["high", "High", 4], ["top", "Top", 8]]);
  assert.equal(levelOf({}), "normal", "older ads without a level count as Normal");
  assert.equal(levelOf({ level: "bogus" }), "normal");
});

test("each live pop-up's share follows its level", () => {
  const ads = [{ _id: "t", level: "top" }, { _id: "h", level: "high" }, { _id: "n" }, { _id: "l", level: "low" }];
  assert.deepEqual(liveShares(ads), { t: 53.3, h: 26.7, n: 13.3, l: 6.7 }); // 8, 4, 2, 1 of 15
  assert.deepEqual(liveShares([{ _id: "a", level: "low" }]), { a: 100 });
});

test("the pick lands on each ad in proportion to its shares", () => {
  const ads = [{ _id: "t", level: "top" }, { _id: "l", level: "low" }]; // 8 + 1 = 9 shares
  const counts = { t: 0, l: 0 };
  for (let i = 0; i < 900; i++) counts[pickByLevel(ads, () => (i + 0.5) / 900)._id] += 1;
  assert.deepEqual(counts, { t: 800, l: 100 });
  assert.equal(pickByLevel([]), null);
});

test("an unknown level is refused when saving", async () => {
  const res = { code: 0, body: null, status(c) { this.code = c; return this; }, json(b) { this.body = b; return this; } };
  await adminCreateAd({ body: { title: "X", imageUrl: "https://res.cloudinary.com/x/a.jpg", destinationUrl: "/events", level: "urgent" }, user: {} }, res);
  assert.equal(res.code, 400);
  assert.match(res.body.message, /priority level/);
});
