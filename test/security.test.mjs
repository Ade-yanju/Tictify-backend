import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import express from "express";
import jwt from "jsonwebtoken";
import bcrypt from "bcryptjs";

process.env.JWT_SECRET = process.env.JWT_SECRET || "test-secret-for-security-tests";
process.env.CRON_SECRET = "cron-secret-value";

const { signUserToken, tokenRejection } = await import("../src/utils/sessionToken.js");
const { securityHeaders, overallLimiter, isUnlimitedPath, OVERALL_LIMIT } = await import("../src/middlewares/security.middleware.js");
const User = (await import("../src/models/User.js")).default;
const auth = await import("../src/controllers/auth.controller.js");
const { authenticate } = await import("../src/middlewares/auth.middleware.js");

const quiet = async (fn) => {
  const [w, e] = [console.warn, console.error];
  console.warn = () => {};
  console.error = () => {};
  try { return await fn(); } finally { console.warn = w; console.error = e; }
};

function fakeRes() {
  return new Promise((resolve) => {
    const res = {
      statusCode: 200,
      status(c) { this.statusCode = c; return this; },
      json(b) { resolve({ status: this.statusCode, body: b }); },
    };
    resolve.res = res;
    fakeRes.last = res;
  });
}
async function call(handler, req) {
  const p = fakeRes();
  await handler(req, fakeRes.last, () => {});
  return p;
}
/* A query whose .select() resolves to doc, like Mongoose's chain */
const chain = (doc) => ({ select: () => Promise.resolve(doc), then: (r) => r(doc) });

test("admin sessions last 12 hours, other users 7 days", () => {
  const a = jwt.decode(signUserToken({ _id: "a1", role: "admin", tokenVersion: 2 }));
  const o = jwt.decode(signUserToken({ _id: "o1", role: "organizer" }));
  assert.equal(a.exp - a.iat, 12 * 3600);
  assert.equal(o.exp - o.iat, 7 * 24 * 3600);
  assert.equal(a.tv, 2);
  assert.equal(o.tv, 0);
});

test("old tokens without a version still work; changed passwords end sessions", () => {
  assert.equal(tokenRejection({ id: "x" }, { tokenVersion: 0 }), null);
  assert.equal(tokenRejection({ id: "x" }, {}), null);
  assert.equal(tokenRejection({ id: "x", tv: 1 }, { tokenVersion: 1 }), null);
  assert.match(tokenRejection({ id: "x", tv: 0 }, { tokenVersion: 1 }), /password changed/);
  assert.match(tokenRejection({ id: "x", purpose: "admin-login" }, { tokenVersion: 0 }), /Invalid token/);
});

test("the admin code step's challenge token cannot be used as a login", async () => {
  const admin = { _id: "a1", role: "admin", isActive: true, tokenVersion: 0 };
  const orig = User.findById;
  User.findById = () => chain(admin);
  try {
    const challenge = jwt.sign({ id: "a1", purpose: "admin-login", tv: 0 }, process.env.JWT_SECRET, { expiresIn: "10m" });
    const r = await call(authenticate, { headers: { authorization: `Bearer ${challenge}` } });
    assert.equal(r.status, 401);

    const old = jwt.sign({ id: "a1", role: "admin", tv: 0 }, process.env.JWT_SECRET);
    admin.tokenVersion = 1;
    const r2 = await call(authenticate, { headers: { authorization: `Bearer ${old}` } });
    assert.equal(r2.status, 401);
    assert.match(r2.body.message, /password changed/);
  } finally {
    User.findById = orig;
  }
});

