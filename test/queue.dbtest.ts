// The queue against a real PostgreSQL, with workers genuinely running at the same time.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import Stripe from "stripe";
import { receiver, testDatabase, testWorkspace, type TestDb } from "./helpers.ts";

let t: TestDb;
let q: typeof import("../src/queue.ts");
let w: typeof import("../src/worker.ts");
const stripe = new Stripe("sk_test_x");

before(async () => {
  t = await testDatabase();
  q = await import("../src/queue.ts");
  w = await import("../src/worker.ts");
});
after(() => t?.close());

const stripeEvent = (id = `evt_${crypto.randomUUID()}`, secret = "whsec_test") => {
  const body = Buffer.from(JSON.stringify({ id, type: "invoice.paid" }));
  return { id, body, headers: { "stripe-signature": stripe.webhooks.generateTestHeaderString({ payload: body.toString(), secret }), "content-type": "application/json" } };
};
const rows = async (sql: string, ...p: unknown[]) => (await t.admin.query(sql, p)).rows;
const deliveries = (ws: string) => rows("SELECT * FROM deliveries WHERE workspace_id = $1 ORDER BY created_at", ws);
/** Makes everything in a workspace due now, instead of waiting out the backoff. */
const makeDue = (ws: string) => t.admin.query("UPDATE deliveries SET next_attempt_at = now() WHERE workspace_id = $1 AND status = 'pending'", [ws]);
const claimAll = async (ws: string) => (await q.claim(100, w.LEASE_MS)).filter((c) => c.workspace_id === ws);

/* ---------------- Receiving ---------------- */

test("a signed event is stored and queued once for each active destination", async () => {
  const ws = await testWorkspace(t.admin, { destinations: 3 });
  await t.admin.query("UPDATE destinations SET active = false WHERE id = $1", [ws.destinations[2]]);
  const e = stripeEvent();
  const r = await q.ingest(ws.key, "POST", e.headers, e.body);
  assert.equal(r.kind, "stored");
  assert.equal(r.kind === "stored" && r.deliveries, 2);
  const [event] = await rows("SELECT * FROM events WHERE workspace_id = $1", ws.id);
  assert.deepEqual([event.verified, event.dedupe_key, event.body.toString()], [true, e.id, e.body.toString()]);
  assert.equal((await deliveries(ws.id)).length, 2);
});

