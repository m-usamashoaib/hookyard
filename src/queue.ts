// Storing incoming events and moving deliveries through the queue.

import { createHash, randomBytes } from "node:crypto";
import { withoutTenant, withTenant, type Tx } from "./db.ts";
import { decide, type Outcome } from "./retry.ts";
import type { SendResult } from "./send.ts";
import { verify, type Headers, type Provider } from "./verify.ts";

export const MAX_BODY = 256 * 1024;
export const EVENTS_PER_DAY = Number(process.env.EVENTS_PER_DAY ?? 2000);
/** Headers never stored or forwarded: they belong to the hop into Hookyard, not to the event. */
const DROP = new Set(["cookie", "authorization", "host", "connection", "content-length", "transfer-encoding", "keep-alive", "upgrade", "proxy-authorization", "te", "trailer", "expect"]);

export const newSecret = (prefix: string) => `${prefix}${randomBytes(24).toString("base64url")}`;
export const hashToken = (token: string) => createHash("sha256").update(token).digest();

export type IngestResult =
  | { kind: "stored"; eventId: string; deliveries: number }
  | { kind: "duplicate"; eventId: string | null }
  | { kind: "unverified"; eventId: string; reason: string }
  | { kind: "not_found" }
  | { kind: "limit" };

/**
 * Stores an incoming event and queues it for every active destination, all in one
 * transaction, before the sender is answered. If this returns, the event is safe.
 */
export async function ingest(ingestKey: string, method: string, headers: Headers, body: Buffer, now = Date.now()): Promise<IngestResult> {
  const [found] = await withoutTenant((tx) => tx.query<{ workspace_id: string; source_id: string }>("SELECT * FROM find_source($1)", [ingestKey]));
  if (!found) return { kind: "not_found" };

  return withTenant(found.workspace_id, async (tx) => {
    const [source] = await tx.query<{ provider: Provider; secret: string }>("SELECT provider, secret FROM sources WHERE id = $1", [found.source_id]);
    const [{ n }] = await tx.query<{ n: number }>("SELECT count(*) AS n FROM events WHERE received_at > $1", [new Date(now - 86_400_000)]);
    if (n >= EVENTS_PER_DAY) return { kind: "limit" } as const;

    const verdict = verify(source.provider, source.secret, headers, body, now);
    const kept = Object.fromEntries(Object.entries(headers).filter(([k]) => !DROP.has(k.toLowerCase())));
    const id = crypto.randomUUID();
    const [row] = await tx.query<{ id: string }>(
      `INSERT INTO events (id, workspace_id, source_id, received_at, method, headers, body, verified, verify_error, dedupe_key)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
       ON CONFLICT (source_id, dedupe_key) WHERE dedupe_key IS NOT NULL DO NOTHING RETURNING id`,
      // An unverified event keeps no dedupe key, so a forged copy can't block the real one.
      [id, found.workspace_id, found.source_id, new Date(now), method, kept, body, verdict.ok, verdict.reason, verdict.ok ? verdict.dedupeKey : null],
    );
    if (!row) {
      const [first] = await tx.query<{ id: string }>("SELECT id FROM events WHERE source_id = $1 AND dedupe_key = $2", [found.source_id, verdict.dedupeKey]);
      return { kind: "duplicate", eventId: first?.id ?? null } as const;
    }
    if (!verdict.ok) return { kind: "unverified", eventId: id, reason: verdict.reason! } as const;
    const queued = await queueFor(tx, found.workspace_id, id, found.source_id, now);
    return { kind: "stored", eventId: id, deliveries: queued } as const;
  });
}

async function queueFor(tx: Tx, workspaceId: string, eventId: string, sourceId: string, now: number, destinationId?: string) {
  const rows = await tx.query(
    `INSERT INTO deliveries (id, workspace_id, event_id, destination_id, status, next_attempt_at)
     SELECT gen_random_uuid(), $1, $2, id, 'pending', $4 FROM destinations
     WHERE source_id = $3 AND active AND ($5::uuid IS NULL OR id = $5) RETURNING id`,
    [workspaceId, eventId, sourceId, new Date(now), destinationId ?? null],
  );
  return rows.length;
}