test("a locked account is refused before the password is even checked", async () => {
  const orig = User.findOne;
  let compared = false;
  const origCompare = bcrypt.compare;
  bcrypt.compare = async () => { compared = true; return false; };
  User.findOne = () => chain({ _id: "u1", role: "organizer", passwordHash: "x", loginLockedUntil: new Date(Date.now() + 5 * 60000) });
  try {
    const r = await call(auth.login, { body: { email: "a@b.co", password: "whatever" } });
    assert.equal(r.status, 429);
    assert.equal(r.body.locked, true);
    assert.match(r.body.message, /locked for 5 more minutes/);
    assert.equal(compared, false);
  } finally {
    User.findOne = orig;
    bcrypt.compare = origCompare;
  }
});

test("the 10th wrong password in a row locks the account", async () => {
  const [fo, foau, uo] = [User.findOne, User.findOneAndUpdate, User.updateOne];
  const hash = await bcrypt.hash("right-password", 4);
  let failures = 8;
  let lockSet = null;
  User.findOne = () => chain({ _id: "u1", role: "organizer", passwordHash: hash, loginFailures: failures });
  User.findOneAndUpdate = () => ({ select: async () => ({ loginFailures: ++failures }) });
  User.updateOne = async (q, u) => { if (u.$set?.loginLockedUntil) lockSet = u.$set; };
  try {
    const r9 = await quiet(() => call(auth.login, { body: { email: "a@b.co", password: "wrong" } }));
    assert.equal(r9.status, 401);
    const r10 = await quiet(() => call(auth.login, { body: { email: "a@b.co", password: "wrong" } }));
    assert.equal(r10.status, 429);
    assert.equal(lockSet.loginFailures, 0);
    assert.ok(lockSet.loginLockedUntil > new Date());
  } finally {
    Object.assign(User, { findOne: fo, findOneAndUpdate: foau, updateOne: uo });
  }
});

test("a non-text password is refused, not crashed on", async () => {
  const r = await call(auth.login, { body: { email: "a@b.co", password: { $ne: "" } } });
  assert.equal(r.status, 401);
});

test("admin password alone gives no session; email failure is reported", async () => {
  const [fo, uo] = [User.findOne, User.updateOne];
  const hash = await bcrypt.hash("admin-password", 4);
  let codeStored = null;
  User.findOne = () => chain({ _id: "a1", role: "admin", email: "boss@tictify.ng", passwordHash: hash });
  User.updateOne = async (q, u) => { if (u.$set?.adminOtpHash) codeStored = u.$set; };
  const old2fa = process.env.ADMIN_2FA;
  try {
    // No email service is set up in tests, so the code can't be sent
    const r = await quiet(() => call(auth.login, { body: { email: "boss@tictify.ng", password: "admin-password" } }));
    assert.equal(r.status, 503);
    assert.equal(r.body.token, undefined);
    assert.ok(codeStored.adminOtpHash);
    assert.equal(codeStored.adminOtpAttempts, 0);

    // Emergency switch: ADMIN_2FA=off logs straight in
    process.env.ADMIN_2FA = "off";
    const r2 = await call(auth.login, { body: { email: "boss@tictify.ng", password: "admin-password" } });
    assert.equal(r2.status, 200);
    assert.ok(r2.body.token);
  } finally {
    Object.assign(User, { findOne: fo, updateOne: uo });
    if (old2fa === undefined) delete process.env.ADMIN_2FA; else process.env.ADMIN_2FA = old2fa;
  }
});

