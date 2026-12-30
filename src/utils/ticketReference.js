/* Ticket references as guests type them back to us: with spaces
   ("TICTIFY - 902f…"), in any case, or with the hyphen missing. This puts
   them back in the exact form the database stores:
     TICTIFY-<hex>       paid and free registrations
     TICTIFY-INST-<hex>  installment plans
     FREE-<hex>          complimentary tickets
     INV-<HEX>           invitations (upper case)
   Anything else is returned trimmed and otherwise untouched. */
export function normalizeTicketReference(value) {
  const compact = String(value ?? "").replace(/\s+/g, "");
  if (!compact) return "";

  const tictify = compact.match(/^tictify-?(inst-?)?([a-f0-9]{8,})$/i);
  if (tictify) return `TICTIFY-${tictify[1] ? "INST-" : ""}${tictify[2].toLowerCase()}`;

  const free = compact.match(/^free-?([a-f0-9]{8,})$/i);
  if (free) return `FREE-${free[1].toLowerCase()}`;

  const inv = compact.match(/^inv-?([a-f0-9]{8,})$/i);
  if (inv) return `INV-${inv[1].toUpperCase()}`;

  return compact;
}

/* The values to look a ticket up by: the tidied form, plus the raw text
   in case an older reference doesn't follow the patterns above. */
export function referenceCandidates(value) {
  const raw = String(value ?? "").trim();
  const tidy = normalizeTicketReference(raw);
  return [...new Set([tidy, raw].filter(Boolean))];
}
