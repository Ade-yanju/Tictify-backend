/* Matching a Paystack transfer to the Tictify withdrawal that sent it.
   Payouts are sent with reference wd_<withdrawalId>; a retry becomes
   wd_<withdrawalId>_<suffix>. Anything that matches no withdrawal is a
   transfer someone started from the Paystack balance by hand. */

export function withdrawalReferenceSet(withdrawal) {
  return [
    withdrawal.paystackReference,
    withdrawal.paystackTransferCode,
    `wd_${withdrawal._id}`,
    String(withdrawal._id),
  ]
    .filter(Boolean)
    .map(String);
}

export function buildWithdrawalReferenceMap(withdrawals = []) {
  const byReference = new Map();
  for (const withdrawal of withdrawals) {
    for (const reference of withdrawalReferenceSet(withdrawal)) byReference.set(reference, withdrawal);
  }
  return byReference;
}

function referenceCandidates(reference) {
  const text = String(reference);
  const base = text.match(/^(wd_[a-f0-9]{24})_/i);
  return base ? [text, base[1]] : [text];
}

export function matchWithdrawal(references, byReference) {
  for (const reference of references.filter((r) => r != null && r !== "")) {
    for (const candidate of referenceCandidates(reference)) {
      const match = byReference.get(candidate);
      if (match) return match;
    }
  }
  return null;
}
