import test from "node:test";
import assert from "node:assert/strict";
import zlib from "node:zlib";
import express from "express";

const { singleImage, assertSafeImage, detectImageType, uploadSafeImage, safeImageUrl } = await import("../src/utils/imageUpload.js");
const cloudinary = (await import("../src/config/cloudinary.js")).default;

/* ---------- real, tiny images built byte by byte ---------- */
function crc32(buf) {
  let c, crc = 0xffffffff;
  for (const b of buf) { c = (crc ^ b) & 0xff; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; crc = (crc >>> 8) ^ c; }
  return (crc ^ 0xffffffff) >>> 0;
}
function chunk(type, data) {
  const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type, "latin1"), data]);
  const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(body));
  return Buffer.concat([len, body, crc]);
}
function png(width = 2, height = 2) {
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(width, 0); ihdr.writeUInt32BE(height, 4); ihdr[8] = 8; ihdr[9] = 2;
  const raw = Buffer.alloc((width * 3 + 1) * Math.min(height, 4));
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk("IHDR", ihdr), chunk("IDAT", zlib.deflateSync(raw)), chunk("IEND", Buffer.alloc(0))]);
}
const jpeg = (w = 640, h = 480) => Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0x01, 0x00, 0x00, 0x01, 0x00, 0x01, 0x00, 0x00,
  0xff, 0xc0, 0x00, 0x11, 0x08, h >> 8, h & 0xff, w >> 8, w & 0xff, 0x03, 0x01, 0x22, 0x00, 0x02, 0x11, 0x01, 0x03, 0x11, 0x01, 0xff, 0xd9]);
const gif = () => Buffer.concat([Buffer.from("GIF89a", "latin1"), Buffer.from([0x0a, 0x00, 0x0a, 0x00, 0x00, 0x00, 0x00]), Buffer.from([0x3b])]);
function webp(w = 300, h = 200) {
  const b = Buffer.alloc(30); b.write("RIFF", 0, "latin1"); b.writeUInt32LE(22, 4); b.write("WEBPVP8X", 8, "latin1"); b.writeUInt32LE(10, 16);
  b.writeUIntLE(w - 1, 24, 3); b.writeUIntLE(h - 1, 27, 3); return b;
}

/* ---------- a tiny app using the same middleware ---------- */
async function withApp(fn) {
  const app = express();
  app.post("/up", singleImage("image"), (req, res) => res.json({ ok: true, image: req.image || null }));
  const server = await new Promise((r) => { const s = app.listen(0, "127.0.0.1", () => r(s)); });
  const url = `http://127.0.0.1:${server.address().port}/up`;
  try { return await fn(url); } finally { server.close(); }
}
const send = (url, files) => {
  const form = new FormData();
  form.append("headline", "hi");
  for (const [field, bytes, name, type] of files) form.append(field, new Blob([bytes], { type }), name);
  return fetch(url, { method: "POST", body: form }).then(async (r) => ({ status: r.status, body: await r.json() }));
};

test("real JPEG, PNG, WebP and GIF images are accepted", async () => {
  await withApp(async (url) => {
    for (const [bytes, name, type, kind] of [[jpeg(), "a.jpg", "image/jpeg", "jpeg"], [png(), "a.png", "image/png", "png"], [webp(), "a.webp", "image/webp", "webp"], [gif(), "a.gif", "image/gif", "gif"]]) {
      const r = await send(url, [["image", bytes, name, type]]);
      assert.equal(r.status, 200, `${name}: ${JSON.stringify(r.body)}`);
      assert.equal(r.body.image.type, kind);
    }
    const r = await send(url, [["image", jpeg(1200, 900), "photo.jpg", "image/jpeg"]]);
    assert.deepEqual([r.body.image.width, r.body.image.height], [1200, 900]);
  });
});

