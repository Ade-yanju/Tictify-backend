/* Blocks database-operator injection on every route.

   MongoDB reads keys that start with "$" as commands, so a body such as
   { "reference": { "$regex": "^a" } } turns an exact lookup into a pattern
   search, which lets someone guess real ticket references one character
   at a time. This guard removes every "$" key, and the keys that can
   change an object's prototype, from req.body and req.query before any
   route sees them. Webhook bodies are raw bytes, so they pass untouched
   and their signatures still verify. */

const BLOCKED_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const MAX_DEPTH = 20;

function isBlockedKey(key) {
  return key.startsWith("$") || BLOCKED_KEYS.has(key);
}

/* Returns a cleaned copy and how many keys were removed. Arrays, plain
   objects and their children are cleaned; other values are kept as they
   are. */
export function stripOperatorKeys(value, depth = 0) {
  if (value === null || typeof value !== "object") return { value, removed: 0 };
  if (Buffer.isBuffer(value) || value instanceof Date) return { value, removed: 0 };
  if (depth >= MAX_DEPTH) return { value: undefined, removed: 1 };

  let removed = 0;
  if (Array.isArray(value)) {
    const out = value.map((item) => {
      const r = stripOperatorKeys(item, depth + 1);
      removed += r.removed;
      return r.value;
    });
    return { value: out, removed };
  }

  const out = {};
  for (const key of Object.keys(value)) {
    if (isBlockedKey(key)) {
      removed += 1;
      continue;
    }
    const r = stripOperatorKeys(value[key], depth + 1);
    removed += r.removed;
    out[key] = r.value;
  }
  return { value: out, removed };
}

export function queryGuard(req, res, next) {
  let removed = 0;

  if (req.body && typeof req.body === "object" && !Buffer.isBuffer(req.body)) {
    const r = stripOperatorKeys(req.body);
    removed += r.removed;
    req.body = r.value;
  }

  /* In Express 5, req.query is a read-only getter, so the cleaned copy
     is set as the request's own value. */
  const query = req.query;
  if (query && typeof query === "object") {
    const r = stripOperatorKeys(query);
    if (r.removed > 0) {
      removed += r.removed;
      Object.defineProperty(req, "query", {
        value: r.value,
        writable: true,
        configurable: true,
        enumerable: true,
      });
    }
  }

  if (removed > 0) {
    console.warn(`QUERY GUARD: removed ${removed} blocked key(s) on ${req.method} ${req.path} from ${req.ip}`);
  }
  next();
}