test("an unsigned or forged event is kept for debugging, but never queued, and can't block the real one", async () => {
  const ws = await testWorkspace(t.admin);
  const real = stripeEvent();
  const forged = { ...real, headers: { ...real.headers, "stripe-signature": stripeEvent(real.id, "whsec_wrong").headers["stripe-signature"] } };
  const r = await q.ingest(ws.key, "POST", forged.headers, forged.body);
  assert.equal(r.kind, "unverified");
  assert.match(r.kind === "unverified" ? r.reason : "", /doesn't match/);
  assert.equal((await deliveries(ws.id)).length, 0);
  assert.equal((await q.ingest(ws.key, "POST", real.headers, real.body)).kind, "stored");
  assert.equal((await deliveries(ws.id)).length, 1);
  assert.equal(await q.replay(ws.id, (r as { eventId: string }).eventId), null, "an unverified event can't be replayed either");
});

test("the same event sent 20 times at once is stored once", async () => {
  const ws = await testWorkspace(t.admin);
  const e = stripeEvent();
  const results = await Promise.all(Array.from({ length: 20 }, () => q.ingest(ws.key, "POST", e.headers, e.body)));
  assert.equal(results.filter((r) => r.kind === "stored").length, 1);
  const stored = results.find((r) => r.kind === "stored") as { eventId: string };
  assert.ok(results.filter((r) => r.kind === "duplicate").every((r) => r.kind === "duplicate" && r.eventId === stored.eventId));
  assert.equal((await rows("SELECT 1 FROM events WHERE workspace_id = $1", ws.id)).length, 1);
  assert.equal((await deliveries(ws.id)).length, 1);
});

test("cookies and credentials sent to the ingest address are not stored", async () => {
  const ws = await testWorkspace(t.admin, { provider: "none" });
  await q.ingest(ws.key, "POST", { cookie: "a=b", authorization: "Bearer x", "x-keep": "yes", host: "h" }, Buffer.from("{}"));
  const [e] = await rows("SELECT headers FROM events WHERE workspace_id = $1", ws.id);
  assert.deepEqual(e.headers, { "x-keep": "yes" });
});

test("unknown and expired ingest addresses are refused, and the daily cap holds", async () => {
  assert.equal((await q.ingest("k_nope_nope_nope_nope_nope", "POST", {}, Buffer.from("{}"))).kind, "not_found");
  const old = await testWorkspace(t.admin, { provider: "none" });
  await t.admin.query("UPDATE workspaces SET expires_at = now() - interval '1 second' WHERE id = $1", [old.id]);
  assert.equal((await q.ingest(old.key, "POST", {}, Buffer.from("{}"))).kind, "not_found");
  const busy = await testWorkspace(t.admin, { provider: "none" });
  await t.admin.query(
    "INSERT INTO events (id, workspace_id, source_id, method, headers, body, verified) SELECT gen_random_uuid(), $1, $2, 'POST', '{}', '', true FROM generate_series(1, $3)",
    [busy.id, busy.source, q.EVENTS_PER_DAY],
  );
  assert.equal((await q.ingest(busy.key, "POST", {}, Buffer.from("{}"))).kind, "limit");
});

/* ---------------- Claiming ---------------- */

test("10 workers claiming at once never get the same delivery", async () => {
  const ws = await testWorkspace(t.admin, { provider: "none" });
  for (let i = 0; i < 60; i++) await q.ingest(ws.key, "POST", {}, Buffer.from(`{"n":${i}}`));
  const batches = await Promise.all(Array.from({ length: 10 }, () => q.claim(8, w.LEASE_MS)));
  const mine = batches.flat().filter((c) => c.workspace_id === ws.id);
  assert.equal(mine.length, 60);
  assert.equal(new Set(mine.map((c) => c.id)).size, 60);
  assert.equal((await claimAll(ws.id)).length, 0, "nothing is handed out twice while the lease lasts");
});

test("a delivery whose worker died is taken over when the lease runs out, and the old worker can't overwrite the result", async () => {
  const ws = await testWorkspace(t.admin, { provider: "none" });
  await q.ingest(ws.key, "POST", {}, Buffer.from("{}"));
  const [first] = await claimAll(ws.id);
  await t.admin.query("UPDATE deliveries SET lease_until = now() - interval '1 second' WHERE id = $1", [first.id]);
  const [second] = await claimAll(ws.id);
  assert.equal(second.id, first.id);
  assert.notEqual(second.lease_token, first.lease_token);
  assert.equal(second.attempts, 2);

  const ok = { status: 200, durationMs: 5, response: "ok" };
  assert.equal(await q.record(first, 8, { status: 500, durationMs: 5, response: "late" }), "lease_lost");
  assert.deepEqual(await q.record(second, 8, ok), { kind: "succeeded" });
  const [d] = await deliveries(ws.id);
  assert.deepEqual([d.status, d.last_status], ["succeeded", 200]);
  assert.deepEqual((await rows("SELECT status_code FROM attempts WHERE delivery_id = $1", d.id)).map((a) => a.status_code), [200], "the stale result isn't recorded");
});

test("each outcome lands in the right state, and a retry waits until it's due", async () => {
  const ws = await testWorkspace(t.admin, { provider: "none", maxAttempts: 3 });
  await q.ingest(ws.key, "POST", {}, Buffer.from("{}"));
  const fail = { status: 503, durationMs: 1, response: "" };
  let [c] = await claimAll(ws.id);
  assert.equal((await q.record(c, 3, fail)).toString(), "[object Object]");
  let [d] = await deliveries(ws.id);
  assert.equal(d.status, "pending");
  assert.ok(d.next_attempt_at.getTime() > Date.now() + 2000, "backoff pushes it into the future");
  assert.equal((await claimAll(ws.id)).length, 0, "not claimable before it's due");
  await makeDue(ws.id);
  [c] = await claimAll(ws.id);
  await q.record(c, 3, fail);
  await makeDue(ws.id);
  [c] = await claimAll(ws.id);
  assert.deepEqual(await q.record(c, 3, fail), { kind: "dead" });
  [d] = await deliveries(ws.id);
  assert.deepEqual([d.status, d.attempts, d.completed_at !== null], ["dead", 3, true]);
  await makeDue(ws.id);
  assert.equal((await claimAll(ws.id)).length, 0, "dead deliveries stay dead");

  await q.ingest(ws.key, "POST", {}, Buffer.from("{}"));
  [c] = await claimAll(ws.id);
  assert.deepEqual(await q.record(c, 3, { status: 404, durationMs: 1, response: "" }), { kind: "failed" });
});

test("replaying queues a fresh delivery, for one destination or all", async () => {
  const ws = await testWorkspace(t.admin, { provider: "none", destinations: 2 });
  const r = await q.ingest(ws.key, "POST", {}, Buffer.from("{}"));
  const eventId = (r as { eventId: string }).eventId;
  assert.equal(await q.replay(ws.id, eventId), 2);
  assert.equal(await q.replay(ws.id, eventId, ws.destinations[1]), 1);
  assert.equal((await deliveries(ws.id)).length, 5);
  const other = await testWorkspace(t.admin);
  assert.equal(await q.replay(other.id, eventId), null, "another workspace can't replay it");
});

/* ---------------- Delivering ---------------- */

test("a destination that fails twice gets the event on the third try, signed, with the original body and headers", async () => {
  const r = await receiver([500, 502]);
  try {
    const ws = await testWorkspace(t.admin, { url: r.url });
    const e = stripeEvent();
    const stored = await q.ingest(ws.key, "POST", { ...e.headers, traceparent: "00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01", "x-custom": "kept" }, e.body);
    const eventId = (stored as { eventId: string }).eventId;
    for (let i = 0; i < 3; i++) {
      await makeDue(ws.id);
      for (const c of await claimAll(ws.id)) await w.deliverOne(c, { allowPrivate: true });
    }
    const [d] = await deliveries(ws.id);
    assert.deepEqual([d.status, d.attempts], ["succeeded", 3]);
    assert.equal(r.hits.length, 3);
    const last = r.hits[2];
    assert.equal(last.body, e.body.toString());
    assert.equal(last.headers["x-custom"], "kept");
    assert.equal(last.headers["hookyard-event-id"], eventId);
    assert.equal(last.headers["hookyard-attempt"], "3");
    assert.match(String(last.headers.traceparent), /^00-0af7651916cd43dd8448eb211c80319c-[0-9a-f]{16}-01$/, "the sender's trace continues");
    const { verifyOutbound } = await import("../src/verify.ts");
    assert.ok(verifyOutbound("hy_dest", eventId, Buffer.from(last.body), String(last.headers["hookyard-signature"]), Date.now()));
    assert.deepEqual((await rows("SELECT status_code FROM attempts WHERE delivery_id = $1 ORDER BY id", d.id)).map((a) => a.status_code), [500, 502, 200]);
  } finally {
    await r.close();
  }
});

test("the worker sends a burst of events to several destinations exactly once each", async () => {
  const a = await receiver();
  const b = await receiver();
  try {
    const ws = await testWorkspace(t.admin, { url: a.url, destinations: 1, provider: "none" });
    await t.admin.query(
      "INSERT INTO destinations (id, workspace_id, source_id, name, kind, url, signing_secret) VALUES (gen_random_uuid(), $1, $2, 'B', 'http', $3, 's')",
      [ws.id, ws.source, b.url],
    );
    for (let i = 0; i < 40; i++) await q.ingest(ws.key, "POST", { "idempotency-key": `k${i}` }, Buffer.from(`{"n":${i}}`));
    const workers = [1, 2, 3].map(() => w.startWorker({ concurrency: 5, idleMs: 50, allowPrivate: true }));
    for (let i = 0; i < 200 && (await rows("SELECT 1 FROM deliveries WHERE workspace_id = $1 AND status <> 'succeeded'", ws.id)).length; i++)
      await new Promise((r) => setTimeout(r, 50));
    await Promise.all(workers.map((x) => x.stop()));
    assert.equal(a.hits.length, 40);
    assert.equal(b.hits.length, 40);
    assert.equal(new Set(a.hits.map((h) => h.body)).size, 40);
  } finally {
    await a.close();
    await b.close();
  }
});

test("a private address is refused when sending, even if it was saved", async () => {
  const ws = await testWorkspace(t.admin, { provider: "none", url: "https://127.0.0.1/hook", maxAttempts: 1 });
  await q.ingest(ws.key, "POST", {}, Buffer.from("{}"));
  for (const c of await claimAll(ws.id)) await w.deliverOne(c);
  const [d] = await deliveries(ws.id);
  assert.equal(d.status, "dead");
  assert.match(d.last_error, /private/);
});

/* ---------------- Tenancy ---------------- */

test("every table is protected by row-level security, and every foreign key includes the workspace", async () => {
  const tables = await rows(
    `SELECT c.relname, c.relrowsecurity AS on, (SELECT count(*)::int FROM pg_policy p WHERE p.polrelid = c.oid) AS n
     FROM pg_class c WHERE c.relnamespace = 'public'::regnamespace AND c.relkind = 'r' AND c.relname <> 'schema_migrations'`,
  );
  assert.equal(tables.length, 6);
  for (const r of tables) assert.deepEqual([r.on, r.n], [true, 1], r.relname);
  const fks = await rows(
    `SELECT c.conname, array(SELECT a.attname::text FROM unnest(c.conkey) k JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = k) AS cols
     FROM pg_constraint c WHERE c.contype = 'f' AND c.connamespace = 'public'::regnamespace AND c.confrelid <> 'workspaces'::regclass`,
  );
  assert.equal(fks.length, 5);
  for (const f of fks) assert.ok(f.cols.includes("workspace_id"), f.conname);
});

test("one workspace can't see or touch another's events, deliveries or secrets", async () => {
  const { withTenant } = await import("../src/db.ts");
  const a = await testWorkspace(t.admin, { provider: "none" });
  const b = await testWorkspace(t.admin, { provider: "none" });
  await q.ingest(b.key, "POST", {}, Buffer.from('{"secret":1}'));
  for (const table of ["sources", "destinations", "events", "deliveries", "attempts"]) {
    const seen = await withTenant(a.id, (tx) => tx.query(`SELECT 1 FROM ${table} WHERE workspace_id = $1`, [b.id]));
    assert.deepEqual(seen, [], table);
  }
  const changed = await withTenant(a.id, (tx) => tx.query("UPDATE destinations SET url = 'https://evil.example' WHERE workspace_id = $1 RETURNING 1", [b.id]));
  assert.deepEqual(changed, []);
  await assert.rejects(withTenant(a.id, (tx) => tx.query("DELETE FROM events")), { code: "42501" });
});
