//! SealedTender evaluation logic — pure, no host calls.
//!
//! Mirrors src/evaluate.ts in the app repo field for field and rule for rule
//! (including the `aboveReserveCount` definition, which counts the bids that
//! satisfy the reserve predicate), so the offline simulator and this enclave
//! contract can be diffed. JSON uses the TypeScript camelCase field names.

use serde::{Deserialize, Serialize};

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SealedBid {
    pub bidder_did: String,
    pub amount_cents: u64,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EvalInput {
    pub award_rule: String, // "lowest" | "highest"
    pub reserve_cents: Option<u64>,
    pub min_bids: u32,
    pub bids: Vec<SealedBid>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct EvaluationResult {
    pub status: String, // "awarded" | "no-award"
    pub reason: String,
    pub winner_did: Option<String>,
    pub winning_amount_cents: Option<u64>,
    pub bid_count: u32,
    pub eligible_count: u32,
    pub median_cents: Option<u64>,
    pub min_cents: Option<u64>,
    pub max_cents: Option<u64>,
    pub above_reserve_count: u32,
}

fn median(sorted: &[u64]) -> u64 {
    let n = sorted.len();
    let mid = n / 2;
    if n % 2 == 1 {
        sorted[mid]
    } else {
        (sorted[mid - 1] + sorted[mid]) / 2
    }
}

pub fn evaluate(input: &EvalInput) -> EvaluationResult {
    let lowest = input.award_rule == "lowest";
    let mut amounts: Vec<u64> = input.bids.iter().map(|b| b.amount_cents).collect();
    amounts.sort_unstable();

    let eligible_pred = |b: &SealedBid| match input.reserve_cents {
        None => true,
        Some(r) => {
            if lowest {
                b.amount_cents <= r
            } else {
                b.amount_cents >= r
            }
        }
    };
    let elig: Vec<&SealedBid> = input.bids.iter().filter(|b| eligible_pred(b)).collect();

    let mut out = EvaluationResult {
        status: "no-award".into(),
        reason: String::new(),
        winner_did: None,
        winning_amount_cents: None,
        bid_count: input.bids.len() as u32,
        eligible_count: elig.len() as u32,
        median_cents: if amounts.is_empty() {
            None
        } else {
            Some(median(&amounts))
        },
        min_cents: amounts.first().copied(),
        max_cents: amounts.last().copied(),
        // Mirrors evaluate.ts exactly: with a reserve set this counts the bids
        // satisfying the reserve predicate (the eligible set); 0 when no reserve.
        above_reserve_count: match input.reserve_cents {
            None => 0,
            Some(_) => input.bids.iter().filter(|b| eligible_pred(b)).count() as u32,
        },
    };

    if (input.bids.len() as u32) < input.min_bids {
        out.reason = format!(
            "only {} bid(s), round requires at least {}",
            input.bids.len(),
            input.min_bids
        );
        return out;
    }
    if elig.is_empty() {
        out.reason = "no bid satisfied the reserve condition".into();
        return out;
    }

    // Deterministic tie-break: amount, then lexicographically smallest DID.
    let mut ranked = elig;
    ranked.sort_by(|a, b| {
        let by_amount = if lowest {
            a.amount_cents.cmp(&b.amount_cents)
        } else {
            b.amount_cents.cmp(&a.amount_cents)
        };
        by_amount.then_with(|| a.bidder_did.cmp(&b.bidder_did))
    });
    let winner = ranked[0];
    out.status = "awarded".into();
    out.reason = "winner selected by award rule over eligible sealed bids".into();
    out.winner_did = Some(winner.bidder_did.clone());
    out.winning_amount_cents = Some(winner.amount_cents);
    out
}
