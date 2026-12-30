import test from "node:test";
import assert from "node:assert/strict";
import mongoose from "mongoose";

const quota = await import("../src/services/emailQuota.service.js");
const { sendEmail } = await import("../src/services/emailProviders.service.js");
const EmailUsage = (await import("../src/models/EmailUsage.js")).default;
const svc = await import("../src/services/withdrawalCode.service.js");

const quiet = async (fn) => {
  const [w, e, l] = [console.warn, console.error, console.log];
  console.warn = console.error = console.log = () => {};
  try { return await fn(); } finally { Object.assign(console, { warn: w, error: e, log: l }); }
};

/* In-memory stand-in for the EmailUsage collection, with Mongo's
   behaviour for a conditional upsert on a unique index */
function fakeUsage() {
  const rows = new Map();
  const orig = { f: EmailUsage.findOneAndUpdate, u: EmailUsage.updateOne };
  EmailUsage.findOneAndUpdate = async (filter, update) => {
    const key = `${filter.day}|${filter.provider}`;
    const row = rows.get(key);
    if (row && !(row.count < filter.count.$lt)) {
      throw Object.assign(new Error("E11000 duplicate key"), { code: 11000 });
    }
    const next = { count: (row?.count || 0) + update.$inc.count };
    rows.set(key, next);
    return next;
  };
  EmailUsage.updateOne = async (filter, update) => {
    const row = rows.get(`${filter.day}|${filter.provider}`);
    if (row && row.count > 0) row.count += update.$inc.count;
  };
  Object.defineProperty(mongoose.connection, "readyState", { get: () => 1, configurable: true });
  return {
    count: (provider) => rows.get(`${quota.dayKey()}|${provider}`)?.count || 0,
    restore() {
      EmailUsage.findOneAndUpdate = orig.f;
      EmailUsage.updateOne = orig.u;
      delete mongoose.connection.readyState;
    },
  };
}

/* One email provider (Resend over fetch) with a small daily limit */
function fakeProvider({ limit, fail = false }) {
  const env = { ...process.env };
  for (const k of Object.keys(process.env)) {
    if (/^(SMTP_|MAILJET_|MAILTRAP_|INFOBIP_|SENDPULSE_|SENDGRID_|MAILGUN_|RESEND_)/.test(k)) delete process.env[k];
  }
  Object.assign(process.env, { RESEND_API_KEY: "re_test", EMAIL_PROVIDER: "resend", EMAIL_DAILY_LIMITS: `resend=${limit}` });
  delete process.env.WITHDRAWAL_EMAIL_RESERVE;
  const sent = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url, opts) => {
    if (String(url).includes("api.resend.com")) {
      if (fail) return new Response("{}", { status: 500, statusText: "down" });
      sent.push(JSON.parse(opts.body).subject);
      return new Response(JSON.stringify({ id: "x" }), { status: 200 });
    }
    return realFetch(url, opts);
  };
  return { sent, restore: () => { globalThis.fetch = realFetch; process.env = env; } };
}

test("limits come from EMAIL_DAILY_LIMITS or the published free plans", () => {
  const env = { ...process.env };
  try {
    process.env.EMAIL_DAILY_LIMITS = "smtp=500, mailjet:150";
    assert.equal(quota.dailyLimit("smtp"), 500);
    assert.equal(quota.dailyLimit("mailjet"), 150);
    process.env.EMAIL_DAILY_LIMITS = "";
    process.env.SMTP_HOST = "smtp-relay.brevo.com";
    assert.equal(quota.dailyLimit("smtp"), 300);
    process.env.SMTP_HOST = "smtp.example.com";
    assert.equal(quota.dailyLimit("smtp"), null);
    assert.equal(quota.dailyLimit("resend"), null);
    delete process.env.WITHDRAWAL_EMAIL_RESERVE;
    assert.equal(quota.withdrawalReserve(), 10);
    process.env.WITHDRAWAL_EMAIL_RESERVE = "25";
    assert.equal(quota.withdrawalReserve(), 25);
    process.env.WITHDRAWAL_EMAIL_RESERVE = "lots";
    assert.equal(quota.withdrawalReserve(), 10);
  } finally {
    process.env = env;
  }
});

test("ticket emails stop 10 short of the limit; withdrawal codes use the last 10", async () => {
  const usage = fakeUsage();
  const mail = fakeProvider({ limit: 15 });
  try {
    await quiet(async () => {
      for (let i = 1; i <= 8; i++) {
        const r = await sendEmail({ to: "guest@example.com", subject: `ticket ${i}`, html: "x" });
        assert.equal(r.success, i <= 5, `ticket ${i}`);
        if (i > 5) assert.equal(r.dailyLimitReached, true);
      }
      for (let i = 1; i <= 11; i++) {
        const r = await sendEmail({ to: "org@example.com", subject: `code ${i}`, html: "x", priority: true });
        assert.equal(r.success, i <= 10, `code ${i}`);
      }
    });
    assert.deepEqual(mail.sent, [
      "ticket 1", "ticket 2", "ticket 3", "ticket 4", "ticket 5",
      ...Array.from({ length: 10 }, (_, i) => `code ${i + 1}`),
    ]);
    assert.equal(usage.count("resend"), 15);
  } finally {
    mail.restore();
    usage.restore();
  }
});

test("a send the provider rejects gives its slot back", async () => {
  const usage = fakeUsage();
  const mail = fakeProvider({ limit: 15, fail: true });
  try {
    const r = await quiet(() => sendEmail({ to: "guest@example.com", subject: "ticket", html: "x" }));
    assert.equal(r.success, false);
    assert.equal(r.dailyLimitReached, false);
    assert.equal(usage.count("resend"), 0);
  } finally {
    mail.restore();
    usage.restore();
  }
});

test("without a known limit or a database, email is never held back", async () => {
  const mail = fakeProvider({ limit: 15 });
  try {
    // database not connected: counter skipped
    assert.deepEqual(await quota.claimSlot("resend"), { ok: true, counted: false });
    process.env.EMAIL_DAILY_LIMITS = "";
    const usage = fakeUsage();
    try {
      assert.deepEqual(await quota.claimSlot("resend"), { ok: true, counted: false });
    } finally {
      usage.restore();
    }
  } finally {
    mail.restore();
  }
});

test("withdrawal code emails are sent as priority", async () => {
  const usage = fakeUsage();
  const mail = fakeProvider({ limit: 10 }); // the whole allowance is the reserve
  try {
    const ticket = await quiet(() => sendEmail({ to: "guest@example.com", subject: "ticket", html: "x" }));
    assert.equal(ticket.success, false);
    const d = await quiet(() => svc.deliverWithdrawalCode({
      user: { email: "org@example.com" },
      code: "123456",
      withdrawal: { _id: "w1", netAmount: 1000, bankDetails: { bankName: "B", accountNumber: "0123456789", accountName: "A" } },
    }));
    assert.equal(d.email, true);
    assert.equal(mail.sent.length, 1);
    assert.match(mail.sent[0], /123456/);
  } finally {
    mail.restore();
    usage.restore();
  }
});
