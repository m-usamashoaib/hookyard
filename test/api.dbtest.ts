// The HTTP side, end to end: a real server on a real port, real Stripe signatures, and the
// CLI running as its own process.
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { createHmac } from "node:crypto";
import { join } from "node:path";
import { after, before, test } from "node:test";
import Stripe from "stripe";
import { freePort } from "../scripts/postgres.ts";
import { receiver, testDatabase, type TestDb } from "./helpers.ts";

let t: TestDb;
let base = "";
let app: { close: () => Promise<unknown> };
let worker: { stop: () => Promise<void> };
const stripe = new Stripe("sk_test_x");
const children: ChildProcess[] = [];

before(async () => {
  process.env.NODE_ENV = "test";
  t = await testDatabase();
  const { buildServer } = await import("../src/server.ts");
  const { startWorker } = await import("../src/worker.ts");
  const port = await freePort();
  base = `http://127.0.0.1:${port}`;
  worker = startWorker({ concurrency: 4, idleMs: 50, allowPrivate: true, log: () => {} });
  const server = buildServer({ publicUrl: base, allowPrivate: true, metricsToken: "m-token" });
  await server.listen({ port, host: "127.0.0.1" });
  app = server;
});
after(async () => {
  for (const c of children) c.kill();
  await worker?.stop();
  await app?.close();
  await t?.close();
});

const http = (path: string, init: RequestInit & { token?: string; json?: unknown } = {}) =>
  fetch(base + path, {
    ...init,
    method: init.method ?? (init.json !== undefined ? "POST" : "GET"),
    headers: {
      ...(init.json !== undefined ? { "content-type": "application/json" } : {}),
      ...(init.token ? { authorization: `Bearer ${init.token}` } : {}),
      ...(init.headers as Record<string, string>),
    },
    body: init.json !== undefined ? JSON.stringify(init.json) : init.body,
  });

async function workspace() {
  const res = await http("/api/workspaces", { json: {} });
  const { token } = (await res.json()) as { token: string };
  const overview = await (await http("/api/workspace", { token })).json();
  return { token, cookie: res.headers.get("set-cookie")!, ...overview } as {
    token: string;
    cookie: string;
    sources: { id: string; ingestUrl: string; secret: string }[];
    destinations: { id: string; kind: string; signingSecret: string }[];
  };
}
const until = async (check: () => Promise<boolean>, ms = 15_000) => {
  for (const end = Date.now() + ms; Date.now() < end; await new Promise((r) => setTimeout(r, 100))) if (await check()) return true;
  return false;
};

test("a new workspace is private to whoever holds its token or cookie", async () => {
  const w = await workspace();
  assert.match(w.token, /^hy_/);
  assert.match(w.cookie, /hy_token=hy_[^;]+; Path=\/; HttpOnly; SameSite=Lax/);
  assert.equal((await http("/api/workspace", { headers: { cookie: w.cookie.split(";")[0] } })).status, 200);
  assert.equal((await http("/api/workspace")).status, 401);
  assert.equal((await http("/api/workspace", { token: "hy_" + "x".repeat(32) })).status, 401);
  assert.deepEqual(await (await http("/api/session")).json(), { signedIn: false });
  assert.equal(w.sources.length, 1);
  assert.deepEqual(w.destinations.map((d) => d.kind).sort(), ["cli", "http"]);
});

test("Stripe events: real signatures accepted, forged ones refused, repeats recognised", async () => {
  const w = await workspace();
  const { ingestUrl, secret } = w.sources[0];
  const body = JSON.stringify({ id: `evt_${Date.now()}`, type: "invoice.paid" });
  const sign = (s = secret) => stripe.webhooks.generateTestHeaderString({ payload: body, secret: s });
  const post = (sig: string, b = body) => fetch(ingestUrl, { method: "POST", headers: { "content-type": "application/json", "stripe-signature": sig }, body: b });

  const ok = await post(sign());
  assert.equal(ok.status, 200);
  const { id } = (await ok.json()) as { id: string };
  const again = await post(sign());
  assert.deepEqual([again.status, await again.json()], [200, { id, duplicate: true }]);
  const forged = await post(sign("whsec_someone_else"));
  assert.equal(forged.status, 401);
  assert.equal((await post(sign(), body.replace("paid", "voided"))).status, 401, "a changed body fails");
  assert.equal((await fetch(`${base}/in/in_${"x".repeat(32)}`, { method: "POST", body: "{}" })).status, 404);
  assert.equal((await fetch(ingestUrl, { method: "POST", body: Buffer.alloc(300 * 1024) })).status, 413);
});

