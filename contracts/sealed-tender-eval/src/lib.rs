//! sealed-tender-eval — TEE contract for SealedTender (Terminal 3 / T3N).
//!
//! Registered on the T3 Network and executed inside the TEE. The host hands
//! the round's sealed bids in as the call input; only the EvaluationResult
//! leaves. Losing bid amounts are never returned, logged, or written anywhere
//! by this contract. The evaluation logic lives in `logic.rs` and mirrors
//! src/evaluate.ts in the app repo.

pub mod logic;

#[cfg(target_arch = "wasm32")]
mod contract {
    wit_bindgen::generate!({
        world: "sealed-tender",
        path: "wit",
        generate_all,
    });

    use exports::z::sealed_tender::contracts::{GenericInput, Guest};

    struct Component;

    impl Guest for Component {
        fn evaluate(req: GenericInput) -> Result<Vec<u8>, String> {
            let input = req.input.ok_or_else(|| "missing input".to_string())?;
            let parsed: crate::logic::EvalInput =
                serde_json::from_slice(&input).map_err(|e| format!("invalid input: {e}"))?;
            let result = crate::logic::evaluate(&parsed);
            serde_json::to_vec(&result).map_err(|e| e.to_string())
        }
    }

    export!(Component);
}
