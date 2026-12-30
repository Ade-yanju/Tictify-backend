import rateLimit from "express-rate-limit";

/* Standard security headers for an API that serves only JSON, CSV and
   PNG. Written by hand instead of adding helmet, because helmet's default
   Cross-Origin-Resource-Policy ("same-origin") would stop tictify.ng and
   Gmail from showing the ticket QR images this API serves. */
export function securityHeaders(req, res, next) {
  res.removeHeader("X-Powered-By");
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("X-Frame-Options", "DENY");
  res.setHeader("Referrer-Policy", "no-referrer");
  res.setHeader("Strict-Transport-Security", "max-age=31536000; includeSubDomains");
  res.setHeader("Content-Security-Policy", "default-src 'none'; frame-ancestors 'none'");
  res.setHeader("Cross-Origin-Resource-Policy", "cross-origin");
  res.setHeader("Cross-Origin-Opener-Policy", "same-origin");
  res.setHeader("X-Permitted-Cross-Domain-Policies", "none");
  next();
}

/* Paths the overall limit never counts:
   - payment and WhatsApp callbacks: a refused callback can lose a sale;
   - gate scanning: a busy gate scans hundreds of tickets from one venue
     network in minutes;
   - QR images: Gmail fetches every ticket image through Google's few
     proxy addresses;
   - ticket look-ups by reference: every buyer's success page checks
     repeatedly, and a rush from one mobile network must never hide a
     paid ticket;
   - health and cron: monitoring and scheduled jobs. */
const UNLIMITED = [
  /^\/api\/webhooks(\/|$)/,
  /^\/api\/payments\/webhook$/,
  /^\/api\/whatsapp\/webhook$/,
  /^\/api\/health$/,
  /^\/api\/cron(\/|$)/,
  /^\/api\/gate(\/|$)/,
  /^\/api\/tickets\/scan$/,
  /^\/api\/tickets\/gate(\/|$)/,
  /^\/api\/tickets\/qr\//,
  /^\/api\/tickets\/by-reference\//,
];

export function isUnlimitedPath(path) {
  return UNLIMITED.some((re) => re.test(path));
}

/* Overall flood limit per address. Set high on purpose: Nigerian mobile
   networks put many phones behind one address, and a sales rush must
   not be refused. It stops one machine from flooding the server. The
   stricter per-route limits (login, withdrawals, email) still apply. */
export const OVERALL_WINDOW_MS = 5 * 60 * 1000;
export const OVERALL_LIMIT = 1500;

export const overallLimiter = rateLimit({
  windowMs: OVERALL_WINDOW_MS,
  limit: OVERALL_LIMIT,
  standardHeaders: true,
  legacyHeaders: false,
  skip: (req) => req.method === "OPTIONS" || isUnlimitedPath(req.path),
  message: { message: "Too many requests from your network. Please wait a few minutes and try again." },
});
