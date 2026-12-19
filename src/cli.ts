#!/usr/bin/env node
// hookyard listen --forward http://localhost:3000/webhooks
// Waits for webhooks sent to your Hookyard source and forwards each to a server on your
// machine, then reports the result, so failures are retried like any other destination.

import { send } from "./send.ts";

const args = process.argv.slice(2);
const flag = (name: string) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args[i + 1] : undefined;
};

const command = args[0];
const server = (flag("server") ?? process.env.HOOKYARD_URL ?? "https://hookyard.onrender.com").replace(/\/$/, "");
const token = flag("token") ?? process.env.HOOKYARD_TOKEN ?? "";
const forward = flag("forward");

if (command !== "listen" || !forward || !token) {
  console.log(`Usage: hookyard listen --forward <local URL> [--token <hy_...>] [--server <url>]

  --forward  where to send each webhook, e.g. http://localhost:3000/webhooks
  --token    your workspace token (or set HOOKYARD_TOKEN)
  --server   the Hookyard server (or set HOOKYARD_URL), default ${server}`);
  process.exit(command === "listen" ? 1 : 0);
}

const target = new URL(forward);
if (!["localhost", "127.0.0.1", "[::1]"].includes(target.hostname))
  console.warn(`Note: forwarding to ${target.host}, which isn't this machine.`);

const api = (path: string, init: RequestInit = {}) =>
  fetch(`${server}${path}`, { ...init, headers: { authorization: `Bearer ${token}`, "content-type": "application/json", ...init.headers } });

type Delivery = { deliveryId: string; leaseToken: string; eventId: string; attempt: number; method: string; headers: Record<string, string>; body: string };

let stopping = false;
process.on("SIGINT", () => {
  stopping = true;
  console.log("\nStopping. Anything not finished is retried later.");
  process.exit(0);
});

console.log(`Forwarding webhooks to ${forward}. Press Ctrl+C to stop.`);
let failures = 0;
while (!stopping) {
  let res: Response;
  try {
    res = await api("/api/cli/next?wait=20");
  } catch (err) {
    failures++;
    console.error(`Can't reach ${server} (${(err as Error).message}). Trying again...`);
    await new Promise((r) => setTimeout(r, Math.min(30_000, 1000 * 2 ** failures)));
    continue;
  }
  failures = 0;
  if (res.status === 401) {
    console.error("The token was refused. Check it, or create a new one on the dashboard.");
    process.exit(1);
  }
  if (res.status === 204) continue; // nothing yet: ask again
  if (!res.ok) {
    console.error(`The server answered ${res.status}. Trying again...`);
    await new Promise((r) => setTimeout(r, 5000));
    continue;
  }
  const d = (await res.json()) as Delivery;
  const result = await send(forward, { headers: d.headers, body: Buffer.from(d.body, "base64"), allowPrivate: true });
  const shown = result.status ?? result.error;
  console.log(`${new Date().toLocaleTimeString()}  ${d.eventId}  attempt ${d.attempt}  →  ${shown}  (${result.durationMs} ms)`);
  await api("/api/cli/result", {
    method: "POST",
    body: JSON.stringify({ deliveryId: d.deliveryId, leaseToken: d.leaseToken, status: result.status, durationMs: result.durationMs, response: result.response, error: result.error }),
  }).catch((err) => console.error(`Couldn't report the result (${err.message}); it will be retried.`));
}
