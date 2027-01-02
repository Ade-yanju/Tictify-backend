import Event from "../models/Event.js";

/* Events used to be switched to ENDED the moment they sold out, which
   blocked edits, invitations and the day-before reminder for events that
   hadn't happened yet. This finds those events: ENDED, end time still
   ahead, every ticket sold or held, and not ended by the organizer. */
export function soldOutEndedFilter(now = new Date()) {
  return {
    status: "ENDED",
    endDate: { $gt: now },
    endedManually: { $ne: true },
    capacity: { $gt: 0 }, // no capacity means nothing to sell out
    $expr: {
      $gte: [
        {
          $add: [
            { $sum: { $ifNull: ["$ticketTypes.sold", []] } },
            { $sum: { $ifNull: ["$ticketTypes.reserved", []] } },
          ],
        },
        { $ifNull: ["$capacity", 0] },
      ],
    },
  };
}

/* Puts those events back to LIVE. Returns how many changed. */
export async function reopenSoldOutEvents(now = new Date()) {
  const r = await Event.updateMany(soldOutEndedFilter(now), { $set: { status: "LIVE" } });
  return r?.modifiedCount || 0;
}