test("disguised and dangerous files are refused", async () => {
  await withApp(async (url) => {
    const html = Buffer.from("<!doctype html><html><script>alert(document.cookie)</script></html>");
    const svg = Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"><script>alert(1)</script></svg>`);
    const exe = Buffer.concat([Buffer.from("MZ"), Buffer.alloc(200)]);
    const php = Buffer.from("<?php system($_GET['c']); ?>");
    const cases = [
      ["HTML renamed to .png", html, "cat.png", "image/png"],
      ["SVG with script", svg, "logo.svg", "image/svg+xml"],
      ["SVG claiming to be PNG", svg, "logo.png", "image/png"],
      ["Windows program as .jpg", exe, "photo.jpg", "image/jpeg"],
      ["PHP as .gif", php, "x.gif", "image/gif"],
      ["real PNG named .php", png(), "shell.php", "image/png"],
      ["real PNG sent as text/html", png(), "a.png", "text/html"],
      ["PNG with a script hidden after it", Buffer.concat([png(), Buffer.from("<script>alert(1)</script>")]), "poly.png", "image/png"],
      ["JPEG with PHP inside", Buffer.concat([jpeg(), Buffer.from("<?php echo 1; ?>")]), "poly.jpg", "image/jpeg"],
      ["PNG that unpacks to 50,000 x 50,000 pixels", png(50000, 50000), "bomb.png", "image/png"],
      ["empty file", Buffer.alloc(0), "a.png", "image/png"],
      ["over 5MB", Buffer.concat([jpeg(), Buffer.alloc(5 * 1024 * 1024)]), "big.jpg", "image/jpeg"],
    ];
    for (const [label, bytes, name, type] of cases) {
      const r = await send(url, [["image", bytes, name, type]]);
      assert.equal(r.status, 400, `${label} should be refused, got ${r.status} ${JSON.stringify(r.body)}`);
      assert.ok(r.body.message && !/stack|Error:/.test(r.body.message), `${label}: readable message`);
    }
    const two = await send(url, [["image", png(), "a.png", "image/png"], ["image", png(), "b.png", "image/png"]]);
    assert.equal(two.status, 400, "only one file");
    const other = await send(url, [["avatar", png(), "a.png", "image/png"]]);
    assert.equal(other.status, 400, "unexpected file field");
  });
});

test("the byte check never trusts the name or the declared type", () => {
  assert.equal(detectImageType(Buffer.from("<script>alert(1)</script>")), null);
  assert.throws(() => assertSafeImage(Buffer.from("GIF89a\x0a\x00\x0a\x00<script>alert(1)</script>")), /contains code/);
  assert.throws(() => assertSafeImage(Buffer.from("RIFF\0\0\0\0WEBPjunkjunkjunkjunk")), /damaged/);
  assert.equal(assertSafeImage(png(800, 600)).width, 800);
});

test("Cloudinary re-encodes uploads (drops hidden data and photo metadata)", async () => {
  const orig = cloudinary.uploader.upload_stream;
  let options = null;
  cloudinary.uploader.upload_stream = (opts, cb) => { options = opts; return { end: () => cb(null, { secure_url: "https://res.cloudinary.com/x/image/upload/v1/a.jpg" }) }; };
  try {
    const url = await uploadSafeImage(jpeg(), "tictify/test");
    assert.match(url, /^https:\/\//);
    assert.equal(options.resource_type, "image");
    assert.deepEqual(options.allowed_formats, ["jpg", "jpeg", "png", "webp", "gif"]);
    assert.equal(options.transformation[0].crop, "limit");
    await assert.rejects(() => uploadSafeImage(Buffer.from("<html>"), "tictify/test"), /isn't a JPG/);
  } finally {
    cloudinary.uploader.upload_stream = orig;
  }
});

test("image links must be https", () => {
  assert.equal(safeImageUrl("https://res.cloudinary.com/x/a.jpg"), "https://res.cloudinary.com/x/a.jpg");
  assert.equal(safeImageUrl("javascript:alert(1)"), "");
  assert.equal(safeImageUrl("data:image/svg+xml;base64,PHN2Zz4="), "");
  assert.equal(safeImageUrl("http://evil.example/a.png"), "");
  assert.equal(safeImageUrl("/logo.png", { allowPath: true }), "/logo.png");
  assert.equal(safeImageUrl("//evil.example/a.png", { allowPath: true }), "");
});
