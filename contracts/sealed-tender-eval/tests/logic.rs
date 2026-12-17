use sealed_tender_eval::logic::{evaluate, EvalInput};

fn demo_input() -> EvalInput {
    serde_json::from_slice(
        br#"{
        "awardRule": "lowest",
        "reserveCents": 90000,
        "minBids": 3,
        "bids": [
            { "bidderDid": "did:t3n:bidder-studio-north",  "amountCents": 72000 },
            { "bidderDid": "did:t3n:bidder-pixelforge",    "amountCents": 64550 },
            { "bidderDid": "did:t3n:bidder-atelier-k",     "amountCents": 98000 },
            { "bidderDid": "did:t3n:bidder-mono-co",       "amountCents": 64550 },
            { "bidderDid": "did:t3n:bidder-freelance-ana", "amountCents": 81025 }
        ]
    }"#,
    )
    .expect("demo input parses")
}

#[test]
fn demo_round_matches_typescript_engine() {
    let out = evaluate(&demo_input());
    assert_eq!(out.status, "awarded");
    // Exact tie at 64550 between pixelforge and mono-co: smallest DID wins.
    assert_eq!(out.winner_did.as_deref(), Some("did:t3n:bidder-mono-co"));
    assert_eq!(out.winning_amount_cents, Some(64550));
    assert_eq!(out.bid_count, 5);
    assert_eq!(out.eligible_count, 4); // atelier-k is over the reserve
    assert_eq!(out.median_cents, Some(72000));
    assert_eq!(out.min_cents, Some(64550));
    assert_eq!(out.max_cents, Some(98000));
}

#[test]
fn too_few_bids_is_no_award() {
    let mut input = demo_input();
    input.bids.truncate(2);
    let out = evaluate(&input);
    assert_eq!(out.status, "no-award");
    assert!(out.reason.contains("at least 3"));
}