test("admin code step: right code gives a 12-hour session, wrong codes run out", async () => {
  const [fo, uo] = [User.findOne, User.updateOne];
  const doc = {
    _id: "a1", role: "admin", isActive: true, tokenVersion: 0, email: "boss@tictify.ng",
    adminOtpHash: crypto.createHash("sha256").update("123456").digest("hex"),
    adminOtpExpires: new Date(Date.now() + 60000), adminOtpAttempts: 0,
  };
  User.findOne = () => chain(doc);
  User.updateOne = async (q, u) => { if (u.$set?.adminOtpAttempts !== undefined) doc.adminOtpAttempts = u.$set.adminOtpAttempts; };
  const challenge = jwt.sign({ id: "a1", purpose: "admin-login", tv: 0 }, process.env.JWT_SECRET, { expiresIn: "10m" });
  try {
    // a normal login token is not a challenge
    const normal = signUserToken({ _id: "a1", role: "admin" });
    assert.equal((await call(auth.verifyAdminLogin, { body: { challenge: normal, code: "123456" } })).status, 401);

    const wrong = await call(auth.verifyAdminLogin, { body: { challenge, code: "000000" } });
    assert.equal(wrong.status, 400);
    assert.match(wrong.body.message, /4 attempts left/);

    const ok = await quiet(() => call(auth.verifyAdminLogin, { body: { challenge, code: "123456" }, ip: "1.2.3.4" }));
    assert.equal(ok.status, 200);
    const t = jwt.decode(ok.body.token);
    assert.equal(t.role, "admin");
    assert.equal(t.exp - t.iat, 12 * 3600);

    doc.adminOtpAttempts = 4;
    const last = await call(auth.verifyAdminLogin, { body: { challenge, code: "000001" } });
    assert.equal(last.status, 401);
    assert.equal(last.body.expired, true);
  } finally {
    Object.assign(User, { findOne: fo, updateOne: uo });
  }
});

test("security headers are set and QR images can still load on other sites", async () => {
  const app = express();
  app.use(securityHeaders);
  app.get("/x", (req, res) => res.json({ ok: true }));
  const server = app.listen(0);
  try {
    const r = await fetch(`http://127.0.0.1:${server.address().port}/x`);
    assert.equal(r.headers.get("x-content-type-options"), "nosniff");
    assert.equal(r.headers.get("x-frame-options"), "DENY");
    assert.equal(r.headers.get("cross-origin-resource-policy"), "cross-origin");
    assert.match(r.headers.get("content-security-policy"), /default-src 'none'/);
    assert.equal(r.headers.get("x-powered-by"), null);
  } finally {
    server.close();
  }
});

test("overall limit skips callbacks, gates and QR images", () => {
  for (const p of ["/api/webhooks/paystack", "/api/webhooks/paystack/transfer-approval", "/api/payments/webhook",
    "/api/whatsapp/webhook", "/api/tickets/scan", "/api/tickets/gate/abc", "/api/tickets/gate/manifest/abc",
    "/api/gate/login", "/api/tickets/qr/REF1", "/api/health", "/api/cron/installments"]) {
    assert.equal(isUnlimitedPath(p), true, p);
  }
  for (const p of ["/api/events", "/api/auth/login", "/api/tickets/send-email", "/api/webhooksX"]) {
    assert.equal(isUnlimitedPath(p), false, p);
  }
});

test("overall limit refuses one address after the limit, but not skipped paths", async () => {
  const app = express();
  app.use(overallLimiter);
  app.get("/api/events", (req, res) => res.json({ ok: true }));
  app.get("/api/tickets/qr/:r", (req, res) => res.json({ ok: true }));
  const server = app.listen(0);
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    for (let i = 0; i < OVERALL_LIMIT; i += 100) {
      const batch = await Promise.all(Array.from({ length: 100 }, () => fetch(`${base}/api/events`).then((r) => r.status)));
      assert.ok(batch.every((s) => s === 200));
    }
    assert.equal((await fetch(`${base}/api/events`)).status, 429);
    assert.equal((await fetch(`${base}/api/tickets/qr/ABC`)).status, 200);
  } finally {
    server.close();
  }
});

test("cron secret is accepted only in the header", async () => {
  const cron = (await import("../src/routes/cron.routes.js")).default;
  const app = express();
  app.use("/api/cron", cron);
  const server = app.listen(0);
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    assert.equal((await fetch(`${base}/api/cron/event-reminders?secret=cron-secret-value`)).status, 401);
    assert.equal((await fetch(`${base}/api/cron/event-reminders`, { headers: { "x-cron-secret": "wrong-secret-value" } })).status, 401);
  } finally {
    server.close();
  }
});
