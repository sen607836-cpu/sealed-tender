// The vault simulates a bidder-private T3 tenant map (z:<tid>:...) plus the
// enclave boundary. Bid amounts are stored AES-256-GCM encrypted under a key
// that lives only inside this module instance ("the enclave"). The agent
// orchestrator can deposit ciphertext and read commitments, but has no API
// to read an amount back — the only way amounts are used is by handing the
// vault to evaluateInEnclave(), which returns aggregates + winner only.
//
// On the real T3 Network this separation is enforced by hardware (TEE) and by
// tenant-map ACLs instead of by module discipline; the data flow is identical.

import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
import { evaluate, type EvaluationResult, type RoundPolicy, type SealedBid } from "./evaluate.ts";

export function sha256hex(s: string): string {
  return createHash("sha256").update(s, "utf8").digest("hex");
}

/** A bid commitment the agent is allowed to see and publish. */
export interface Commitment {
  bidderDid: string;
  commitment: string; // sha256(roundId | bidderDid | amountCents | salt)
  ciphertextB64: string; // amount+salt, encrypted to the enclave key
}

interface VaultEntry {
  bidderDid: string;
  ciphertext: Buffer;
  iv: Buffer;
  tag: Buffer;
  commitment: string;
}

export class Vault {
  #key: Buffer = randomBytes(32);
  #entries = new Map<string, VaultEntry>(); // key: roundId|bidderDid

  /** Bidder-side: seal a bid. Returns the public commitment for the agent, plus
   *  the bidder's private opening receipt (amount + salt) for later proof. */
  sealBid(
    roundId: string,
    bidderDid: string,
    amountCents: number,
  ): { record: Commitment; opening: { amountCents: number; salt: string } } {
    if (!Number.isInteger(amountCents) || amountCents < 0) {
      throw new Error("amount must be a non-negative integer (minor units)");
    }
    const salt = randomBytes(16).toString("hex");
    const commitment = sha256hex(`${roundId}|${bidderDid}|${amountCents}|${salt}`);
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", this.#key, iv);
    const plaintext = Buffer.from(JSON.stringify({ amountCents, salt }), "utf8");
    const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
    this.#entries.set(`${roundId}|${bidderDid}`, {
      bidderDid,
      ciphertext,
      iv,
      tag: cipher.getAuthTag(),
      commitment,
    });
    return {
      record: { bidderDid, commitment, ciphertextB64: ciphertext.toString("base64") },
      opening: { amountCents, salt },
    };
  }

  /** Bidder-side: prove later that a commitment was yours, without the vault. */
  static verifyCommitment(roundId: string, c: Commitment, amountCents: number, salt: string): boolean {
    return sha256hex(`${roundId}|${c.bidderDid}|${amountCents}|${salt}`) === c.commitment;
  }

  /** Enclave-side: decrypt all bids for a round and evaluate. Amounts never leave. */
  evaluateInEnclave(policy: RoundPolicy, roundId: string): EvaluationResult {
    const bids: SealedBid[] = [];
    for (const [k, e] of this.#entries) {
      if (!k.startsWith(`${roundId}|`)) continue;
      const decipher = createDecipheriv("aes-256-gcm", this.#key, e.iv);
      decipher.setAuthTag(e.tag);
      const plain = JSON.parse(
        Buffer.concat([decipher.update(e.ciphertext), decipher.final()]).toString("utf8"),
      ) as { amountCents: number; salt: string };
      // Defence in depth: the decrypted bid must match its public commitment.
      const expect = sha256hex(`${roundId}|${e.bidderDid}|${plain.amountCents}|${plain.salt}`);
      if (expect !== e.commitment) throw new Error("enclave integrity check failed");
      bids.push({ bidderDid: e.bidderDid, amountCents: plain.amountCents });
    }
    return evaluate(policy, bids);
  }
}
