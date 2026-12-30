import multer from "multer";
import cloudinary from "../config/cloudinary.js";

/* =====================================================
   SAFE IMAGE UPLOADS — one gate for every upload route
   1. Before reading the body: only JPEG/PNG/WebP/GIF by
      declared type AND file extension; one file; small
      text fields; size cap.
   2. After reading: the bytes themselves must be a real
      JPEG/PNG/WebP/GIF (magic numbers), with sane pixel
      dimensions, and no HTML/script/PHP hidden inside.
      SVG is refused: it can carry scripts.
   3. Cloudinary re-encodes the picture on the way in, so
      anything appended after the image data and all
      metadata (EXIF, GPS location) is dropped.
===================================================== */

export const MAX_IMAGE_BYTES = 5 * 1024 * 1024;
export const MAX_IMAGE_SIDE = 12000; // pixels
export const MAX_IMAGE_PIXELS = 60_000_000; // 60 megapixels

const TYPES = {
  jpeg: { mime: "image/jpeg", exts: [".jpg", ".jpeg", ".jfif"] },
  png: { mime: "image/png", exts: [".png"] },
  webp: { mime: "image/webp", exts: [".webp"] },
  gif: { mime: "image/gif", exts: [".gif"] },
};
const ALLOWED_MIME = new Set(Object.values(TYPES).map((t) => t.mime).concat("image/jpg", "image/pjpeg"));
const ALLOWED_EXT = new Set(Object.values(TYPES).flatMap((t) => t.exts));

export class ImageRejected extends Error {
  constructor(message) {
    super(message);
    this.httpStatus = 400;
  }
}

/* What the bytes really are (not what the browser claimed) */
export function detectImageType(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 12) return null;
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return "jpeg";
  if (buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return "png";
  const head6 = buf.toString("latin1", 0, 6);
  if (head6 === "GIF87a" || head6 === "GIF89a") return "gif";
  if (buf.toString("latin1", 0, 4) === "RIFF" && buf.toString("latin1", 8, 12) === "WEBP") return "webp";
  return null;
}

/* Pixel size from the file header, or null if it can't be read */
export function imageDimensions(buf, type) {
  try {
    if (type === "png") {
      if (buf.toString("latin1", 12, 16) !== "IHDR") return null;
      return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
    }
    if (type === "gif") return { width: buf.readUInt16LE(6), height: buf.readUInt16LE(8) };
    if (type === "webp") {
      const chunk = buf.toString("latin1", 12, 16);
      if (chunk === "VP8 ") return { width: buf.readUInt16LE(26) & 0x3fff, height: buf.readUInt16LE(28) & 0x3fff };
      if (chunk === "VP8L") {
        const b = buf.readUInt32LE(21);
        return { width: (b & 0x3fff) + 1, height: ((b >> 14) & 0x3fff) + 1 };
      }
      if (chunk === "VP8X") return { width: buf.readUIntLE(24, 3) + 1, height: buf.readUIntLE(27, 3) + 1 };
      return null;
    }
    if (type === "jpeg") {
      let i = 2;
      while (i + 9 < buf.length) {
        if (buf[i] !== 0xff) { i += 1; continue; }
        const marker = buf[i + 1];
        if (marker === 0xff) { i += 1; continue; }
        if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) { i += 2; continue; }
        const len = buf.readUInt16BE(i + 2);
        // SOF0-SOF15 except DHT(C4), JPG(C8), DAC(CC)
        if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) {
          return { height: buf.readUInt16BE(i + 5), width: buf.readUInt16BE(i + 7) };
        }
        if (len < 2) return null;
        i += 2 + len;
      }
      return null;
    }
  } catch {
    return null;
  }
  return null;
}

/* Text that has no business inside a picture: a file that is an
   image AND a web page / script ("polyglot") is refused. */
/* Only long markers: short ones (e.g. "<%=") appear by chance in compressed
   photo data. Re-encoding at Cloudinary is the main defence; this is extra. */
const HIDDEN_CODE = /<script\b|<html\b|<iframe\b|<object\b|<embed\b|<\?php|javascript:/i;

