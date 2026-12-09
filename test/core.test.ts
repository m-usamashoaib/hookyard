import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { createServer } from "node:http";
import { test } from "node:test";
import Stripe from "stripe";
import { backoffMs, decide, MAX_DELAY_MS, retryable, retryAfterMs } from "../src/retry.ts";
import { checkUrl, isPublicAddress, send } from "../src/send.ts";
import { signOutbound, verify, verifyOutbound } from "../src/verify.ts";

const NOW = Date.parse("2026-12-09T12:00:00Z");
const body = Buffer.from(JSON.stringify({ id: "evt_123", type: "checkout.session.completed" }));

/* ---------------- Provider signatures ---------------- */

test("Stripe: a header made by Stripe's own library is accepted", () => {
  const stripe = new Stripe("sk_test_x");
  const sig = stripe.webhooks.generateTestHeaderString({ payload: body.toString(), secret: "whsec_a", timestamp: NOW / 1000 });
  assert.deepEqual(verify("stripe", "whsec_a", { "stripe-signature": sig }, body, NOW), { ok: true, reason: null, dedupeKey: "evt_123" });
  // During a secret rotation Stripe sends two signatures; either may match.
  const two = `${sig},v1=${"0".repeat(64)}`;
  assert.equal(verify("stripe", "whsec_a", { "stripe-signature": two }, body, NOW).ok, true);
});

test("Stripe: wrong secret, changed body, old or future timestamp, or junk are refused", () => {
  const stripe = new Stripe("sk_test_x");
  const at = (t: number, secret = "whsec_a", payload = body) =>
    stripe.webhooks.generateTestHeaderString({ payload: payload.toString(), secret, timestamp: t / 1000 });
  const cases: [string, Buffer][] = [
    [at(NOW, "whsec_b"), body],
    [at(NOW), Buffer.from(body.toString().replace("123", "124"))],
    [at(NOW - 301_000), body],
    [at(NOW + 301_000), body],
    ["", body],
    ["t=abc,v1=zz", body],
    [`t=${NOW / 1000}`, body],
  ];
  for (const [sig, b] of cases) assert.equal(verify("stripe", "whsec_a", { "stripe-signature": sig }, b, NOW).ok, false, sig);
  assert.equal(verify("stripe", "", { "stripe-signature": at(NOW) }, body, NOW).ok, false, "no secret set: nothing passes");
});

test("GitHub and Shopify signatures, worked out independently", () => {
  const gh = `sha256=${createHmac("sha256", "gh-secret").update(body).digest("hex")}`;
  assert.deepEqual(verify("github", "gh-secret", { "x-hub-signature-256": gh, "x-github-delivery": "d-1" }, body, NOW), {
    ok: true,
    reason: null,
    dedupeKey: "d-1",
  });
  assert.equal(verify("github", "other", { "x-hub-signature-256": gh }, body, NOW).ok, false);
  assert.equal(verify("github", "gh-secret", { "x-hub-signature-256": gh.toUpperCase() }, body, NOW).ok, false);

  const sh = createHmac("sha256", "sh-secret").update(body).digest("base64");
  const ok = verify("shopify", "sh-secret", { "x-shopify-hmac-sha256": sh, "x-shopify-webhook-id": "w-9" }, body, NOW);
  assert.deepEqual(ok, { ok: true, reason: null, dedupeKey: "w-9" });
  assert.equal(verify("shopify", "sh-secret", { "x-shopify-hmac-sha256": sh }, Buffer.concat([body, Buffer.from(" ")]), NOW).ok, false);
  assert.equal(verify("shopify", "sh-secret", {}, body, NOW).ok, false);
});

test("a source with no provider accepts anything, and uses Idempotency-Key to spot resends", () => {
  assert.deepEqual(verify("none", "", { "idempotency-key": "k1" }, body, NOW), { ok: true, reason: null, dedupeKey: "k1" });
  assert.deepEqual(verify("none", "", {}, body, NOW).dedupeKey, null);
  assert.equal(verify("none", "", { "idempotency-key": "x".repeat(201) }, body, NOW).dedupeKey, null);
});

test("what Hookyard forwards can be checked by the receiver, and only for that event", () => {
  const sig = signOutbound("hy_secret", "e-1", body, NOW);
  assert.ok(verifyOutbound("hy_secret", "e-1", body, sig, NOW));
  assert.ok(!verifyOutbound("hy_secret", "e-2", body, sig, NOW), "the event id is signed");
  assert.ok(!verifyOutbound("other", "e-1", body, sig, NOW));
  assert.ok(!verifyOutbound("hy_secret", "e-1", body, sig, NOW + 301_000));
  assert.ok(!verifyOutbound("hy_secret", "e-1", Buffer.from("{}"), sig, NOW));
});

/* ---------------- Retries ---------------- */

test("backoff doubles from 5 seconds, stays within its window, and stops growing at 6 hours", () => {
  const low = () => 0;
  const high = () => 0.999999;
  for (const [attempt, ceiling] of [[1, 5_000], [2, 10_000], [3, 20_000], [10, 2_560_000], [30, MAX_DELAY_MS]]) {
    assert.equal(backoffMs(attempt, low), ceiling / 2);
    assert.ok(backoffMs(attempt, high) <= ceiling && backoffMs(attempt, high) > ceiling * 0.99);
  }
  const spread = new Set(Array.from({ length: 50 }, () => backoffMs(4)));
  assert.ok(spread.size > 40, "jitter spreads retries out");
});

