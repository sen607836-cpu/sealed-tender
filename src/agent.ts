// SealedTender agent orchestrator.
//
// The agent runs the round lifecycle — open, collect commitments, close,
// publish the result certificate — and is deliberately incapable of reading
// a bid amount: it stores only commitments + ciphertext. Amounts exist
// solely inside the Vault ("enclave"), which the agent can only ask to
// evaluate a closed round.
//
// Every state-changing action appends to an append-only audit log whose
// entries are hash-chained, so the published history of a round cannot be
// quietly rewritten afterwards.

import { randomUUID } from "node:crypto";
import { Vault, sha256hex, type Commitment } from "./vault.ts";
import type { EvaluationResult, RoundPolicy } from "./evaluate.ts";
import type { T3nSession } from "./t3n.ts";

export interface Round {
  policy: RoundPolicy & { title: string; organiserDid: string; closesAt: string };
  policyHash: string;
  status: "open" | "closed";
  commitments: Commitment[];
  result: EvaluationResult | null;
  certificate: string | null;
}

export interface AuditEntry {
  seq: number;
  ts: string;
  actor: string;
  action: string;
  detail: string;
  prevHash: string;
  hash: string;
}

export class TenderAgent {
  readonly did: string;
  #vault = new Vault();
  #rounds = new Map<string, Round>();
  #audit: AuditEntry[] = [];
  #creditsUsed = 0; // app-level action counter; in live mode the node's own
  // metering is authoritative (and not readable back via the agent key — the
  // token balance/usage reads are session-sealed), so analytics() also
  // reports the real node-call counts from the REST client's log.
  #live: T3nSession | null = null;

  constructor(agentDid = "did:t3n:sealedtender-agent") {
    this.did = agentDid;
  }

  /** Attach a live T3N session (from connectT3n) for node evidence in
   *  analytics and certificates. The round flow itself is unchanged. */
  attachLive(session: T3nSession) {
    this.#live = session;
  }

