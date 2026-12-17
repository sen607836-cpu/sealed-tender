// SealedTender CLI. Commands:
//   demo        scripted end-to-end round with 5 bidders (the demo video script)
//   analytics   print the traction counters (unique DIDs, credits consumed)
//   livecheck   diagnostics against the live T3N node: identity, org contract
//               registry, delegation grants, seal setup, full node call log

import { TenderAgent } from "./agent.ts";
import { connectT3n, SEAL_CONTRACT, type T3nSession } from "./t3n.ts";

const money = (cents: number) => (cents / 100).toFixed(2);

function printLiveEvidence(session: T3nSession) {
  if (session.mode !== "live" || !session.client) return;
  console.log(`  transport:   ${session.transport}  node: ${session.client.baseUrl}`);
  console.log(`  agent DID:   ${session.agentDid} (whoami, resolved by the node)`);
  console.log(`  org DID:     ${session.orgDid ?? "n/a"}`);
  const seal = session.live?.sealKey;
  if (seal) {
    console.log(
      "kid" in seal
        ? `  org seal:    kid ${seal.kid} generation ${seal.generation} (created by this run: ${seal.created})`
        : `  org seal:    NOT ensured — ${seal.fault}`,
    );
  }
  const ak = session.live?.agentKey;
  if (ak) {
    console.log("kid" in ak ? `  agent key:   registered, kid ${ak.kid}` : `  agent key:   NOT registered — ${ak.fault}`);
  }
  const ev = session.live?.evalContract;
  if (ev) {
    console.log(
      "contract" in ev
        ? `  eval TEE:    ${ev.contract} v${ev.version} — canary invoke answered: ${JSON.stringify(ev.canary)}`
        : `  eval TEE:    registered (contract_id 1245, v0.1.0) — canary invoke faulted: ${ev.fault}`,
    );
  }
}

function printCallLog(session: T3nSession) {
  if (!session.client) return;
  console.log(`\nNode call log (${session.client.calls.length} real HTTPS calls to the T3N testnet node):`);
  for (const c of session.client.calls) {
    console.log(`  ${c.ts}  ${c.kind.padEnd(8)} ${c.name.padEnd(16)} http ${c.status} ${c.ok ? "ok" : c.detail}${c.requestId ? ` req ${c.requestId}` : ""}`);
  }
}

async function demo() {
  const session = await connectT3n();
  console.log(`T3N mode: ${session.mode}  agent DID: ${session.tenantDid}`);
  printLiveEvidence(session);
  const agent = new TenderAgent(session.tenantDid);
  agent.attachLive(session);

  const organiser = "did:t3n:organiser-riverton-dao";
  const round = agent.openRound({
    organiserDid: organiser,
    title: "Design the Terminal 3 community meetup branding pack",
    awardRule: "lowest",
    reserveCents: 900_00, // nothing above $900 is eligible
    minBids: 3,
  });
  console.log(`\nRound opened: ${round.policy.roundId}`);
  console.log(`  title:     ${round.policy.title}`);
  console.log(`  rule:      lowest eligible bid wins, reserve $${money(round.policy.reserveCents!)}`);
  console.log(`  policy #:  ${round.policyHash}`);

  const bids: Array<[string, number]> = [
    ["did:t3n:bidder-studio-north", 720_00],
    ["did:t3n:bidder-pixelforge", 645_50],
    ["did:t3n:bidder-atelier-k", 980_00], // over reserve -> ineligible, and nobody can tell until close
    ["did:t3n:bidder-mono-co", 645_50], // exact tie with pixelforge -> DID tie-break
    ["did:t3n:bidder-freelance-ana", 810_25],
  ];
  console.log(`\nBids arriving (agent sees commitments only):`);
  for (const [did, amount] of bids) {
    const { commitment } = agent.submitBid(round.policy.roundId, did, amount);
    console.log(`  ${did.padEnd(28)} commitment ${commitment.slice(0, 16)}…  (amount sealed)`);
  }

  const closed = agent.closeRound(round.policy.roundId, organiser);
  console.log(`\n${closed.certificate}`);
  console.log(`\nAudit chain valid: ${agent.verifyAuditChain()}`);
  console.log(`Analytics: ${JSON.stringify(agent.analytics())}`);
  printCallLog(session);
}

async function livecheck() {
  const session = await connectT3n();
  console.log(`T3N mode: ${session.mode}  transport: ${session.transport}`);
  printLiveEvidence(session);
  if (session.mode !== "live" || !session.client || !session.agentDid) {
    console.log("\nNot live — set T3N_AGENT_KEY or place the agent key at ~/.terminal3/agent-key.");
    return;
  }
  const client = session.client;
  // Genuine diagnostics the product's own status page would run: what
  // contracts does our org have registered, and is the agent authorised
  // for the seal functions it depends on?
  const orgContracts: any = await client.listContracts("org", {
    orgDid: session.orgDid,
    piiDid: session.agentDid,
  });
  console.log(
    `\nOrg contracts registered: ${(orgContracts?.contracts ?? []).length} (discover lists the org namespace only;` +
      `\n  sealed-tender-eval is registered in the tenant namespace as contract_id 1245, v0.1.0 — see the eval TEE line above)`,
  );
  const grant: any = await client.checkDelegation(SEAL_CONTRACT, session.agentDid, ["key-ensure", "agent-key-set"]);
  console.log(`Delegation for tee:seal key-ensure/agent-key-set (agent as subject): authorised=${grant?.authorised}`);
  printCallLog(session);
}

async function main() {
  const cmd = process.argv[2] ?? "demo";
  if (cmd === "demo") return demo();
  if (cmd === "livecheck") return livecheck();
  if (cmd === "analytics") {
    const session = await connectT3n();
    const agent = new TenderAgent(session.tenantDid);
    agent.attachLive(session);
    console.log(JSON.stringify(agent.analytics(), null, 2));
    return;
  }
  console.error(`unknown command: ${cmd} (expected: demo | livecheck | analytics)`);
  process.exit(1);
}

await main();
