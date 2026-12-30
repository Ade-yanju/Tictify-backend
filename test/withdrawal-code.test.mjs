import test from "node:test";
import assert from "node:assert/strict";

process.env.JWT_SECRET = process.env.JWT_SECRET || "test-secret";
const svc = await import("../src/services/withdrawalCode.service.js");
const WhatsAppSession = (await import("../src/models/WhatsAppSession.js")).default;
const Withdrawal = (await import("../src/models/Withdrawal.js")).default;
const User = (await import("../src/models/User.js")).default;
const { updateProfile } = await import("../src/controllers/auth.controller.js");

const quiet = async (fn) => {
  const [w, e, l] = [console.warn, console.error, console.log];
  console.warn = console.error = console.log = () => {};
  try { return await fn(); } finally { Object.assign(console, { warn: w, error: e, log: l }); }
};
const lean = (doc) => ({ select: () => ({ lean: async () => doc }) });

/* Pretend WhatsApp is set up and capture what would be sent */
function fakeWhatsApp() {
  const sent = [];
  const env = { ...process.env };
  Object.assign(process.env, { WHATSAPP_ACCESS_TOKEN: "t0ken", WHATSAPP_PHONE_NUMBER_ID: "123", WHATSAPP_VERIFY_TOKEN: "v" });
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url, opts) => {
    if (String(url).includes("graph.facebook.com")) {
      sent.push(JSON.parse(opts.body));
      return new Response(JSON.stringify({ messages: [{ id: "x" }] }), { status: 200 });
    }
    return realFetch(url, opts);
  };
  return { sent, restore: () => { globalThis.fetch = realFetch; process.env = env; } };
}

test("only a verified number receives codes", () => {
  assert.equal(svc.verifiedWhatsApp({ whatsapp: "2348108769456" }), null);
  assert.equal(svc.verifiedWhatsApp({ whatsapp: "2348108769456", whatsappVerifiedAt: new Date() }), "2348108769456");
  assert.equal(svc.verifiedWhatsApp({ whatsapp: "", whatsappVerifiedAt: new Date() }), null);
  assert.equal(svc.maskPhone("2348108769456"), "····9456");
});

test("the message says where the code went", () => {
  const base = { emailMasked: "vi•••@gmail.com", phoneMasked: "····9456" };
  assert.match(svc.deliveryMessage({ ...base, email: true, whatsapp: true, whatsappLinked: true }), /email .* and WhatsApp/);
  assert.match(svc.deliveryMessage({ ...base, email: false, whatsapp: true, whatsappLinked: true }), /to WhatsApp \(····9456\)\. Email is unavailable/);
  assert.match(svc.deliveryMessage({ ...base, email: false, whatsapp: false, whatsappLinked: true }), /Send CODE to Tictify on WhatsApp from ····9456/);
  assert.match(svc.deliveryMessage({ ...base, email: false, whatsapp: false, whatsappLinked: false }), /link your WhatsApp/);
});

test("WhatsApp uses the approved template when it is set up", async () => {
  const wa = fakeWhatsApp();
  process.env.WHATSAPP_OTP_TEMPLATE_NAME = "withdrawal_code";
  try {
    const r = await svc.sendCodeOnWhatsApp("2348108769456", "482913", "text");
    assert.deepEqual(r, { sent: true, via: "template" });
    assert.equal(wa.sent[0].type, "template");
    assert.equal(wa.sent[0].template.name, "withdrawal_code");
    assert.equal(wa.sent[0].template.components[0].parameters[0].text, "482913");
    assert.equal(wa.sent[0].template.components[1].parameters[0].text, "482913");
  } finally { wa.restore(); }
});

test("without a template, a chat message goes only inside the 24-hour window", async () => {
  const wa = fakeWhatsApp();
  delete process.env.WHATSAPP_OTP_TEMPLATE_NAME;
  const orig = WhatsAppSession.findOne;
  try {
    WhatsAppSession.findOne = () => lean({ updatedAt: new Date(Date.now() - 2 * 3600_000) });
    const recent = await svc.sendCodeOnWhatsApp("2348108769456", "482913", "🔐 code 482913");
    assert.deepEqual(recent, { sent: true, via: "chat" });
    assert.equal(wa.sent.at(-1).type, "text");
    assert.match(wa.sent.at(-1).text.body, /482913/);

    const before = wa.sent.length;
    WhatsAppSession.findOne = () => lean({ updatedAt: new Date(Date.now() - 30 * 3600_000) });
    const stale = await svc.sendCodeOnWhatsApp("2348108769456", "482913", "x");
    assert.equal(stale.sent, false);
    assert.equal(wa.sent.length, before, "nothing sent outside the window");
  } finally { WhatsAppSession.findOne = orig; wa.restore(); }
});

