/* Advert revenue: money received for paid billboard bookings.

   Every figure comes from what Paystack confirmed on the booking itself
   (payment.amountKobo, written by markBookingPaid after Paystack verified
   the transaction), never from the plan price. Pop-up ads are not paid
   for, so they carry no revenue.

   Buckets, by booking status
     earned            APPROVED or ENDED: the run was accepted
     awaitingReview    PAID: money in, not yet approved or rejected
     shortPayments     UNDERPAID: Paystack reported less than the plan price
     refunded          REJECTED, Paystack says the refund is processed
     refundInProgress  REJECTED, a refund was asked for and is not finished
     rejectedNotRefunded REJECTED, no refund asked for, or the request failed
   kept = received - refunded - refundInProgress */

const TZ = "Africa/Lagos";
const monthFmt = new Intl.DateTimeFormat("en-CA", { timeZone: TZ, year: "numeric", month: "2-digit" });
const dayFmt = new Intl.DateTimeFormat("en-CA", { timeZone: TZ, year: "numeric", month: "2-digit", day: "2-digit" });

export const monthOf = (date) => monthFmt.format(date).slice(0, 7); // "2026-12"
export const dayOf = (date) => dayFmt.format(date); // "2026-12-30"

/* "2026-12-01" as the start of that day in Lagos (UTC+1, no daylight saving) */
export function lagosDay(text, endOfDay = false) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(text || ""))) return null;
  const start = new Date(`${text}T00:00:00+01:00`);
  if (Number.isNaN(start.getTime())) return null;
  return endOfDay ? new Date(start.getTime() + 86400000) : start;
}

const REFUND_DONE = ["processed"];
const REFUND_NOT_STARTED = ["", "failed", "manual"];

export function bucketOf(b) {
  if (b.status === "APPROVED" || b.status === "ENDED") return "earned";
  if (b.status === "PAID") return "awaitingReview";
  if (b.status === "UNDERPAID") return "shortPayments";
  if (b.status === "REJECTED") {
    const r = String(b.refund?.status || "").toLowerCase();
    if (REFUND_DONE.includes(r)) return "refunded";
    if (REFUND_NOT_STARTED.includes(r)) return "rejectedNotRefunded";
    return "refundInProgress";
  }
  return null; // PENDING_PAYMENT: nothing received
}

/* When the money arrived: Paystack's paid time, else when the record last
   changed (short payments are saved without a paid time). */
const receivedAt = (b) => (b.paidAt ? new Date(b.paidAt) : new Date(b.updatedAt || b.createdAt));

const BUCKETS = ["earned", "awaitingReview", "shortPayments", "refunded", "refundInProgress", "rejectedNotRefunded"];
const emptyBuckets = () => Object.fromEntries(BUCKETS.map((k) => [k, { kobo: 0, count: 0 }]));
const naira = (kobo) => Math.round(kobo) / 100;

