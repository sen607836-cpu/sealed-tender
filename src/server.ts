// Minimal web UI for SealedTender — no dependencies, Node's http module only.
//   node src/server.ts   ->  http://localhost:8734
// Pages: open a round, bid in a round (amount goes straight to the vault;
// the page never displays other bids), close a round, view the certificate
// and the analytics the grant submission needs.

import { createServer } from "node:http";
import { TenderAgent } from "./agent.ts";
import { connectT3n } from "./t3n.ts";

const session = await connectT3n();
const agent = new TenderAgent(session.tenantDid);
agent.attachLive(session);
const esc = (s: string) => s.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]!);
const page = (body: string) => `<!doctype html><meta charset="utf-8"><title>SealedTender</title>
<style>body{font-family:system-ui;max-width:760px;margin:2rem auto;padding:0 1rem}input,select,button{padding:.4rem;margin:.2rem 0}pre{background:#111;color:#eee;padding:1rem;overflow:auto}fieldset{margin:1rem 0}</style>
<h1>SealedTender</h1><p>Confidential bid evaluation on Terminal 3 — the agent never sees the bids. Mode: <b>${session.mode}</b>${session.mode === "live" ? ` (${session.transport}, agent ${session.agentDid ?? session.tenantDid})` : ""}</p>${body}`;

async function form(req: any): Promise<Record<string, string>> {
  const chunks: Buffer[] = [];
  for await (const c of req) chunks.push(c as Buffer);
  return Object.fromEntries(new URLSearchParams(Buffer.concat(chunks).toString()));
}

const server = createServer(async (req, res) => {
  const url = new URL(req.url!, "http://x");
  try {
    if (req.method === "POST" && url.pathname === "/open") {
      const f = await form(req);
      const r = agent.openRound({
        organiserDid: f.organiser || "did:t3n:web-organiser",
        title: f.title || "Untitled round",
        awardRule: f.rule === "highest" ? "highest" : "lowest",
        reserveCents: f.reserve ? Math.round(parseFloat(f.reserve) * 100) : null,
        minBids: 3,
      });
      res.end(page(`<p>Round opened: <b>${r.policy.roundId}</b> — policy hash <code>${r.policyHash.slice(0, 16)}…</code></p><p><a href="/">Back</a></p>`));
      return;
    }
    if (req.method === "POST" && url.pathname === "/bid") {
      const f = await form(req);
      const { commitment } = agent.submitBid(f.round, f.bidder || "did:t3n:web-bidder", Math.round(parseFloat(f.amount) * 100));
      res.end(page(`<p>Bid sealed. Your commitment: <code>${commitment}</code></p><p>The amount was written to the vault only — it appears nowhere on this server.</p><p><a href="/">Back</a></p>`));
      return;
    }
    if (req.method === "POST" && url.pathname === "/close") {
      const f = await form(req);
      const r = agent.closeRound(f.round, "did:t3n:web-organiser");
      res.end(page(`<pre>${esc(r.certificate!)}</pre><p><a href="/">Back</a></p>`));
      return;
    }
    const rounds = agent.listRounds();
    const a = agent.analytics();
    res.end(page(`
<fieldset><legend>Open a round</legend><form method="post" action="/open">
<input name="title" placeholder="What are you buying / awarding?" size="50" required><br>
<input name="organiser" placeholder="Your DID (did:t3n:...)" size="50"><br>
<select name="rule"><option value="lowest">Lowest bid wins (procurement)</option><option value="highest">Highest bid wins (auction)</option></select>
<input name="reserve" placeholder="Reserve (e.g. 900.00)" size="14">
<button>Open round</button></form></fieldset>
<fieldset><legend>Bid (sealed)</legend><form method="post" action="/bid">
<input name="round" placeholder="Round id" size="20" required>
<input name="bidder" placeholder="Your DID" size="34">
<input name="amount" placeholder="Amount (e.g. 645.50)" size="14" required>
<button>Seal bid</button></form></fieldset>
<fieldset><legend>Close a round</legend><form method="post" action="/close">
<input name="round" placeholder="Round id" size="20" required>
<button>Close &amp; evaluate in enclave</button></form></fieldset>
<h2>Rounds</h2>${rounds.length ? rounds.map((r) => `<p><b>${r.policy.roundId}</b> — ${esc(r.policy.title)} · ${r.status} · ${r.commitments.length} sealed bid(s)</p>`).join("") : "<p>None yet.</p>"}
<h2>Analytics (grant proof)</h2><pre>${JSON.stringify(a, null, 2)}</pre>`));
  } catch (e: any) {
    res.statusCode = 400;
    res.end(page(`<p>Error: ${esc(e.message)}</p><p><a href="/">Back</a></p>`));
  }
});
server.listen(8734, () => console.log("SealedTender UI on http://localhost:8734"));