test("the body is stored and forwarded byte for byte, whatever its format", async () => {
  const w = await workspace();
  const added = await http("/api/sources", { token: w.token, json: { name: "GitHub", provider: "github", secret: "gh-secret" } });
  const sourceId = ((await added.json()) as { id: string }).id;
  const r = await receiver();
  try {
    await http("/api/destinations", { token: w.token, json: { sourceId, name: "Local", kind: "http", url: r.url } });
    const { sources } = (await (await http("/api/workspace", { token: w.token })).json()) as { sources: { id: string; ingestUrl: string }[] };
    const url = sources.find((s) => s.id === sourceId)!.ingestUrl;
    // Odd spacing and a non-JSON type: reformatting either would break the signature.
    const raw = "payload=%7B%20%22a%22%3A%20%201%7D&x= y";
    const sig = `sha256=${createHmac("sha256", "gh-secret").update(raw).digest("hex")}`;
    const res = await fetch(url, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded", "x-hub-signature-256": sig, "x-github-delivery": "d1" }, body: raw });
    assert.equal(res.status, 200);
    assert.ok(await until(async () => r.hits.length === 1));
    assert.equal(r.hits[0].body, raw);
    assert.equal(r.hits[0].headers["content-type"], "application/x-www-form-urlencoded");
  } finally {
    await r.close();
  }
});

test("one workspace can't read, replay or change another's", async () => {
  const a = await workspace();
  const b = await workspace();
  const sent = (await (await http(`/api/sources/${a.sources[0].id}/test`, { token: a.token, json: {} })).json()) as { eventId: string };
  assert.equal((await http(`/api/events/${sent.eventId}`, { token: a.token })).status, 200);
  assert.equal((await http(`/api/events/${sent.eventId}`, { token: b.token })).status, 404);
  assert.equal((await http(`/api/events/${sent.eventId}/replay`, { token: b.token, json: {} })).status, 404);
  assert.equal((await http(`/api/destinations/${a.destinations[0].id}`, { token: b.token, method: "PATCH", json: { active: false } })).status, 404);
  assert.equal((await http(`/api/sources/${a.sources[0].id}/test`, { token: b.token, json: {} })).status, 404);
  assert.equal((await http(`/api/sources/${a.sources[0].id}`, { token: b.token, method: "DELETE" })).status, 404);
  assert.equal((await http(`/api/events/not-a-uuid`, { token: a.token })).status, 400);
});

test("another site can't act with a visitor's cookie, and pages carry strict security headers", async () => {
  const w = await workspace();
  const cookie = w.cookie.split(";")[0];
  for (const type of ["text/plain", "application/x-www-form-urlencoded", "multipart/form-data; boundary=x"]) {
    const res = await http("/api/token", { method: "POST", headers: { cookie, "content-type": type }, body: "{}" });
    assert.equal(res.status, 415, type);
  }
  const page = await http("/");
  assert.match(page.headers.get("content-security-policy")!, /default-src 'self'/);
  assert.equal(page.headers.get("x-frame-options"), "DENY");
  for (const path of ["/../package.json", "/%2e%2e/package.json", "/web/app.js", "/.env"]) assert.equal((await http(path)).status, 404, path);
});

test("destinations must be valid, and the demo can't be pointed at a private network", async () => {
  const w = await workspace();
  const add = (url: string) => http("/api/destinations", { token: w.token, json: { sourceId: w.sources[0].id, name: "X", kind: "http", url } });
  for (const bad of ["ftp://example.com", "not a url", "https://user:pass@example.com"]) assert.equal((await add(bad)).status, 400, bad);
  const { buildServer } = await import("../src/server.ts");
  const strict = buildServer({ publicUrl: "https://hookyard.example" });
  const res = await strict.inject({ method: "POST", url: "/api/destinations", headers: { authorization: `Bearer ${w.token}`, "content-type": "application/json" }, payload: { sourceId: w.sources[0].id, name: "X", kind: "http", url: "http://example.com/hook" } });
  assert.deepEqual([res.statusCode, res.json().error], [400, "Use an https:// URL."]);
  for (const url of ["https://169.254.169.254/latest/meta-data/", "https://10.0.0.5/hook", "https://[::1]/hook", "https://[::ffff:127.0.0.1]/x", "https://localhost/hook", "https://app.localhost/hook"]) {
    const r = await strict.inject({ method: "POST", url: "/api/destinations", headers: { authorization: `Bearer ${w.token}`, "content-type": "application/json" }, payload: { sourceId: w.sources[0].id, name: "X", kind: "http", url } });
    assert.equal(r.statusCode, 400, url);
    assert.match(r.json().error, /private network/, url);
  }
  const ok = await strict.inject({ method: "POST", url: "/api/destinations", headers: { authorization: `Bearer ${w.token}`, "content-type": "application/json" }, payload: { sourceId: w.sources[0].id, name: "X", kind: "http", url: "https://example.com/hook" } });
  assert.equal(ok.statusCode, 200, "a public address is still accepted");
  await strict.close();
});

test("the CLI forwards events to this machine, signed, and a failure there is retried like any other", async () => {
  const w = await workspace();
  const cli = w.destinations.find((d) => d.kind === "cli")!;
  // Only the CLI destination, so the demo receiver doesn't get in the way.
  await http(`/api/destinations/${w.destinations.find((d) => d.kind === "http")!.id}`, { token: w.token, method: "PATCH", json: { active: false } });
  const local = await receiver([500]);
  try {
    const child = spawn(process.execPath, ["--import", "tsx", join(import.meta.dirname, "..", "src", "cli.ts"), "listen", "--server", base, "--token", w.token, "--forward", local.url], { stdio: "pipe" });
    children.push(child);
    let out = "";
    child.stdout.on("data", (d) => (out += d));
    child.stderr.on("data", (d) => (out += d));

    const sent = (await (await http(`/api/sources/${w.sources[0].id}/test`, { token: w.token, json: {} })).json()) as { eventId: string };
    assert.ok(await until(async () => local.hits.length >= 1), out);
    const detail = async () => (await (await http(`/api/events/${sent.eventId}`, { token: w.token })).json()) as { deliveries: { destinationId: string; status: string; attempts: number }[] };
    assert.ok(await until(async () => (await detail()).deliveries.some((d) => d.destinationId === cli.id && d.status === "pending" && d.attempts === 1)), "the 500 is recorded and the delivery waits for a retry");

    // Make it due now rather than waiting out the backoff, and the CLI picks it up again.
    await t.admin.query("UPDATE deliveries SET next_attempt_at = now() WHERE event_id = $1", [sent.eventId]);
    assert.ok(await until(async () => (await detail()).deliveries.some((d) => d.destinationId === cli.id && d.status === "succeeded")), out);
    assert.equal(local.hits.length, 2);
    const { verifyOutbound } = await import("../src/verify.ts");
    const hit = local.hits[1];
    assert.ok(verifyOutbound(cli.signingSecret, sent.eventId, Buffer.from(hit.body), String(hit.headers["hookyard-signature"]), Date.now()));
    assert.equal(hit.headers["hookyard-attempt"], "2");
    assert.match(out, /attempt 1\s+→\s+500/);
  } finally {
    await local.close();
  }
});

test("a CLI result with the wrong lease is ignored", async () => {
  const w = await workspace();
  const res = await http("/api/cli/result", {
    token: w.token,
    json: { deliveryId: crypto.randomUUID(), leaseToken: crypto.randomUUID(), status: 200, durationMs: 1, response: "" },
  });
  assert.equal(res.status, 404);
});

test("metrics need their token, and count what happened", async () => {
  assert.equal((await http("/metrics")).status, 401);
  const res = await http("/metrics", { headers: { authorization: "Bearer m-token" } });
  const text = await res.text();
  assert.match(text, /hookyard_events_received_total\{result="stored"\} \d+/);
  assert.match(text, /hookyard_delivery_attempts_total\{outcome="succeeded"\} \d+/);
  assert.match(text, /hookyard_queue_deliveries\{status="pending"\} \d+/);
});
