import test from "node:test";
import assert from "node:assert/strict";
import express from "express";
import { stripOperatorKeys, queryGuard } from "../src/middlewares/queryGuard.middleware.js";

test("removes $ keys at every depth and keeps normal data", () => {
  const { value, removed } = stripOperatorKeys({
    reference: { $regex: "^a" },
    email: "a@b.co",
    items: [{ qty: 2, $where: "1" }, "x"],
    nested: { ok: true, deep: { $ne: null, keep: 1 } },
  });
  assert.equal(removed, 3);
  assert.deepEqual(value, {
    reference: {},
    email: "a@b.co",
    items: [{ qty: 2 }, "x"],
    nested: { ok: true, deep: { keep: 1 } },
  });
});

test("removes prototype-changing keys", () => {
  const body = JSON.parse('{"__proto__":{"isAdmin":true},"constructor":{"x":1},"name":"ok"}');
  const { value, removed } = stripOperatorKeys(body);
  assert.equal(removed, 2);
  assert.deepEqual(value, { name: "ok" });
  assert.equal({}.isAdmin, undefined);
  assert.equal(value.isAdmin, undefined);
});

test("leaves plain values, dates and raw webhook bytes alone", () => {
  const buf = Buffer.from('{"$x":1}');
  const date = new Date(0);
  assert.equal(stripOperatorKeys(buf).value, buf);
  assert.equal(stripOperatorKeys(date).value, date);
  assert.equal(stripOperatorKeys("$regex").value, "$regex");
  assert.equal(stripOperatorKeys(null).value, null);
});

test("blocks the ticket-reference attack through a real Express server", async () => {
  const app = express();
  app.use("/raw", express.raw({ type: "application/json" }));
  app.use(express.json());
  app.use(queryGuard);
  app.post("/echo", (req, res) => res.json({ body: req.body, query: req.query }));
  app.post("/raw", (req, res) => res.json({ isBuffer: Buffer.isBuffer(req.body), text: req.body.toString() }));
  const server = app.listen(0);
  const base = `http://127.0.0.1:${server.address().port}`;
  const warn = console.warn;
  console.warn = () => {};
  try {
    const r = await fetch(`${base}/echo?ref[$ne]=x&page=2`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ reference: { $regex: "^a" }, email: "a@b.co" }),
    });
    const out = await r.json();
    assert.deepEqual(out.body, { reference: {}, email: "a@b.co" });
    // Express 5 keeps "ref[$ne]" as a plain text key, never an operator object
    assert.deepEqual(out.query, { "ref[$ne]": "x", page: "2" });
    assert.equal(typeof out.query["ref[$ne]"], "string");

    const raw = await fetch(`${base}/raw`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: '{"$keep":"signature needs exact bytes"}',
    });
    assert.deepEqual(await raw.json(), { isBuffer: true, text: '{"$keep":"signature needs exact bytes"}' });
  } finally {
    console.warn = warn;
    server.close();
  }
});

test("ticket email route refuses a non-text reference before any lookup", async () => {
  const { sendTicketViaEmail } = await import("../src/controllers/ticket.controller.js");
  const call = (body) =>
    new Promise((resolve) => {
      const res = {
        statusCode: 200,
        status(c) { this.statusCode = c; return this; },
        json(b) { resolve({ status: this.statusCode, body: b }); },
      };
      sendTicketViaEmail({ body }, res);
    });
  assert.equal((await call({ reference: { $regex: "^a" }, email: "a@b.co" })).status, 400);
  assert.equal((await call({ reference: ["abc"], email: "a@b.co" })).status, 400);
  assert.equal((await call({ reference: "abc", email: { $ne: "" } })).status, 400);
  assert.equal((await call({ reference: "abc", email: "not-an-email" })).status, 400);
  assert.equal((await call({ reference: "x".repeat(201), email: "a@b.co" })).status, 400);
});
