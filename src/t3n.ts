// Terminal 3 (T3N) adapter.
//
// Three modes, chosen at runtime:
//  - "live" / transport "agent-key-rest": an org agent key (t3n_key_...) is
//    available (env T3N_AGENT_KEY, or the file named by T3N_AGENT_KEY_FILE,
//    default ~/.terminal3/agent-key). The agent talks to the testnet node
//    over the stateless REST surface — POST /api/discover (whoami,
//    contracts.list, delegation.check, describe.*) and POST /api/invoke —
//    authenticating with the X-T3N-Api-Key header. This is the path the
//    deployed SealedTender agent uses: its identity, its org membership and
//    its seal-key setup are all real node state, and every call is logged
//    (see NodeCall) so the traction evidence is auditable.
//  - "live" / transport "sdk-session": the tenant claim key (T3N_API_KEY,
//    an ETH private key) is set. The official @terminal3/t3n-sdk opens a
//    session (handshake + authenticate) and returns the tenant DID. This is
//    the path that registers the `sealed-tender-eval` TEE contract and the
//    tenant maps — it needs the root key, so it runs from the tenant's own
//    machine, not from the agent host.
//  - "simulator": no key at all. The Vault in vault.ts enforces the identical
//    separation locally (agent holds commitments + ciphertext only; amounts
//    are used solely inside evaluateInEnclave), so the whole flow can be run
//    and verified offline.
//
// The agent key is read in-process only: it is never printed, logged, or
// included in any error message (the node's own error hygiene does the
// same — InvokeError messages never carry the credential).

import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { generateKeyPairSync, type KeyObject } from "node:crypto";

export const TESTNET_NODE = "https://cn-api.sg.testnet.t3n.terminal3.io";
export const SEAL_CONTRACT = "tee:seal/contracts";
export const SEAL_VERSION = "2.1.3";

/**
 * The registered `sealed-tender-eval` TEE contract (tenant namespace,
 * contract_id 1245, registered 2026-12-06 via a tenant SDK session — see
 * README status). Env-overridable because the name embeds the tenant id.
 */
export const EVAL_CONTRACT =
  process.env.T3N_EVAL_CONTRACT ?? "z:df201cf4333b452fb70302f5dde2ee4fda51fb4c:sealed-tender-eval";
export const EVAL_VERSION = process.env.T3N_EVAL_VERSION ?? "0.1.0";
/** The tenant who registered the eval contract and granted this agent its
 *  `evaluate` function; agent invokes name this DID as `pii_did`. */
export const EVAL_GRANTOR_DID =
  process.env.T3N_EVAL_PII_DID ?? "did:t3n:df201cf4333b452fb70302f5dde2ee4fda51fb4c";

/** Synthetic self-test input for the eval contract — not a real round. */
export const EVAL_CANARY_INPUT = {
  awardRule: "lowest",
  reserveCents: null,
  minBids: 1,
  bids: [
    { bidderDid: "did:t3n:canary-a", amountCents: 100 },
    { bidderDid: "did:t3n:canary-b", amountCents: 200 },
  ],
};

export interface NodeCall {
  ts: string;
  kind: "discover" | "invoke";
  name: string; // discover method or contract function
  status: number; // HTTP status (0 = transport failure)
  ok: boolean;
  requestId: string | null;
  detail: string; // short, secret-free summary (error code / result keys)
}

export interface LiveStatus {
  agentDid: string;
  orgDid: string | null;
  sealKey: { kid: string; generation: number; created: boolean } | { fault: string } | null;
  agentKey: { kid: string } | { fault: string } | null;
  /** Result of the eval-contract canary invoke at connect time. */
  evalContract: { contract: string; version: string; canary: unknown } | { fault: string } | null;
}

export interface T3nSession {
  mode: "live" | "simulator";
  transport: "agent-key-rest" | "sdk-session" | "simulator";
  /** The DID the agent acts as (agent DID in REST mode, tenant DID in SDK mode). */
  tenantDid: string;
  agentDid?: string;
  orgDid?: string;
  client?: T3nRestClient;
  live?: LiveStatus;
}

