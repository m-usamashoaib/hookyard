// Workspaces and what's in them, as the dashboard and the CLI see them.

import { createHmac } from "node:crypto";
import { withoutTenant, withTenant } from "./db.ts";
import { hashToken, ingest, newSecret, record, type Claimed, type IngestResult } from "./queue.ts";
import type { SendResult } from "./send.ts";
import type { Provider } from "./verify.ts";

export const DEMO_HOURS = 24;
export class LimitError extends Error {}
export class NotFound extends Error {}

export async function workspaceForToken(token: string): Promise<string | null> {
  if (!/^hy_[A-Za-z0-9_-]{20,64}$/.test(token)) return null;
  const [r] = await withoutTenant((tx) => tx.query<{ id: string | null }>("SELECT find_workspace_by_token($1) AS id", [hashToken(token)]));
  return r?.id ?? null;
}

/** A demo workspace: a Stripe source, a demo receiver that fails some of the time, and a CLI destination. */
export async function createWorkspace(publicUrl: string, { now = Date.now(), dailyLimit = Number(process.env.WORKSPACES_PER_DAY ?? 300) } = {}) {
  const [{ n }] = await withoutTenant((tx) => tx.query<{ n: number }>("SELECT workspaces_created_since($1) AS n", [new Date(now - 86_400_000)]));
  if (n >= dailyLimit) throw new LimitError("Today's limit of demo workspaces has been reached. Please try again tomorrow.");
  const id = crypto.randomUUID();
  const token = newSecret("hy_");
  await withTenant(id, async (tx) => {
    await tx.query("INSERT INTO workspaces (id, token_hash, created_at, expires_at) VALUES ($1, $2, $3, $4)", [id, hashToken(token), new Date(now), new Date(now + DEMO_HOURS * 3_600_000)]);
    const source = crypto.randomUUID();
    await tx.query("INSERT INTO sources (id, workspace_id, ingest_key, name, provider, secret) VALUES ($1, $2, $3, 'Stripe (demo)', 'stripe', $4)", [
      source,
      id,
      newSecret("in_"),
      newSecret("whsec_"),
    ]);
    await tx.query(
      `INSERT INTO destinations (id, workspace_id, source_id, name, kind, url, signing_secret, max_attempts) VALUES
       (gen_random_uuid(), $1, $2, 'Demo receiver (fails 40%)', 'http', $3, $4, 6),
       (gen_random_uuid(), $1, $2, 'Your machine (CLI)', 'cli', NULL, $5, 6)`,
      [id, source, `${publicUrl}/demo/receiver?fail=0.4`, newSecret("hys_"), newSecret("hys_")],
    );
  });
  return { id, token };
}

/** Replaces the workspace's API token. The old one stops working at once. */
export async function rotateToken(workspaceId: string): Promise<string> {
  const token = newSecret("hy_");
  const rows = await withTenant(workspaceId, (tx) => tx.query("UPDATE workspaces SET token_hash = $1 RETURNING id", [hashToken(token)]));
  if (!rows.length) throw new NotFound("Workspace not found");
  return token;
}

export async function overview(workspaceId: string, publicUrl: string) {
  return withTenant(workspaceId, async (tx) => {
    const [ws] = await tx.query<{ expires_at: Date | null }>("SELECT expires_at FROM workspaces");
    if (!ws) throw new NotFound("Workspace not found");
    const sources = await tx.query<{ id: string; name: string; provider: Provider; secret: string; ingest_key: string }>(
      "SELECT id, name, provider, secret, ingest_key FROM sources ORDER BY created_at",
    );
    const destinations = await tx.query("SELECT id, source_id AS \"sourceId\", name, kind, url, active, max_attempts AS \"maxAttempts\", signing_secret AS \"signingSecret\" FROM destinations ORDER BY created_at");
    const events = await tx.query(
      `SELECT e.id, e.source_id AS "sourceId", e.received_at AS "receivedAt", e.verified, e.verify_error AS "verifyError", length(e.body) AS size,
              coalesce(json_agg(json_build_object('destinationId', d.destination_id, 'status', d.status, 'attempts', d.attempts)
                                ORDER BY d.destination_id, d.created_at) FILTER (WHERE d.id IS NOT NULL), '[]') AS deliveries
       FROM (SELECT * FROM events ORDER BY received_at DESC LIMIT 50) e LEFT JOIN deliveries d ON d.event_id = e.id
       GROUP BY e.id, e.source_id, e.received_at, e.verified, e.verify_error, e.body ORDER BY e.received_at DESC`,
    );
    return {
      expiresAt: ws.expires_at,
      sources: sources.map((s) => ({ id: s.id, name: s.name, provider: s.provider, secret: s.secret, ingestUrl: `${publicUrl}/in/${s.ingest_key}` })),
      destinations,
      events,
    };
  });
}