/** Sends a stored event again, to one destination or all of them. Unverified events never go out. */
export async function replay(workspaceId: string, eventId: string, destinationId?: string, now = Date.now()): Promise<number | null> {
  return withTenant(workspaceId, async (tx) => {
    const [e] = await tx.query<{ source_id: string; verified: boolean }>("SELECT source_id, verified FROM events WHERE id = $1", [eventId]);
    if (!e || !e.verified) return null;
    return queueFor(tx, workspaceId, eventId, e.source_id, now, destinationId);
  });
}

/* ---------------- The worker's side ---------------- */

export type Claimed = { id: string; workspace_id: string; lease_token: string; attempts: number };

/** Leases up to `limit` due deliveries. Two workers never get the same one while its lease lasts. */
export function claim(limit: number, leaseMs: number, kind: "http" | "cli" = "http", workspaceId?: string): Promise<Claimed[]> {
  return withoutTenant((tx) =>
    tx.query<Claimed>("SELECT * FROM claim_deliveries($1, make_interval(secs => $2), $3, $4)", [limit, leaseMs / 1000, kind, workspaceId ?? null]),
  );
}

export type Job = {
  deliveryId: string;
  eventId: string;
  url: string | null;
  signingSecret: string;
  maxAttempts: number;
  method: string;
  headers: Record<string, string>;
  body: Buffer;
};

export async function loadJob(c: Claimed): Promise<Job | null> {
  return withTenant(c.workspace_id, async (tx) => {
    const [r] = await tx.query<{ event_id: string; url: string | null; signing_secret: string; max_attempts: number; method: string; headers: Record<string, string>; body: Buffer }>(
      `SELECT d.event_id, t.url, t.signing_secret, t.max_attempts, e.method, e.headers, e.body
       FROM deliveries d JOIN destinations t ON t.id = d.destination_id JOIN events e ON e.id = d.event_id WHERE d.id = $1`,
      [c.id],
    );
    return r
      ? { deliveryId: c.id, eventId: r.event_id, url: r.url, signingSecret: r.signing_secret, maxAttempts: r.max_attempts, method: r.method, headers: r.headers, body: r.body }
      : null;
  });
}

/**
 * Saves the result of one attempt. The lease token fences it: if this worker's lease ran
 * out and another worker took the delivery over, this result is discarded, not saved over theirs.
 */
export async function record(c: Claimed, maxAttempts: number, r: SendResult, now = Date.now(), random?: () => number): Promise<Outcome | "lease_lost"> {
  const outcome = decide(r, c.attempts, maxAttempts, now, random);
  return withTenant(c.workspace_id, async (tx) => {
    const status = outcome.kind === "retry" ? "pending" : outcome.kind;
    const next = outcome.kind === "retry" ? new Date(now + outcome.delayMs) : new Date(now);
    const [updated] = await tx.query(
      `UPDATE deliveries SET status = $3, next_attempt_at = $4, lease_token = NULL, lease_until = NULL,
         last_status = $5, last_error = $6, completed_at = CASE WHEN $3 = 'pending' THEN NULL ELSE $7::timestamptz END
       WHERE id = $1 AND lease_token = $2 AND status = 'in_flight' RETURNING id`,
      [c.id, c.lease_token, status, next, r.status, r.error ?? null, new Date(now)],
    );
    if (!updated) return "lease_lost" as const;
    await tx.query(
      `INSERT INTO attempts (workspace_id, delivery_id, started_at, duration_ms, status_code, error, response)
       VALUES ($1, $2, $3, $4, $5, $6, $7)`,
      [c.workspace_id, c.id, new Date(now - r.durationMs), r.durationMs, r.status, r.error ?? null, r.response.slice(0, 2048)],
    );
    return outcome;
  });
}