/* bookings: lean BillboardBooking documents. from/to: Dates (to exclusive). */
export function advertRevenueReport(bookings, { from = null, to = null, unpaid = { count: 0, value: 0 } } = {}) {
  const buckets = emptyBuckets();
  const months = new Map();
  const plans = new Map();
  const channels = new Map();
  const audiences = { organizer: { kobo: 0, count: 0 }, business: { kobo: 0, count: 0 } };
  const otherCurrency = [];
  const rows = [];
  let receivedKobo = 0;
  let count = 0;
  let impressions = 0;
  let clicks = 0;

  for (const b of bookings) {
    const bucket = bucketOf(b);
    const kobo = Number(b.payment?.amountKobo || 0);
    if (!bucket || kobo <= 0) continue;
    const at = receivedAt(b);
    if ((from && at < from) || (to && at >= to)) continue;
    const currency = String(b.payment?.currency || "NGN").toUpperCase();
    if (currency !== "NGN") { otherCurrency.push({ reference: b.reference, currency, amount: naira(kobo) }); continue; }

    const refundedKobo = bucket === "refunded" || bucket === "refundInProgress" ? kobo : 0;
    receivedKobo += kobo;
    count += 1;
    buckets[bucket].kobo += kobo;
    buckets[bucket].count += 1;

    const m = monthOf(at);
    const month = months.get(m) || { month: m, receivedKobo: 0, refundedKobo: 0, count: 0 };
    month.receivedKobo += kobo; month.refundedKobo += refundedKobo; month.count += 1;
    months.set(m, month);

    const aud = audiences[b.audience] || (audiences[b.audience] = { kobo: 0, count: 0 });
    aud.kobo += kobo - refundedKobo; aud.count += 1;

    const planKey = `${b.audience}:${b.plan?.key || "?"}`;
    const plan = plans.get(planKey) || { audience: b.audience, key: b.plan?.key || "", name: b.plan?.name || "", price: Number(b.plan?.price || 0), count: 0, keptKobo: 0, impressions: 0, clicks: 0 };
    plan.count += 1; plan.keptKobo += kobo - refundedKobo;
    plan.impressions += Number(b.impressions || 0); plan.clicks += Number(b.clicks || 0);
    plans.set(planKey, plan);

    const ch = String(b.payment?.channel || "unknown");
    const channel = channels.get(ch) || { channel: ch, kobo: 0, count: 0 };
    channel.kobo += kobo; channel.count += 1;
    channels.set(ch, channel);

    if (bucket === "earned") { impressions += Number(b.impressions || 0); clicks += Number(b.clicks || 0); }

    rows.push({
      reference: b.reference,
      transactionId: String(b.payment?.transactionId || ""),
      receivedAt: at,
      paidAtFromPaystack: Boolean(b.paidAt),
      company: b.contact?.company || "",
      audience: b.audience,
      plan: b.plan?.name || "",
      planPrice: Number(b.plan?.price || 0),
      received: naira(kobo),
      channel: ch,
      status: b.status,
      bucket,
      refundStatus: b.refund?.status || "",
      impressions: Number(b.impressions || 0),
      clicks: Number(b.clicks || 0),
    });
  }

  const refundedKobo = buckets.refunded.kobo + buckets.refundInProgress.kobo;
  const keptKobo = receivedKobo - refundedKobo;
  rows.sort((a, b) => b.receivedAt - a.receivedAt);

  return {
    range: { from, to, timezone: TZ },
    totals: {
      received: naira(receivedKobo),
      refunded: naira(buckets.refunded.kobo),
      refundInProgress: naira(buckets.refundInProgress.kobo),
      kept: naira(keptKobo),
      bookings: count,
      averageBooking: count ? naira(Math.round(receivedKobo / count)) : 0,
      // Checks itself: every naira received sits in exactly one bucket
      partsAddUp: BUCKETS.reduce((s, k) => s + buckets[k].kobo, 0) === receivedKobo,
    },
    buckets: Object.fromEntries(BUCKETS.map((k) => [k, { amount: naira(buckets[k].kobo), count: buckets[k].count }])),
    earnedPerformance: {
      impressions, clicks,
      clickRate: impressions ? Math.round((clicks / impressions) * 10000) / 100 : 0,
      revenuePer1000Views: impressions ? Math.round((buckets.earned.kobo / impressions) * 1000) / 100 : 0,
    },
    byMonth: [...months.values()].sort((a, b) => a.month.localeCompare(b.month)).map((m) => ({ month: m.month, received: naira(m.receivedKobo), refunded: naira(m.refundedKobo), kept: naira(m.receivedKobo - m.refundedKobo), count: m.count })),
    byAudience: Object.fromEntries(Object.entries(audiences).map(([k, v]) => [k, { kept: naira(v.kobo), count: v.count }])),
    byPlan: [...plans.values()].sort((a, b) => b.keptKobo - a.keptKobo).map(({ keptKobo: k, ...p }) => ({ ...p, kept: naira(k) })),
    byChannel: [...channels.values()].sort((a, b) => b.kobo - a.kobo).map((c) => ({ channel: c.channel, received: naira(c.kobo), count: c.count })),
    notRevenue: { unpaidForms: unpaid.count, unpaidValue: unpaid.value, otherCurrency },
    bookings: rows,
  };
}
