/* Guest list rules shared by the organizer's guest screen, its CSV export,
   and the guest list document (organizer and admin). */

export const GUEST_KIND_LABELS = {
  PAID: "Paid",
  INVITE: "Invited",
  COMPLIMENTARY: "Complimentary",
  PARTNER: "Partner",
};

/* Shared filter for the guest list screen and its exports.
   ?kind=PAID|INVITED|INVITE|COMPLIMENTARY|PARTNER  ?status=admitted|not_admitted|inside
   ?q=name/email/phone/reference  ?answer=key:value (e.g. meal:Lunch) */
export function guestFilter(eventId, query = {}) {
  const filter = { event: eventId };
  const kind = String(query.kind || "").toUpperCase();
  if (kind === "PAID") filter.guestKind = { $in: ["PAID", null] };
  else if (kind === "INVITED") filter.guestKind = { $in: ["INVITE", "COMPLIMENTARY", "PARTNER"] };
  else if (["INVITE", "COMPLIMENTARY", "PARTNER"].includes(kind)) filter.guestKind = kind;

  // ?ticketType=VIP Table — one ticket tier (exact name)
  const ticketType = String(query.ticketType || "").trim().slice(0, 120);
  if (ticketType) filter.ticketType = ticketType;

  const status = String(query.status || "").toLowerCase();
  if (status === "admitted") filter.admittedCount = { $gt: 0 };
  else if (status === "not_admitted") filter.admittedCount = { $in: [0, null] };
  else if (status === "inside") filter.insideCount = { $gt: 0 };
  if (status !== "revoked") filter.voided = { $ne: true };
  else filter.voided = true;

  const q = String(query.q || "").trim().slice(0, 80);
  if (q) {
    const rx = new RegExp(q.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "i");
    filter.$or = [{ guestName: rx }, { buyerEmail: rx }, { guestPhone: rx }, { paymentRef: rx }];
  }
  const answer = String(query.answer || "");
  const sep = answer.indexOf(":");
  if (sep > 0) {
    filter.registrationAnswers = { $elemMatch: { key: answer.slice(0, sep), value: answer.slice(sep + 1) } };
  }
  return filter;
}

export function ticketStatus(t) {
  if (t.voided) return "Revoked";
  if (t.scanned) return "Checked in";
  if ((t.admittedCount || 0) > 0) return "Partly checked in";
  return "Not checked in";
}

/* Fields the document needs from each ticket. */
export const GUEST_DOCUMENT_FIELDS = "guestKind guestName buyerEmail guestPhone ticketType groupSize admittedCount scanned voided paymentRef createdAt";

/* The guest list document's data: the event, totals, and one row per
   ticket sorted by name. Pure (no I/O). */
export function buildGuestDocument({ event, organizerName = "", tickets = [], filters = {}, generatedAt = new Date() }) {
  const rows = tickets
    .map((t) => ({
      name: String(t.guestName || "").trim(),
      email: String(t.buyerEmail || "").trim(),
      phone: String(t.guestPhone || "").trim(),
      kind: GUEST_KIND_LABELS[t.guestKind || "PAID"] || "Paid",
      ticketType: String(t.ticketType || "").trim(),
      admits: Number(t.groupSize || 1),
      admitted: Number(t.admittedCount || 0),
      status: ticketStatus(t),
      reference: String(t.paymentRef || ""),
      registeredAt: t.createdAt ? new Date(t.createdAt).toISOString() : null,
    }))
    .sort((a, b) => (a.name || a.email).localeCompare(b.name || b.email, "en", { sensitivity: "base" }));
  rows.forEach((r, i) => { r.no = i + 1; });

  const byKind = {};
  for (const r of rows) byKind[r.kind] = (byKind[r.kind] || 0) + 1;
  const emails = new Set(rows.map((r) => r.email.toLowerCase()).filter(Boolean));

  return {
    event: {
      id: String(event._id),
      title: event.title || "",
      date: event.date || null,
      endDate: event.endDate || null,
      location: event.location || "",
      city: event.city || "",
      organizerName,
    },
    filters,
    generatedAt: new Date(generatedAt).toISOString(),
    summary: {
      tickets: rows.length,
      admits: rows.reduce((s, r) => s + r.admits, 0),
      checkedIn: rows.reduce((s, r) => s + Math.min(r.admitted, r.admits), 0),
      withPhone: rows.filter((r) => r.phone).length,
      uniqueEmails: emails.size,
      byKind,
    },
    guests: rows,
  };
}