export async function eventDetail(workspaceId: string, eventId: string) {
  return withTenant(workspaceId, async (tx) => {
    const [e] = await tx.query<{ body: Buffer } & Record<string, unknown>>(
      `SELECT id, source_id AS "sourceId", received_at AS "receivedAt", method, headers, body, verified, verify_error AS "verifyError" FROM events WHERE id = $1`,
      [eventId],
    );
    if (!e) throw new NotFound("Event not found");
    const deliveries = await tx.query(
      `SELECT d.id, d.destination_id AS "destinationId", t.name AS "destination", d.status, d.attempts, d.next_attempt_at AS "nextAttemptAt",
              d.last_status AS "lastStatus", d.last_error AS "lastError", d.created_at AS "createdAt",
              coalesce((SELECT json_agg(json_build_object('at', a.started_at, 'ms', a.duration_ms, 'status', a.status_code, 'error', a.error, 'response', a.response) ORDER BY a.id)
                        FROM attempts a WHERE a.delivery_id = d.id), '[]') AS attempts_log
       FROM deliveries d JOIN destinations t ON t.id = d.destination_id WHERE d.event_id = $1 ORDER BY d.created_at`,
      [eventId],
    );
    const text = e.body.toString("utf8");
    return { ...e, body: text, bodyIsText: !text.includes("�"), deliveries };
  });
}

/* ---------------- Changing sources and destinations ---------------- */

export async function addSource(workspaceId: string, s: { name: string; provider: Provider; secret: string }) {
  return withTenant(workspaceId, async (tx) => {
    const [{ n }] = await tx.query<{ n: number }>("SELECT count(*) AS n FROM sources");
    if (n >= 10) throw new LimitError("A workspace can have up to 10 sources.");
    const id = crypto.randomUUID();
    await tx.query("INSERT INTO sources (id, workspace_id, ingest_key, name, provider, secret) VALUES ($1, $2, $3, $4, $5, $6)", [
      id,
      workspaceId,
      newSecret("in_"),
      s.name,
      s.provider,
      s.provider === "none" ? "" : s.secret,
    ]);
    return id;
  });
}

export async function addDestination(workspaceId: string, d: { sourceId: string; name: string; kind: "http" | "cli"; url: string | null; maxAttempts: number }) {
  return withTenant(workspaceId, async (tx) => {
    const [{ n }] = await tx.query<{ n: number }>("SELECT count(*) AS n FROM destinations");
    if (n >= 20) throw new LimitError("A workspace can have up to 20 destinations.");
    const [source] = await tx.query("SELECT 1 FROM sources WHERE id = $1", [d.sourceId]);
    if (!source) throw new NotFound("Source not found");
    const id = crypto.randomUUID();
    await tx.query(
      "INSERT INTO destinations (id, workspace_id, source_id, name, kind, url, signing_secret, max_attempts) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)",
      [id, workspaceId, d.sourceId, d.name, d.kind, d.kind === "http" ? d.url : null, newSecret("hys_"), d.maxAttempts],
    );
    return id;
  });
}

export async function setDestinationActive(workspaceId: string, id: string, active: boolean) {
  const rows = await withTenant(workspaceId, (tx) => tx.query("UPDATE destinations SET active = $2 WHERE id = $1 RETURNING id", [id, active]));
  if (!rows.length) throw new NotFound("Destination not found");
}

export async function remove(workspaceId: string, table: "sources" | "destinations", id: string) {
  const rows = await withTenant(workspaceId, (tx) => tx.query(`DELETE FROM ${table} WHERE id = $1 RETURNING id`, [id]));
  if (!rows.length) throw new NotFound("Not found");
}

/** Sends a correctly signed sample event to a source, the way its provider would. */
export async function sendTestEvent(workspaceId: string, sourceId: string, now = Date.now()): Promise<IngestResult> {
  const [s] = await withTenant(workspaceId, (tx) => tx.query<{ ingest_key: string; provider: Provider; secret: string }>("SELECT ingest_key, provider, secret FROM sources WHERE id = $1", [sourceId]));
  if (!s) throw new NotFound("Source not found");
  const id = `evt_test_${crypto.randomUUID().replaceAll("-", "").slice(0, 16)}`;
  const body = Buffer.from(
    JSON.stringify({ id, object: "event", type: "checkout.session.completed", created: Math.floor(now / 1000), data: { object: { id: "cs_test_demo", amount_total: 2000, currency: "usd" } } }, null, 2),
  );
  const mac = (data: Buffer) => createHmac("sha256", s.secret).update(data);
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (s.provider === "stripe") {
    const t = Math.floor(now / 1000);
    headers["stripe-signature"] = `t=${t},v1=${mac(Buffer.concat([Buffer.from(`${t}.`), body])).digest("hex")}`;
  } else if (s.provider === "github") {
    headers["x-hub-signature-256"] = `sha256=${mac(body).digest("hex")}`;
    headers["x-github-delivery"] = id;
  } else if (s.provider === "shopify") {
    headers["x-shopify-hmac-sha256"] = mac(body).digest("base64");
    headers["x-shopify-webhook-id"] = id;
  } else headers["idempotency-key"] = id;
  return ingest(s.ingest_key, "POST", headers, body, now);
}

/* ---------------- The CLI ---------------- */

/** Saves what happened when the CLI forwarded a delivery to the developer's machine. */
export async function recordCliResult(workspaceId: string, deliveryId: string, leaseToken: string, result: SendResult) {
  const [d] = await withTenant(workspaceId, (tx) =>
    tx.query<{ attempts: number; max_attempts: number }>(
      "SELECT d.attempts, t.max_attempts FROM deliveries d JOIN destinations t ON t.id = d.destination_id WHERE d.id = $1 AND t.kind = 'cli'",
      [deliveryId],
    ),
  );
  if (!d) throw new NotFound("Delivery not found");
  const claimed: Claimed = { id: deliveryId, workspace_id: workspaceId, lease_token: leaseToken, attempts: d.attempts };
  return record(claimed, d.max_attempts, result);
}
