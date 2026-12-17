# SealedTender

**Confidential bid evaluation on Terminal 3 — an agent that runs sealed-bid
rounds without ever seeing the bids.**

Built for the [Terminal 3 Build+Scale Agent Micro Grant](https://dorahacks.io/hackathon/t3-build-scale-grant/detail)
(DoraHacks, closes 24 Dec 2026).

## The problem

Small organisations run sealed-bid rounds constantly — freelancer selection,
DAO grants, procurement, salary benchmarking — and almost always do it through
one person's inbox or a shared spreadsheet. The "sealed" part is fiction: the
organiser can peek, leak, or be accused of rigging. SealedTender removes the
trusted human from the loop entirely.

## How it works

1. **Open** — an organiser (`did:t3n` identity) opens a round: description,
   award rule (lowest-wins procurement or highest-wins auction), optional
   reserve, minimum bids. The policy is hashed into the round record.
2. **Bid** — each bidder seals a bid: the amount is encrypted and stored in the
   bidder's private space; the agent receives only a SHA-256 **commitment**
   and the ciphertext. The agent *cannot* read an amount — there is no API
   for it.
3. **Close** — the `sealed-tender-eval` contract evaluates the sealed bids and
   returns only: winner DID, winning amount, and aggregates (count, median,
   spread). Losing amounts are never revealed to anyone.
4. **Prove** — the agent publishes a result certificate (policy hash,
   commitment list, contract identity, outcome). Any bidder can later open
   their own commitment to prove the result was computed over the real bids.
   Every agent action is appended to a hash-chained audit log.

## Terminal 3 integration

- Identities: every participant is a `did:t3n` DID; traction = unique DIDs ×
  metered actions, surfaced on the built-in analytics view.
- **Live agent (running now):** the deployed agent
  `did:t3n:a4fe97153cbc1e5108203f61f308a9df83348d04` (`sealedtender-agent`,
  org `clever-harbor` `did:t3n:6716ce50f3e7a57f4cf6acc4fb686eac3af2face`)
  talks to the T3N testnet node over the stateless REST surface
  (`/api/discover` + `/api/invoke`, `X-T3N-Api-Key` auth). Its identity and
  org membership are resolved by the node (`whoami`), its delegation grants
  are verified on-node (`delegation.check`: authorised for the `tee:seal`
  functions it depends on), and every node call is logged in-process — run
  `node src/cli.ts livecheck` to see the evidence, or `demo` for the full
  round with the call log attached. The tenant has also granted this agent
  the `evaluate` function of the registered `sealed-tender-eval` contract;
  each live start probes it with a synthetic canary invoke and records the
  outcome (see the platform-limits section for the current fuel fault).
- Private data: on T3N, bids live in bidder-private tenant maps
  (`z:<tid>:…`, writer = bidder only). Tenant maps are session-gated, so
  the sealed bids stay in the local vault (same AES-256-GCM + commitment
  scheme); only commitments ever move.
- Decision: `contracts/sealed-tender-eval/` is a Rust→WASM **TEE contract**
  (crate built from the evaluation logic in `contracts/sealed-tender-eval.rs`),
  registered on T3N testnet as contract_id **1245**, v0.1.0. On the network
  it runs inside the enclave on decrypted bids. Its logic mirrors
  `src/evaluate.ts` line for line — the local simulator and the enclave can
  be diffed, so "trust us" is replaced by "check the code". Session-mode
  execution is verified: a tenant SDK session executed `evaluate` on the
  demo round and the enclave returned exactly the local engine's result.
- `src/t3n.ts` is the adapter with three modes: agent-key REST (live,
  above), SDK session with the tenant claim key (the contract-registration
  path — needs the root key, so it runs from the tenant's machine), and the
  offline simulator with the identical data flow.

## Run it

```bash
# CLI demo — a full round with 5 scripted bidders (incl. an over-reserve bid
# and an exact tie, broken deterministically by DID):
node src/cli.ts demo        # Node >= 22, zero dependencies

# Web UI:
node src/server.ts          # http://localhost:8734

# Live on T3N testnet: the app reads the org agent key from
# ~/.terminal3/agent-key (or T3N_AGENT_KEY / T3N_AGENT_KEY_FILE):
node src/cli.ts demo        # reports: T3N mode: live, transport agent-key-rest
node src/cli.ts livecheck   # node diagnostics + full call log (traction evidence)
```

## Layout

```
src/evaluate.ts   award-rule engine — the specification both runtimes share
src/vault.ts      sealed-bid vault (AES-256-GCM + commitments); the "enclave"
src/agent.ts      round lifecycle, hash-chained audit log, analytics counters
src/t3n.ts        Terminal 3 adapter (live SDK / simulator switch)
src/cli.ts        scripted demo + analytics
src/server.ts     dependency-free web UI
contracts/        the TEE contract: sealed-tender-eval.rs (logic spec) and
                  sealed-tender-eval/ (the registered Rust crate → wasm32-wasip2)
```

## Status

Live on T3N testnet (agent-key REST): tenant, organisation `clever-harbor`
and agent `sealedtender-agent` (funded with 5,000 test credits) are created;
the app resolves its real DID from the node, verifies its delegation grants
on-node, and logs every node call. Full demo runs end-to-end in live mode
(`../live-demo-output.txt`, `../livecheck-output.txt`).

Known platform limits, verified 2026-12-06:

- **Contract execution via `/api/invoke` currently faults node-side**, in
  two distinct ways. The `tee:` system contracts (tee:seal `key-ensure` /
  `agent-key-set`, tee:gateway, tee:flows) return HTTP 500
  `internal_error/internal_fault` — reproduced with raw REST, the official
  `@terminal3/t3n-client` `invoke`, and the vendor's own
  `ensureSealKey`/`registerAgentKey` wrappers, while all discover reads
  succeed and `delegation.check` confirms the agent is authorised. Our own
  contract behaves differently: the tenant granted the agent its
  `evaluate` function, the invoke reaches the enclave, and the node then
  answers HTTP 400 `bad_request/fuel_exhausted` — the stateless path's
  fuel budget is exhausted by the component, while the *same input*
  succeeds over a tenant SDK session (`tenant.contracts.execute`). The
  app records both faults in its call log and certificates instead of
  hiding them; the seal-setup and eval-canary calls succeed-or-fault
  transparently on each start.
- **Credit balance readback is not available to the agent key.**
  `token.get-balance` / `token.get-usage` are sealed to SDK sessions
  (root key); metering itself is server-side. Analytics therefore reports
  real node-call counts, never an invented credit figure.
- **Tenant maps / org-data are session-gated** (and `/api/invoke` refuses
  `tee:` system contracts other than flows/gateway/seal), so on-node bid
  storage in tenant maps still waits on the session path.
- **Session execution is root-key-gated.** The one execution path that
  works today — a tenant SDK session with the account root key — cannot
  run unattended on the agent host: the root key must be present in the
  environment of each session, so it is supplied per session by the
  tenant, never stored on the host. Metering evidence for the
  registration + session work: `../usage-evidence.txt` (tenant balance
  delta ≈ 1,771.16 credits across the registration session window; the
  `token usage` ledger feed returned no line items yet, settlement seq 0).

This repo is public at https://github.com/sen607836-cpu/sealed-tender.
Remaining for the live entry: host the UI publicly and submit the
DoraHacks entry with the demo video.