test("one code goes to email and WhatsApp together; email down still works", async () => {
  const wa = fakeWhatsApp();
  process.env.WHATSAPP_OTP_TEMPLATE_NAME = "withdrawal_code";
  try {
    // No email service is set up in tests, so email fails like an outage
    const d = await quiet(() => svc.deliverWithdrawalCode({
      user: { email: "victor@example.com", whatsapp: "2348108769456", whatsappVerifiedAt: new Date() },
      code: "777111",
      withdrawal: { _id: "w1", netAmount: 9900, bankDetails: { bankName: "GTBank", accountNumber: "0123456789", accountName: "A B" } },
      usedBefore: true,
    }));
    assert.equal(d.email, false);
    assert.equal(d.whatsapp, true);
    assert.equal(wa.sent[0].template.components[0].parameters[0].text, "777111");
    assert.match(svc.deliveryMessage(d), /to WhatsApp \(····9456\)/);

    // Unverified number: no WhatsApp message at all
    const n = wa.sent.length;
    const d2 = await quiet(() => svc.deliverWithdrawalCode({
      user: { email: "victor@example.com", whatsapp: "2348108769456" },
      code: "777222",
      withdrawal: { _id: "w2", netAmount: 9900, bankDetails: {} },
    }));
    assert.equal(d2.whatsapp, false);
    assert.equal(d2.whatsappLinked, false);
    assert.equal(wa.sent.length, n);
  } finally { delete process.env.WHATSAPP_OTP_TEMPLATE_NAME; wa.restore(); }
});

test("new codes are capped per withdrawal", async () => {
  const [fo, fou] = [Withdrawal.findOne, Withdrawal.findOneAndUpdate];
  try {
    const pending = { _id: "w1", otpResends: 1, netAmount: 100, bankDetails: {} };
    Withdrawal.findOne = () => ({ sort: () => ({ select: async () => pending }) });
    let update;
    Withdrawal.findOneAndUpdate = (q, u) => { update = u; return { select: async () => ({ ...pending, otpExpires: new Date(Date.now() + 600000) }) }; };
    const ok = await svc.refreshWithdrawalCode({ organizerId: "u1" });
    assert.equal(ok.ok, true);
    assert.match(ok.code, /^\d{6}$/);
    assert.equal(update.$set.otpHash, svc.hashCode(ok.code));
    assert.equal(update.$set.otpAttempts, 0);
    assert.deepEqual(update.$inc, { otpResends: 1 });

    pending.otpResends = svc.MAX_CODE_RESENDS;
    const capped = await svc.refreshWithdrawalCode({ organizerId: "u1" });
    assert.equal(capped.ok, false);
    assert.equal(capped.status, 429);

    Withdrawal.findOne = () => ({ sort: () => ({ select: async () => null }) });
    assert.equal((await svc.refreshWithdrawalCode({ organizerId: "u1" })).status, 404);
  } finally { Object.assign(Withdrawal, { findOne: fo, findOneAndUpdate: fou }); }
});

test("CODE on WhatsApp: only the verified number gets a code", async () => {
  const [ufo, wfo, wfou, wex] = [User.findOne, Withdrawal.findOne, Withdrawal.findOneAndUpdate, Withdrawal.exists];
  try {
    let asked;
    User.findOne = (q) => { asked = q; return { select: async () => null }; };
    const refused = await svc.codeReplyForWhatsApp("2348108769456");
    assert.match(refused, /only sent to the WhatsApp number linked/);
    assert.deepEqual(asked.whatsappVerifiedAt, { $ne: null });

    User.findOne = () => ({ select: async () => ({ _id: "u1" }) });
    const pending = { _id: "w1", otpResends: 0, netAmount: 9900, bankDetails: { bankName: "GTBank", accountNumber: "0123456789" } };
    Withdrawal.findOne = () => ({ sort: () => ({ select: async () => pending }) });
    Withdrawal.findOneAndUpdate = () => ({ select: async () => ({ ...pending, otpExpires: new Date(Date.now() + 600000) }) });
    Withdrawal.exists = async () => null;
    const reply = await quiet(() => svc.codeReplyForWhatsApp("2348108769456"));
    assert.match(reply, /Tictify withdrawal code: \d{6}/);
    assert.match(reply, /never been used/);
  } finally { Object.assign(User, { findOne: ufo }); Object.assign(Withdrawal, { findOne: wfo, findOneAndUpdate: wfou, exists: wex }); }
});

test("changing the WhatsApp number on the website removes its verified stamp", async () => {
  const [fbi, fo] = [User.findById, User.findOne];
  const doc = { _id: "u1", whatsapp: "2348108769456", whatsappVerifiedAt: new Date(), save: async () => {} };
  User.findById = async () => doc;
  User.findOne = async () => null;
  const call = (body) => new Promise((resolve) => updateProfile({ user: { id: "u1" }, body }, {
    statusCode: 200, status(c) { this.statusCode = c; return this; }, json(b) { resolve({ status: this.statusCode, body: b }); },
  }));
  try {
    await call({ whatsapp: "08108769456" }); // same number, local format
    assert.ok(doc.whatsappVerifiedAt, "same number stays verified");
    await call({ whatsapp: "08031234567" });
    assert.equal(doc.whatsapp, "2348031234567");
    assert.equal(doc.whatsappVerifiedAt, undefined);
  } finally { Object.assign(User, { findById: fbi, findOne: fo }); }
});
