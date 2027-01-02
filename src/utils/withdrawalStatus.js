/* One rule, used everywhere, for what a withdrawal's status really means.

   Payouts used to be approved by an admin and paid by hand from a bank app
   (before Paystack transfers were switched on). Those withdrawals were left
   as APPROVED with no Paystack reference: the money was sent, but nothing
   ever came back from Paystack to move them on. Treating every APPROVED row
   as "still processing" hid those payouts from the totals, showed them as
   stuck forever, and blocked the organizer from ever withdrawing again.

   - APPROVED/PAID/SUCCESS with a Paystack reference → paid through Paystack
     (APPROVED with a reference is a transfer still waiting on Paystack).
   - APPROVED/PAID/SUCCESS without one             → paid manually. */

const filled = (value) => value != null && String(value).trim() !== "";

export function hasPaystackPayout(withdrawal) {
  return filled(withdrawal?.paystackReference) || filled(withdrawal?.paystackTransferCode);
}

export function isManualPayout(withdrawal) {
  return ["APPROVED", "PAID", "SUCCESS"].includes(withdrawal?.status) && !hasPaystackPayout(withdrawal);
}

/* Money has actually left for the organizer's bank. */
export function isPaidOut(withdrawal) {
  if (isManualPayout(withdrawal)) return true;
  return ["PAID", "SUCCESS"].includes(withdrawal?.status);
}

/* "MANUAL" | "PAYSTACK" | null (not paid / not attempted). */
export function payoutChannel(withdrawal) {
  if (isManualPayout(withdrawal)) return "MANUAL";
  return hasPaystackPayout(withdrawal) ? "PAYSTACK" : null;
}

/* The status organizers and admins see. Legacy APPROVED/PAID are mapped to
   the current vocabulary; a manual payout is SUCCESS, never PROCESSING. */
export function withdrawalDisplayStatus(withdrawal) {
  const status = withdrawal?.status;
  if (status === "APPROVED") return hasPaystackPayout(withdrawal) ? "PROCESSING" : "SUCCESS";
  if (status === "PAID") return "SUCCESS";
  return status;
}

/* Can the organizer cancel it themselves?
   - AWAITING_OTP: no money has moved; cancelling just closes the request.
   - PENDING that Paystack was never asked to pay (no Paystack reference,
     no payout attempt yet): the held funds go straight back to the wallet.
   Once a payout attempt has been made, Paystack may already be sending the
   money, so only Paystack's answer (or an admin) can resolve it. */
export function canOrganizerCancel(withdrawal) {
  if (withdrawal?.status === "AWAITING_OTP") return true;
  return withdrawal?.status === "PENDING" && !hasPaystackPayout(withdrawal) && !withdrawal?.lastAttemptAt;
}

/* The same rule for a queued (PENDING) withdrawal, as a MongoDB filter, so
   the cancel and the payout claim can never both win. */
export const CANCELLABLE_PENDING_FILTER = {
  status: "PENDING",
  lastAttemptAt: null,
  paystackReference: { $in: [null, ""] },
  paystackTransferCode: { $in: [null, ""] },
};

/* MongoDB filter for a withdrawal that is still genuinely in flight — used
   for the "one pending withdrawal at a time" rule. */
export const IN_FLIGHT_WITHDRAWAL_FILTER = {
  $or: [
    { status: { $in: ["PENDING", "PROCESSING"] } },
    {
      status: "APPROVED",
      $or: [
        { paystackReference: { $exists: true, $nin: [null, ""] } },
        { paystackTransferCode: { $exists: true, $nin: [null, ""] } },
      ],
    },
  ],
};

/* MongoDB filter for every withdrawal whose money has left (Paystack or manual). */
export const PAID_OUT_WITHDRAWAL_FILTER = {
  status: { $in: ["APPROVED", "PAID", "SUCCESS"] },
  $nor: [
    {
      status: "APPROVED",
      $or: [
        { paystackReference: { $exists: true, $nin: [null, ""] } },
        { paystackTransferCode: { $exists: true, $nin: [null, ""] } },
      ],
    },
  ],
};