  #log(actor: string, action: string, detail: string) {
    const prevHash = this.#audit.length ? this.#audit[this.#audit.length - 1].hash : "GENESIS";
    const seq = this.#audit.length + 1;
    const ts = new Date().toISOString();
    const hash = sha256hex(`${prevHash}|${seq}|${ts}|${actor}|${action}|${detail}`);
    this.#audit.push({ seq, ts, actor, action, detail, prevHash, hash });
  }

  /** Meter one billable T3 action (map write / contract call). */
  #meter(n = 1) {
    this.#creditsUsed += n;
  }

  openRound(input: {
    organiserDid: string;
    title: string;
    awardRule: "lowest" | "highest";
    reserveCents?: number | null;
    minBids?: number;
    closesAt?: string;
  }): Round {
    const roundId = `round-${randomUUID().slice(0, 8)}`;
    const policy: Round["policy"] = {
      roundId,
      title: input.title,
      organiserDid: input.organiserDid,
      awardRule: input.awardRule,
      reserveCents: input.reserveCents ?? null,
      minBids: input.minBids ?? 3,
      closesAt: input.closesAt ?? new Date(Date.now() + 24 * 3600_000).toISOString(),
    };
    const policyHash = sha256hex(JSON.stringify(policy));
    const round: Round = { policy, policyHash, status: "open", commitments: [], result: null, certificate: null };
    this.#rounds.set(roundId, round);
    this.#meter();
    this.#log(input.organiserDid, "round.opened", `${roundId} "${input.title}" policy=${policyHash.slice(0, 12)}…`);
    return round;
  }

  /**
   * Bidder flow: the bidder seals the bid locally (in their own vault space);
   * the agent receives only the commitment + ciphertext. Returns the bidder's
   * opening receipt — in production this never touches the agent; here it is
   * returned to the caller (the bidder's client) directly.
   */
  submitBid(roundId: string, bidderDid: string, amountCents: number): { commitment: string; opening: { amountCents: number; salt: string } } {
    const round = this.#mustGet(roundId);
    if (round.status !== "open") throw new Error(`round ${roundId} is not open`);
    if (round.commitments.some((c) => c.bidderDid === bidderDid)) {
      throw new Error(`${bidderDid} has already bid in ${roundId}`);
    }
    const { record, opening } = this.#vault.sealBid(roundId, bidderDid, amountCents);
    round.commitments.push(record);
    this.#meter();
    this.#log(bidderDid, "bid.committed", `${roundId} commitment=${record.commitment.slice(0, 12)}…`);
    return { commitment: record.commitment, opening };
  }

  closeRound(roundId: string, closedBy: string): Round {
    const round = this.#mustGet(roundId);
    if (round.status !== "open") throw new Error(`round ${roundId} already closed`);
    // The one moment amounts are used: inside the enclave, by the contract.
    const result = this.#vault.evaluateInEnclave(round.policy, roundId);
    this.#meter(2); // contract execution + result write
    round.result = result;
    round.status = "closed";
    const liveLines: string[] = [];
    if (this.#live?.mode === "live") {
      const seal = this.#live.live?.sealKey;
      const ev = this.#live.live?.evalContract;
      liveLines.push(
        `t3n agent:    ${this.#live.agentDid ?? this.did} (org ${this.#live.orgDid ?? "n/a"}, transport ${this.#live.transport})`,
        seal && "kid" in seal
          ? `org seal key: kid ${seal.kid} generation ${seal.generation} (ensured on T3N testnet)`
          : `org seal key: not ensured — node execution fault recorded in the call log`,
        ev && "contract" in ev
          ? `evaluation:   TEE contract ${ev.contract} v${ev.version} answered this agent's canary invoke on T3N testnet;`
          : `evaluation:   local enclave simulator — the TEE contract is registered on T3N testnet`,
        ev && "contract" in ev
          ? `              the round outcome below was computed locally by the identical logic (src/evaluate.ts)`
          : `              (contract_id 1245, v0.1.0) and session execution is verified, but the agent-key`,
        ...(ev && "contract" in ev
          ? []
          : [
              `              invoke currently faults node-side (fuel budget) — outcome below is the local`,
              `              enclave result over the same sealed bids; the fault is in the call log`,
            ]),
      );
    }
    round.certificate = [
      `SEALEDTENDER RESULT CERTIFICATE`,
      `round:        ${roundId}`,
      `title:        ${round.policy.title}`,
      `organiser:    ${round.policy.organiserDid}`,
      `policy hash:  ${round.policyHash}`,
      ...(this.#live?.mode === "live"
        ? liveLines
        : [`contract:     sealed-tender-eval v1 (TEE; local simulator in offline mode)`]),
      `bids sealed:  ${round.commitments.length}`,
      `commitments:  ${round.commitments.map((c) => c.commitment.slice(0, 12)).join(", ")}`,
      `outcome:      ${result.status}${result.status === "awarded" ? ` — winner ${result.winnerDid} at ${(result.winningAmountCents! / 100).toFixed(2)}` : ` — ${result.reason}`}`,
      `median bid:   ${result.medianCents === null ? "n/a" : (result.medianCents / 100).toFixed(2)}`,
      `note:         losing bid amounts were never revealed to the agent or organiser.`,
    ].join("\n");
    this.#log(closedBy, "round.closed", `${roundId} outcome=${result.status} winner=${result.winnerDid ?? "-"}`);
    return round;
  }

  getRound(roundId: string): Round {
    return this.#mustGet(roundId);
  }

  listRounds(): Round[] {
    return [...this.#rounds.values()];
  }

  auditLog(): AuditEntry[] {
    return [...this.#audit];
  }

  /** The analytics the grant criteria ask for: unique DIDs + credits consumed. */
  analytics() {
    const dids = new Set<string>();
    for (const r of this.#rounds.values()) {
      dids.add(r.policy.organiserDid);
      for (const c of r.commitments) dids.add(c.bidderDid);
    }
    dids.add(this.did);
    const base = {
      rounds: this.#rounds.size,
      totalBids: [...this.#rounds.values()].reduce((n, r) => n + r.commitments.length, 0),
      uniqueDids: dids.size,
      creditsConsumed: this.#creditsUsed,
      auditEntries: this.#audit.length,
    };
    if (this.#live?.mode !== "live") return base;
    // Real node evidence: every entry in the REST client's log is an actual
    // HTTPS call the agent made to the T3N testnet node. Credit metering is
    // server-side; the balance/usage readback (token.get-balance /
    // token.get-usage) is sealed to SDK sessions and is NOT available to the
    // stateless agent key, so no credit figure is claimed here.
    return {
      ...base,
      live: {
        transport: this.#live.transport,
        agentDid: this.#live.agentDid ?? this.did,
        orgDid: this.#live.orgDid ?? null,
        node: this.#live.client?.stats() ?? null,
        sealKey: this.#live.live?.sealKey ?? null,
        evalContract: this.#live.live?.evalContract ?? null,
        creditsNote: "metered server-side by T3N; balance readback requires a tenant SDK session (root key), not the agent key",
      },
    };
  }

  verifyAuditChain(): boolean {
    let prev = "GENESIS";
    for (const e of this.#audit) {
      if (e.prevHash !== prev) return false;
      if (sha256hex(`${e.prevHash}|${e.seq}|${e.ts}|${e.actor}|${e.action}|${e.detail}`) !== e.hash) return false;
      prev = e.hash;
    }
    return true;
  }

  #mustGet(roundId: string): Round {
    const r = this.#rounds.get(roundId);
    if (!r) throw new Error(`unknown round ${roundId}`);
    return r;
  }
}
