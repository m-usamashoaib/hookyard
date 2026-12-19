# Hookyard · Webhooks that don't get lost

A webhook gateway. Point Stripe, GitHub or Shopify at Hookyard instead of your app. It checks every signature, stores the event before answering, and then delivers it to your app, retrying with backoff until it gets through. You can see every attempt, replay any event, and forward events to your laptop with a small CLI.

Built with **Node.js, TypeScript, Fastify and PostgreSQL**. The queue is PostgreSQL too, so there's nothing else to run.

**🔗 Live demo:** [hookyard.onrender.com](https://hookyard.onrender.com) · **👤 Author:** [Muhammad Usama Shoaib](https://m-usamashoaib.github.io)

![Node.js](https://img.shields.io/badge/Node.js-24-5fa04e) ![TypeScript](https://img.shields.io/badge/TypeScript-5-3178c6) ![Fastify](https://img.shields.io/badge/Fastify-5-black) ![PostgreSQL](https://img.shields.io/badge/PostgreSQL-18-336791) ![License](https://img.shields.io/badge/license-MIT-blue)

## Try it

**Start a demo workspace** creates a private workspace with a Stripe source and two destinations: a demo receiver that fails 40% of the time, and your own machine through the CLI. There's no sign-up, and it's deleted after 24 hours. Press **Send a test event** a few times and watch failed deliveries get retried until they succeed.

## Features

- **Sources:** an address per provider. Stripe, GitHub and Shopify signatures are checked against the exact bytes received; a source can also accept unsigned events
- **Destinations:** every verified event goes to each active destination, retried with backoff, then marked as given up after its last attempt
- **Event log:** headers, body and every delivery attempt with its status code, timing and the start of the response
- **Replay:** send any verified event to its destinations again
- **CLI:** `hookyard listen` forwards events to a server on your machine, and failures there are retried like any other
- **Signed forwarding:** Hookyard signs what it sends, so your app can check that an event really came through it
- **Metrics:** a Prometheus endpoint with events received, delivery outcomes, response times and queue sizes

## How it stays reliable

**Stored before it's acknowledged.** The sender only gets its `200` once the event and one delivery per destination are committed in a single transaction. If Hookyard is down, the provider gets an error and retries on its own schedule, so nothing is accepted and then lost.

**Many workers, each delivery sent by one of them.** Workers claim due deliveries with `FOR UPDATE SKIP LOCKED`, so they never wait on each other or take the same one. A claim is a lease with its own token: if a worker dies mid-send, the lease runs out and another worker takes over. When the first worker comes back late, its result is ignored because its token no longer matches:

```sql
UPDATE deliveries SET status = $3, ...
WHERE id = $1 AND lease_token = $2   -- the lease this worker was given, not a newer one
```

That means a slow receiver can, rarely, get the same event twice. Every delivery carries `Hookyard-Event-Id`, which is signed, so your app can ignore repeats.

**Retries that back off.** 5 seconds, then doubling up to 6 hours, with jitter so a recovering app isn't hit by every retry at once. A `Retry-After` from your app is honoured. A `4xx` other than `408`, `425` and `429` means the event will never be accepted, so it isn't retried.

**Repeats are recognised.** Providers send the same event more than once. Each source remembers event ids (Stripe's `id`, GitHub's `X-GitHub-Delivery`, Shopify's event id), and a repeat gets a `200` without being delivered again. Only events that passed their signature check count, so a forged request can't block the real one.

**Safe to point anywhere.** Destinations must be `https`. Every address a destination's name resolves to is checked against private, loopback, link-local and cloud metadata ranges, including IPv4 addresses inside IPv6 ones, and the connection is made to the address that was checked, so a DNS answer can't change in between. Redirects aren't followed.

**Workspaces only see their own rows.** As in [Openhour](https://github.com/m-usamashoaib/openhour), every request runs as a database role that owns nothing, under row-level security, and names its workspace. A test reads the system catalogs and fails if a table is added without a policy.

**Bodies are shown, never run.** Event contents come from strangers. The dashboard only ever inserts them as text, never as HTML, and pages are served with a strict Content-Security-Policy.

## Forward events to your machine

Copy the command from the dashboard, or:

```bash
npm run cli -- listen --server https://hookyard.onrender.com --token hy_... --forward http://localhost:3000/webhooks
```

```
Forwarding webhooks to http://localhost:3000/webhooks. Press Ctrl+C to stop.
21:37:50  6f1c...  attempt 1  →  500  (12 ms)
21:37:58  6f1c...  attempt 2  →  200  (9 ms)
```

The CLI waits for deliveries with a long poll, so it works behind any firewall without opening a port.

## Check that an event came from Hookyard

Each delivery has `Hookyard-Signature: t=<unix seconds>,v1=<hex>`, an HMAC-SHA256 of `t.eventId.body` with the destination's signing secret:

```js
import { createHmac, timingSafeEqual } from "node:crypto";

function fromHookyard(secret, headers, rawBody) {
  const sig = headers["hookyard-signature"] ?? "";
  const t = sig.match(/t=(\d+)/)?.[1];
  const v1 = sig.match(/v1=([0-9a-f]{64})/)?.[1];
  if (!t || !v1 || Math.abs(Date.now() / 1000 - Number(t)) > 300) return false;
  const expected = createHmac("sha256", secret).update(`${t}.${headers["hookyard-event-id"]}.`).update(rawBody).digest();
  return timingSafeEqual(expected, Buffer.from(v1, "hex"));
}
```

## Metrics and tracing

`GET /metrics` serves Prometheus metrics when `METRICS_TOKEN` is set, with `Authorization: Bearer <token>`:

| Metric | What it counts |
|---|---|
| `hookyard_events_received_total{result}` | incoming webhooks: stored, duplicate, unverified, not_found, limit |
| `hookyard_delivery_attempts_total{outcome}` | attempts: succeeded, retry, failed, dead, lease_lost |
| `hookyard_delivery_seconds` | how long destinations take to answer |
| `hookyard_queue_deliveries{status}` | deliveries waiting, being sent, or given up on |

Each delivery carries a W3C `traceparent` header. If the sender started a trace, the delivery continues it; otherwise it starts a new one. Hookyard doesn't export spans itself.

## Load test

`npm run load` sends correctly signed Stripe events, each with a new id, so every request is verified, stored and queued:

```
3142 events stored in 10 s with 50 connections: 314 per second
latency p50 171 ms, p99 394 ms
non-2xx answers: 0, errors: 0, timeouts: 0
```

That's one process on a Windows laptop, with request logging on and PostgreSQL on the same machine. Treat it as a floor rather than a benchmark.

## Run it locally

Requires Node.js 22.18 or later, which runs TypeScript directly.

```bash
npm install
npm run db:local          # starts PostgreSQL in a temp folder and applies the migrations
cp .env.example .env
npm run dev               # http://localhost:8080
```

## Tests

```bash
npm test                  # signatures, backoff, address checks (no database)
npm run test:db           # queue, leases, isolation and the HTTP API, against a real PostgreSQL
```

The database tests start their own PostgreSQL. They cover, among other things: real Stripe signatures from the Stripe SDK, forged and altered bodies, bodies forwarded byte for byte, two workers racing for the same deliveries, a worker whose lease expired reporting late, one workspace trying to read or change another's events, cross-site requests with a visitor's cookie, and the CLI running as its own process against a local server that fails once.

## Deploy

It's one Docker image, configured by environment variables (see `.env.example`), with any PostgreSQL 15+. It runs the migrations each time it starts, under a lock, so several instances can start at once. Each instance runs both the web server and a worker; to scale, run more, and they share the queue.

**On Render, free:** in the Render dashboard choose **New → Blueprint** and pick this repository. `render.yaml` sets up the service; Render asks for `DATABASE_URL` and `DATABASE_URL_UNPOOLED`, for example from a free [Neon](https://neon.tech) database.

## Limits

This is a portfolio project with a public demo, so demo workspaces are deleted after 24 hours and limited to 2,000 events a day. The demo runs on Render's free plan, which sleeps after 15 minutes without visitors: the first visit after that takes about a minute, and retries that came due in the meantime are sent once it wakes. Request bodies are capped at 256 KB. There are no user accounts: a workspace belongs to whoever holds its token.

## License

MIT
