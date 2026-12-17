// SealedTender evaluation engine — the single source of truth for the award rule.
//
// This exact logic is mirrored in contracts/sealed-tender-eval.rs, which is the
// version registered as a TEE contract on the T3 Network (T3N): there it runs
// inside the enclave on decrypted bids and returns only this result object.
// Here it is used by the local enclave simulator so the full flow can be run
// and verified offline. Keeping one specification for both is deliberate:
// anyone can diff the two implementations.

export interface SealedBid {
  bidderDid: string;
  amountCents: number; // integer minor units; no floats near money
}

export interface RoundPolicy {
  roundId: string;
  awardRule: "lowest" | "highest"; // procurement = lowest wins; auction = highest wins
  reserveCents: number | null; // lowest: bids above reserve are ineligible; highest: bids below reserve are ineligible
  minBids: number;
}

export interface EvaluationResult {
  status: "awarded" | "no-award";
  reason: string;
  winnerDid: string | null;
  winningAmountCents: number | null;
  bidCount: number;
  eligibleCount: number;
  medianCents: number | null;
  minCents: number | null;
  maxCents: number | null;
  aboveReserveCount: number;
}

function median(sorted: number[]): number {
  const n = sorted.length;
  const mid = Math.floor(n / 2);
  return n % 2 === 1 ? sorted[mid] : Math.floor((sorted[mid - 1] + sorted[mid]) / 2);
}

export function evaluate(policy: RoundPolicy, bids: SealedBid[]): EvaluationResult {
  const amounts = bids.map((b) => b.amountCents).sort((a, b) => a - b);
  const eligible = bids.filter((b) => {
    if (policy.reserveCents === null) return true;
    return policy.awardRule === "lowest"
      ? b.amountCents <= policy.reserveCents
      : b.amountCents >= policy.reserveCents;
  });

  const base: EvaluationResult = {
    status: "no-award",
    reason: "",
    winnerDid: null,
    winningAmountCents: null,
    bidCount: bids.length,
    eligibleCount: eligible.length,
    medianCents: amounts.length ? median(amounts) : null,
    minCents: amounts.length ? amounts[0] : null,
    maxCents: amounts.length ? amounts[amounts.length - 1] : null,
    aboveReserveCount:
      policy.reserveCents === null
        ? 0
        : bids.filter((b) =>
            policy.awardRule === "lowest"
              ? b.amountCents <= policy.reserveCents
              : b.amountCents >= policy.reserveCents,
          ).length,
  };

  if (bids.length < policy.minBids) {
    return { ...base, reason: `only ${bids.length} bid(s), round requires at least ${policy.minBids}` };
  }
  if (eligible.length === 0) {
    return { ...base, reason: "no bid satisfied the reserve condition" };
  }

  // Deterministic tie-break: lowest amount, then lexicographically smallest DID.
  const sorted = [...eligible].sort((a, b) =>
    policy.awardRule === "lowest"
      ? a.amountCents - b.amountCents || a.bidderDid.localeCompare(b.bidderDid)
      : b.amountCents - a.amountCents || a.bidderDid.localeCompare(b.bidderDid),
  );
  const winner = sorted[0];
  return {
    ...base,
    status: "awarded",
    reason: "winner selected by award rule over eligible sealed bids",
    winnerDid: winner.bidderDid,
    winningAmountCents: winner.amountCents,
  };
}
