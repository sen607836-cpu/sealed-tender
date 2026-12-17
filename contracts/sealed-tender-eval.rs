//! sealed-tender-eval — TEE contract for SealedTender (Terminal 3 / T3N).
//!
//! This is the contract registered on the T3 Network and executed inside the
//! TEE. It mirrors src/evaluate.ts exactly (same award rule, same tie-break,
//! same reserve semantics) so the offline simulator and the enclave can be
//! diffed line by line. The host runtime decrypts the round's sealed bids
//! (fetched from the bidders' private tenant maps) inside the enclave and
//! passes them as the call input; only the EvaluationResult leaves.
//!
//! Build (per Terminal 3 ADK docs): compile to wasm32-wasip2 with the T3N
//! contract SDK, then register via tenant.contracts.register() from the
//! organiser tenant. Losing bid amounts are never returned, logged, or
//! written to any map by this contract.

use serde::{Deserialize, Serialize};

#[derive(Deserialize)]
pub struct SealedBid {
    pub bidder_did: String,
    pub amount_cents: u64,
}

#[derive(Deserialize)]
pub struct EvalInput {
    pub award_rule: String, // "lowest" | "highest"
    pub reserve_cents: Option<u64>,
    pub min_bids: u32,
    pub bids: Vec<SealedBid>,
}

#[derive(Serialize)]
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
}

fn median(sorted: &[u64]) -> u64 {
    let n = sorted.len();
    let mid = n / 2;
    if n % 2 == 1 { sorted[mid] } else { (sorted[mid - 1] + sorted[mid]) / 2 }
}

#[no_mangle]
pub extern "C" fn evaluate(input: EvalInput) -> EvaluationResult {
    let mut amounts: Vec<u64> = input.bids.iter().map(|b| b.amount_cents).collect();
    amounts.sort_unstable();

    let eligible = |b: &SealedBid| match input.reserve_cents {
        None => true,
        Some(r) => if input.award_rule == "lowest" { b.amount_cents <= r } else { b.amount_cents >= r },
    };
    let mut elig: Vec<&SealedBid> = input.bids.iter().filter(|b| eligible(b)).collect();

    let mut out = EvaluationResult {
        status: "no-award".into(),
        reason: String::new(),
        winner_did: None,
        winning_amount_cents: None,
        bid_count: input.bids.len() as u32,
        eligible_count: elig.len() as u32,
        median_cents: if amounts.is_empty() { None } else { Some(median(&amounts)) },
        min_cents: amounts.first().copied(),
        max_cents: amounts.last().copied(),
    };

    if (input.bids.len() as u32) < input.min_bids {
        out.reason = format!("only {} bid(s), round requires at least {}", input.bids.len(), input.min_bids);
        return out;
    }
    if elig.is_empty() {
        out.reason = "no bid satisfied the reserve condition".into();
        return out;
    }

    // Deterministic tie-break: amount, then lexicographically smallest DID.
    elig.sort_by(|a, b| {
        let by_amount = if input.award_rule == "lowest" {
            a.amount_cents.cmp(&b.amount_cents)
        } else {
            b.amount_cents.cmp(&a.amount_cents)
        };
        by_amount.then_with(|| a.bidder_did.cmp(&b.bidder_did))
    });
    let winner = elig[0];
    out.status = "awarded".into();
    out.reason = "winner selected by award rule over eligible sealed bids".into();
    out.winner_did = Some(winner.bidder_did.clone());
    out.winning_amount_cents = Some(winner.amount_cents);
    out
}