test("which answers are worth another try", () => {
  for (const s of [null, 408, 425, 429, 500, 502, 503, 504]) assert.ok(retryable(s), String(s));
  for (const s of [400, 401, 403, 404, 410, 422]) assert.ok(!retryable(s), String(s));
});

test("each outcome: done, try again later, give up, or out of attempts", () => {
  const r = () => 0;
  assert.deepEqual(decide({ status: 204 }, 1, 8, NOW, r), { kind: "succeeded" });
  assert.deepEqual(decide({ status: 404 }, 1, 8, NOW, r), { kind: "failed" });
  assert.deepEqual(decide({ status: 500 }, 3, 8, NOW, r), { kind: "retry", delayMs: 10_000 });
  assert.deepEqual(decide({ status: null }, 8, 8, NOW, r), { kind: "dead" });
  assert.deepEqual(decide({ status: 429, retryAfter: "120" }, 1, 8, NOW, r), { kind: "retry", delayMs: 120_000 }, "Retry-After is honoured");
  assert.deepEqual(decide({ status: 503, retryAfter: "1" }, 4, 8, NOW, r), { kind: "retry", delayMs: 20_000 }, "but never sooner than backoff");
  assert.equal(retryAfterMs(new Date(NOW + 60_000).toUTCString(), NOW), 60_000);
  assert.equal(retryAfterMs("soon", NOW), null);
  assert.equal(retryAfterMs("99999999", NOW), MAX_DELAY_MS);
});

/* ---------------- Sending safely ---------------- */

test("private, loopback, metadata and reserved addresses are refused, in every spelling", () => {
  for (const ip of ["127.0.0.1", "10.1.2.3", "172.16.0.1", "192.168.1.1", "169.254.169.254", "100.64.0.1", "0.0.0.0", "224.0.0.1", "::1", "::", "fd00::1", "fe80::1", "::ffff:127.0.0.1", "::ffff:7f00:1", "::ffff:a9fe:a9fe", "64:ff9b::a9fe:a9fe", "::127.0.0.1", "not-an-ip"])
    assert.equal(isPublicAddress(ip), false, ip);
  for (const ip of ["8.8.8.8", "1.1.1.1", "2606:4700:4700::1111", "::ffff:8.8.8.8"]) assert.equal(isPublicAddress(ip), true, ip);
});

test("destination URLs must be https, with no credentials", () => {
  assert.equal(checkUrl("https://example.com/hook").hostname, "example.com");
  for (const bad of ["http://example.com", "ftp://example.com", "https://user:pw@example.com", "file:///etc/passwd", "not a url", "javascript:alert(1)"])
    assert.throws(() => checkUrl(bad), Error, bad);
  assert.equal(checkUrl("http://localhost:3000", { allowHttp: true }).port, "3000");
});

test("sending refuses addresses on this network, including names that point there", async () => {
  for (const url of ["https://127.0.0.1/x", "https://[::1]/x", "https://169.254.169.254/latest/meta-data", "https://localhost/x", "https://0x7f000001/x", "https://2130706433/x"]) {
    const r = await send(url, { headers: {}, body });
    assert.equal(r.status, null, url);
    assert.match(r.error ?? "", /private|valid|https/i, url);
  }
});

test("sending: status, a 2 KB snippet, Retry-After, no redirects followed, and a timeout", async () => {
  let hits = 0;
  const server = createServer((req, res) => {
    hits++;
    if (req.url === "/big") return res.end("x".repeat(100_000));
    if (req.url === "/limit") return res.writeHead(429, { "retry-after": "30" }).end("slow down");
    if (req.url === "/redirect") return res.writeHead(302, { location: "http://127.0.0.1/elsewhere" }).end();
    if (req.url === "/hang") return; // never answers
    let got = "";
    req.on("data", (c) => (got += c));
    req.on("end", () => res.end(`${req.headers["x-test"]}:${got}`));
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const opts = { headers: { "x-test": "h" }, body, allowPrivate: true };
  try {
    const ok = await send(`${base}/echo`, opts);
    assert.deepEqual([ok.status, ok.response], [200, `h:${body}`]);
    // By name, which goes through the DNS check: allowed only when private addresses are.
    const byName = base.replace("127.0.0.1", "localhost");
    assert.deepEqual((await send(`${byName}/echo`, opts)).status, 200);
    const refused = await send(`${byName}/echo`, { ...opts, allowPrivate: false });
    assert.equal(refused.status, null);
    assert.match(refused.error ?? "", /https|private/);
    const big = await send(`${base}/big`, opts);
    assert.deepEqual([big.status, big.response.length], [200, 2048]);
    const limited = await send(`${base}/limit`, opts);
    assert.deepEqual([limited.status, limited.retryAfter], [429, "30"]);
    const redirect = await send(`${base}/redirect`, opts);
    assert.equal(redirect.status, 302);
    const before = hits;
    const slow = await send(`${base}/hang`, { ...opts, timeoutMs: 300 });
    assert.equal(slow.status, null);
    assert.match(slow.error!, /No answer/);
    assert.equal(hits, before + 1);
  } finally {
    server.closeAllConnections();
    server.close();
  }
});
