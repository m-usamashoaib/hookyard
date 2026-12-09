// Checks that an incoming webhook really came from the provider it claims, using each
// provider's own signing scheme, and works out the provider's id for it so a resend is
// recognised. Pure functions: no database, no clock except the one passed in.

import { createHmac, timingSafeEqual } from "node:crypto";

export type Provider = "stripe" | "github" | "shopify" | "none";
export const PROVIDERS: Provider[] = ["stripe", "github", "shopify", "none"];

export type Headers = Record<string, string | string[] | undefined>;
export type Verdict = { ok: boolean; reason: string | null; dedupeKey: string | null };

/** Stripe rejects events older than this, to stop a captured one being sent again later. */
export const STRIPE_TOLERANCE_S = 300;

const header = (h: Headers, name: string) => {
  const v = h[name.toLowerCase()];
  return (Array.isArray(v) ? v[0] : v) ?? "";
};

const hmac = (secret: string, data: Buffer | string) => createHmac("sha256", secret).update(data).digest();

function same(a: Buffer, b: Buffer): boolean {
  return a.length === b.length && timingSafeEqual(a, b);
}

function jsonId(body: Buffer): string | null {
  try {
    const id = JSON.parse(body.toString("utf8"))?.id;
    return typeof id === "string" && id.length <= 200 ? id : null;
  } catch {
    return null;
  }
}

const key = (v: string) => (v && v.length <= 200 ? v : null);

export function verify(provider: Provider, secret: string, h: Headers, body: Buffer, nowMs: number): Verdict {
  const fail = (reason: string, dedupeKey: string | null = null): Verdict => ({ ok: false, reason, dedupeKey });

  if (provider === "none") return { ok: true, reason: null, dedupeKey: key(header(h, "idempotency-key")) };
  if (!secret) return fail("No signing secret is set for this source");

  if (provider === "stripe") {
    // Stripe-Signature: t=1700000000,v1=<hex>,v1=<hex during a secret rotation>
    const parts = header(h, "stripe-signature").split(",").map((p) => p.trim().split("="));
    const t = parts.find(([k]) => k === "t")?.[1];
    const sigs = parts.filter(([k, v]) => k === "v1" && /^[0-9a-f]{64}$/.test(v ?? "")).map(([, v]) => Buffer.from(v, "hex"));
    if (!t || !/^\d{1,12}$/.test(t) || sigs.length === 0) return fail("Missing or malformed Stripe-Signature header");
    const expected = hmac(secret, Buffer.concat([Buffer.from(`${t}.`), body]));
    if (!sigs.some((s) => same(s, expected))) return fail("Stripe signature doesn't match");
    if (Math.abs(nowMs / 1000 - Number(t)) > STRIPE_TOLERANCE_S) return fail("Stripe timestamp is too old or in the future");
    return { ok: true, reason: null, dedupeKey: jsonId(body) };
  }

  if (provider === "github") {
    // X-Hub-Signature-256: sha256=<hex>
    const sig = header(h, "x-hub-signature-256").match(/^sha256=([0-9a-f]{64})$/)?.[1];
    if (!sig) return fail("Missing or malformed X-Hub-Signature-256 header");
    if (!same(Buffer.from(sig, "hex"), hmac(secret, body))) return fail("GitHub signature doesn't match");
    return { ok: true, reason: null, dedupeKey: key(header(h, "x-github-delivery")) };
  }

  // Shopify: X-Shopify-Hmac-Sha256: <base64>
  const sig = header(h, "x-shopify-hmac-sha256");
  if (!/^[A-Za-z0-9+/]{43}=$/.test(sig)) return fail("Missing or malformed X-Shopify-Hmac-Sha256 header");
  if (!same(Buffer.from(sig, "base64"), hmac(secret, body))) return fail("Shopify signature doesn't match");
  return { ok: true, reason: null, dedupeKey: key(header(h, "x-shopify-event-id") || header(h, "x-shopify-webhook-id")) };
}

/** Compares two secrets in constant time. */
export function sameSecret(a: string, b: string): boolean {
  return same(Buffer.from(a), Buffer.from(b));
}

/* ---------------- What Hookyard adds when it forwards ---------------- */

/**
 * Hookyard-Signature: t=<unix seconds>,v1=<hex HMAC-SHA256 of "<t>.<event id>.<body>">
 * The event id is signed too, so a receiver can safely use it to ignore repeats.
 */
export function signOutbound(secret: string, eventId: string, body: Buffer, nowMs: number): string {
  const t = Math.floor(nowMs / 1000);
  const sig = hmac(secret, Buffer.concat([Buffer.from(`${t}.${eventId}.`), body])).toString("hex");
  return `t=${t},v1=${sig}`;
}

/** What a receiver runs to check a forwarded event. Shown in the README. */
export function verifyOutbound(secret: string, eventId: string, body: Buffer, signature: string, nowMs: number, toleranceS = 300): boolean {
  const t = signature.match(/(?:^|,)t=(\d{1,12})(?:,|$)/)?.[1];
  const v1 = signature.match(/(?:^|,)v1=([0-9a-f]{64})(?:,|$)/)?.[1];
  if (!t || !v1 || Math.abs(nowMs / 1000 - Number(t)) > toleranceS) return false;
  return same(Buffer.from(v1, "hex"), hmac(secret, Buffer.concat([Buffer.from(`${t}.${eventId}.`), body])));
}