function loadAgentKey(): string | null {
  if (process.env.T3N_AGENT_KEY) return process.env.T3N_AGENT_KEY.trim();
  const file = process.env.T3N_AGENT_KEY_FILE ?? join(homedir(), ".terminal3", "agent-key");
  try {
    const k = readFileSync(file, "utf8").trim();
    return k.length ? k : null;
  } catch {
    return null;
  }
}

/** Stateless REST client for the T3N node, authenticated by an org agent key. */
export class T3nRestClient {
  readonly baseUrl: string;
  readonly calls: NodeCall[] = [];
  #key: string;
  #agentKeyPair: { publicJwk: Record<string, string>; privateKey: KeyObject } | null = null;

  constructor(key: string, baseUrl = process.env.T3N_NODE_URL ?? TESTNET_NODE) {
    this.#key = key;
    this.baseUrl = baseUrl.replace(/\/$/, "");
  }

  async #post(kind: NodeCall["kind"], name: string, path: string, body: unknown): Promise<any> {
    const ts = new Date().toISOString();
    let status = 0;
    let requestId: string | null = null;
    try {
      const res = await fetch(this.baseUrl + path, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-T3N-Api-Key": this.#key },
        body: JSON.stringify(body),
      });
      status = res.status;
      const json: any = await res.json().catch(() => null);
      requestId = json?.request_id ?? null;
      if (!res.ok) {
        const detail = json?.code ? `${json.code}${json?.reason ? `/${json.reason}` : ""}` : `http ${status}`;
        this.calls.push({ ts, kind, name, status, ok: false, requestId, detail });
        throw new Error(`t3n ${kind} ${name} failed: ${detail} (http ${status})`);
      }
      this.calls.push({ ts, kind, name, status, ok: true, requestId, detail: "ok" });
      return json?.result ?? json;
    } catch (e: any) {
      if (status === 0) {
        this.calls.push({ ts, kind, name, status, ok: false, requestId, detail: "transport failure" });
        throw new Error(`t3n ${kind} ${name} failed: transport failure`);
      }
      throw e;
    }
  }

  discover<T = any>(method: string, params?: unknown): Promise<T> {
    return this.#post("discover", method, "/api/discover", { method, ...(params !== undefined ? { params } : {}) });
  }

  invoke<T = any>(contractId: string, version: string, functionName: string, input: unknown, piiDid?: string): Promise<T> {
    return this.#post("invoke", functionName, "/api/invoke", {
      contract_id: contractId,
      contract_version: version,
      function_name: functionName,
      ...(piiDid ? { pii_did: piiDid } : {}),
      input,
    });
  }

  whoami() {
    return this.discover<{ did: string; organisations: string[]; owner: string | null; name: string | null }>("whoami");
  }

  listContracts(scope: "core" | "org" | "self", opts: { orgDid?: string; piiDid?: string; limit?: number } = {}) {
    return this.discover("contracts.list", {
      scope,
      ...(opts.orgDid ? { org_did: opts.orgDid } : {}),
      ...(opts.piiDid ? { pii_did: opts.piiDid } : {}),
      limit: opts.limit ?? 100,
    });
  }

  checkDelegation(contract: string, piiDid: string, functions: string[], scopes: string[] = []) {
    return this.discover("delegation.check", { contract, pii_did: piiDid, functions, scopes });
  }

  /** Ensure the org's seal key generation exists (tee:seal key-ensure). */
  ensureSealKey(orgDid: string) {
    return this.invoke(SEAL_CONTRACT, SEAL_VERSION, "key-ensure", { org: orgDid });
  }

  /**
   * Run the registered `sealed-tender-eval` contract inside the enclave via
   * the stateless invoke path. The tenant granted this agent the single
   * `evaluate` function on the contract (member delegation, 2026-12-06), so
   * the node accepts the call and bills the agent. Input is the EvalInput
   * JSON the contract shares with src/evaluate.ts. As of 2026-12-06 the
   * node answers these invokes with `bad_request/fuel_exhausted` (HTTP 400)
   * — the call reaches the enclave but the stateless path's fuel budget is
   * exhausted — while the same input succeeds over a tenant SDK session.
   * Callers record the outcome either way, like the seal setup above.
   */
  evaluateOnNode(input: unknown) {
    return this.invoke(EVAL_CONTRACT, EVAL_VERSION, "evaluate", input, EVAL_GRANTOR_DID);
  }

  /**
   * Register this agent's P-256 handover signing key (tee:seal agent-key-set).
   * The keypair is generated per process and the private half never leaves
   * memory; a production deployment persists it in the agent's key store.
   */
  registerAgentKey() {
    if (!this.#agentKeyPair) {
      const { publicKey, privateKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
      const jwk = publicKey.export({ format: "jwk" }) as any;
      this.#agentKeyPair = {
        publicJwk: { kty: jwk.kty, crv: jwk.crv, x: jwk.x, y: jwk.y },
        privateKey,
      };
    }
    return this.invoke(SEAL_CONTRACT, SEAL_VERSION, "agent-key-set", { jwk: this.#agentKeyPair.publicJwk });
  }

  stats() {
    const invokes = this.calls.filter((c) => c.kind === "invoke");
    const discovers = this.calls.filter((c) => c.kind === "discover");
    return {
      nodeCalls: this.calls.length,
      discoverCalls: discovers.length,
      invokeCalls: invokes.length,
      failedCalls: this.calls.filter((c) => !c.ok).length,
    };
  }
}

async function connectRest(key: string): Promise<T3nSession> {
  const client = new T3nRestClient(key);
  const me = await client.whoami();
  const orgDid = me.organisations?.[0] ?? null;
  const live: LiveStatus = { agentDid: me.did, orgDid, sealKey: null, agentKey: null, evalContract: null };
  // Seal setup: real, product-shaped node actions (the org seal key is what
  // bid envelopes are sealed to; the agent key is what it signs handovers
  // with). Faults are recorded in the call log and surfaced, never hidden —
  // the round flow itself does not depend on them yet (see README status).
  if (orgDid) {
    try {
      const r: any = await client.ensureSealKey(orgDid);
      live.sealKey = { kid: r.kid, generation: r.generation, created: !!r.created };
    } catch (e: any) {
      live.sealKey = { fault: e.message };
    }
    try {
      const r: any = await client.registerAgentKey();
      live.agentKey = { kid: r.kid };
    } catch (e: any) {
      live.agentKey = { fault: e.message };
    }
  }
  // Eval-contract canary: one synthetic self-test invoke against the
  // registered sealed-tender-eval contract, so every live start records
  // whether the enclave path answered for this agent. The outcome (result
  // or fault) is surfaced on certificates and in livecheck, never hidden.
  try {
    const r: any = await client.evaluateOnNode(EVAL_CANARY_INPUT);
    live.evalContract = { contract: EVAL_CONTRACT, version: EVAL_VERSION, canary: r };
  } catch (e: any) {
    live.evalContract = { fault: e.message };
  }
  return {
    mode: "live",
    transport: "agent-key-rest",
    tenantDid: me.did,
    agentDid: me.did,
    orgDid: orgDid ?? undefined,
    client,
    live,
  };
}

async function connectSdkSession(key: string): Promise<T3nSession> {
  // Dynamic import so the app runs with zero installed dependencies offline.
  const sdk = await import("@terminal3/t3n-sdk").catch(() => null);
  if (!sdk) {
    throw new Error("T3N_API_KEY is set but @terminal3/t3n-sdk is not installed — run: npm install @terminal3/t3n-sdk tsx");
  }
  const { T3nClient, setEnvironment, loadWasmComponent, resolveTrustAnchor, eth_get_address, metamask_sign, createEthAuthInput } = sdk as any;
  setEnvironment("testnet");
  const wasmComponent = await loadWasmComponent();
  const address = eth_get_address(key);
  const t3n = new T3nClient({
    trustAnchor: await resolveTrustAnchor("testnet"),
    wasmComponent,
    handlers: { EthSign: metamask_sign(address, undefined, key) },
  });
  await t3n.handshake();
  const did = await t3n.authenticate(createEthAuthInput(address));
  return { mode: "live", transport: "sdk-session", tenantDid: did.value };
}

export async function connectT3n(): Promise<T3nSession> {
  const agentKey = loadAgentKey();
  if (agentKey) return connectRest(agentKey);
  const key = process.env.T3N_API_KEY;
  if (key) return connectSdkSession(key);
  return { mode: "simulator", transport: "simulator", tenantDid: "did:t3n:sealedtender-agent" };
}
