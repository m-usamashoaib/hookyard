// Load test for the ingest address: every request is a distinct, correctly signed Stripe event,
// so each one is verified, stored and queued (not answered as a duplicate).
//
//   npm run load -- http://localhost:8080 [seconds] [connections]
//
// Start the server with EVENTS_PER_DAY raised, or the workspace hits its daily limit.

import { createHmac, randomUUID } from "node:crypto";
import autocannon from "autocannon";

const [base = "http://localhost:8080", seconds = "10", connections = "50"] = process.argv.slice(2);

const res = await fetch(`${base}/api/workspaces`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
if (!res.ok) throw new Error(`Couldn't create a workspace: ${res.status}`);
const { token } = (await res.json()) as { token: string };
const api = (path: string, init: RequestInit = {}) =>
  fetch(`${base}${path}`, { ...init, headers: { authorization: `Bearer ${token}`, "content-type": "application/json" } });
const w = (await (await api("/api/workspace")).json()) as {
  sources: { ingestUrl: string; secret: string }[];
  destinations: { id: string }[];
};
// Measure taking webhooks in: pause the destinations so sending doesn't compete for the database.
for (const d of w.destinations) await api(`/api/destinations/${d.id}`, { method: "PATCH", body: JSON.stringify({ active: false }) });

const { ingestUrl, secret } = w.sources[0];
const path = new URL(ingestUrl).pathname;

const result = await autocannon({
  url: base,
  duration: Number(seconds),
  connections: Number(connections),
  requests: [
    {
      method: "POST",
      path,
      setupRequest: (req) => {
        const body = JSON.stringify({ id: `evt_${randomUUID()}`, object: "event", type: "payment_intent.succeeded", data: { object: { amount: 2000 } } });
        const t = Math.floor(Date.now() / 1000);
        const v1 = createHmac("sha256", secret).update(`${t}.${body}`).digest("hex");
        return { ...req, body, headers: { "content-type": "application/json", "stripe-signature": `t=${t},v1=${v1}` } };
      },
    },
  ],
});

const ok = result["2xx"];
console.log(`
${ok} events stored in ${seconds} s with ${connections} connections: ${Math.round(ok / Number(seconds))} per second
latency p50 ${result.latency.p50} ms, p99 ${result.latency.p99} ms
non-2xx answers: ${result.non2xx}, errors: ${result.errors}, timeouts: ${result.timeouts}`);