/* Throws ImageRejected with a message safe to show the user */
export function assertSafeImage(buf, { maxBytes = MAX_IMAGE_BYTES } = {}) {
  if (!Buffer.isBuffer(buf) || !buf.length) throw new ImageRejected("No image was received");
  if (buf.length > maxBytes) throw new ImageRejected(`The image must be ${Math.round(maxBytes / 1024 / 1024)}MB or smaller`);
  const type = detectImageType(buf);
  if (!type) throw new ImageRejected("That file isn't a JPG, PNG, WebP or GIF image");
  const size = imageDimensions(buf, type);
  if (!size || !size.width || !size.height) throw new ImageRejected("That image looks damaged. Please export it again and retry");
  if (size.width > MAX_IMAGE_SIDE || size.height > MAX_IMAGE_SIDE || size.width * size.height > MAX_IMAGE_PIXELS) {
    throw new ImageRejected("That image is too large in pixels. Please resize it (under 12,000 pixels per side)");
  }
  if (HIDDEN_CODE.test(buf.toString("latin1"))) throw new ImageRejected("That file contains code and can't be used as an image");
  return { type, mime: TYPES[type].mime, ...size };
}

const extOf = (name) => {
  const m = /\.[a-z0-9]+$/i.exec(String(name || ""));
  return m ? m[0].toLowerCase() : "";
};

function uploader(maxBytes) {
  return multer({
    storage: multer.memoryStorage(), // never written to disk
    limits: { fileSize: maxBytes, files: 1, fields: 40, fieldSize: 16 * 1024, parts: 45, fieldNameSize: 100 },
    fileFilter: (req, file, cb) => {
      const ext = extOf(file.originalname);
      if (!ALLOWED_MIME.has(String(file.mimetype || "").toLowerCase()) || (ext && !ALLOWED_EXT.has(ext))) {
        return cb(new ImageRejected("Only JPG, PNG, WebP or GIF images are allowed"));
      }
      return cb(null, true);
    },
  });
}

const MULTER_MESSAGES = {
  LIMIT_FILE_SIZE: (max) => `The image must be ${Math.round(max / 1024 / 1024)}MB or smaller`,
  LIMIT_FILE_COUNT: () => "Send one image at a time",
  LIMIT_UNEXPECTED_FILE: () => "Unexpected file field. Send one image named \"image\"",
  LIMIT_FIELD_VALUE: () => "One of the form fields is too long",
  LIMIT_FIELD_COUNT: () => "Too many form fields",
  LIMIT_PART_COUNT: () => "Too many form parts",
};

/* Express middleware: one optional image in `field`, fully checked.
   Sets req.image = { type, mime, width, height } when a file came in. */
export function singleImage(field = "image", { maxBytes = MAX_IMAGE_BYTES, required = false } = {}) {
  const parse = uploader(maxBytes).single(field);
  return (req, res, next) => {
    parse(req, res, (err) => {
      if (err) {
        const message = err instanceof ImageRejected ? err.message : MULTER_MESSAGES[err.code]?.(maxBytes) || "Invalid upload";
        return res.status(400).json({ message });
      }
      if (!req.file) {
        return required ? res.status(400).json({ message: "No image provided" }) : next();
      }
      try {
        req.image = assertSafeImage(req.file.buffer, { maxBytes });
        return next();
      } catch (e) {
        req.file = undefined;
        return res.status(400).json({ message: e.message || "Invalid image" });
      }
    });
  };
}

/* Re-encoded upload: Cloudinary stores a fresh copy of the picture,
   capped at 2400px, without metadata or trailing bytes. */
export async function uploadSafeImage(buffer, folder) {
  assertSafeImage(buffer);
  return new Promise((resolve, reject) => {
    const stream = cloudinary.uploader.upload_stream(
      {
        folder,
        resource_type: "image",
        allowed_formats: ["jpg", "jpeg", "png", "webp", "gif"],
        transformation: [{ width: 2400, height: 2400, crop: "limit", quality: "auto:good" }],
        use_filename: false,
        unique_filename: true,
        overwrite: false,
      },
      (err, out) => (err ? reject(err) : resolve(out.secure_url)),
    );
    stream.end(buffer);
  });
}

/* Links saved as images (banners, avatars, advert images) must be https */
export function safeImageUrl(value, { allowPath = false } = {}) {
  const text = String(value || "").trim();
  if (!text || text.length > 2000) return "";
  if (allowPath && text.startsWith("/") && !text.startsWith("//")) return text;
  try {
    const url = new URL(text);
    if (url.protocol === "https:") return url.toString();
    // plain http only for a developer's own machine
    return url.protocol === "http:" && ["localhost", "127.0.0.1"].includes(url.hostname) ? url.toString() : "";
  } catch {
    return "";
  }
}
