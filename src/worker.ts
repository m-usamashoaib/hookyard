// Takes due deliveries off the queue and sends them. Run as many workers, in as many
// processes, as you like: the queue makes sure each delivery is worked on by one at a time.

import { randomBytes } from "node:crypto";
import { metrics } from "./metrics.ts";
import { claim, loadJob, record, type Claimed, type Job } from "./queue.ts";
import { send, type SendResult } from "./send.ts";
import { signOutbound } from "./verify.ts";

export const LEASE_MS = 60_000; // well beyond the 10-second send timeout

/** Headers for the destination: the event's own, plus who it's from and a signature. */
export function outboundHeaders(job: Job, attempt: number, now = Date.now()): Record<string, string> {
  const h: Record<string, string> = {};
  for (const [k, v] of Object.entries(job.headers)) if (typeof v === "string" && !/^hookyard-/i.test(k)) h[k] = v;
  // Continue the sender's trace if it started one, so the hop shows up in their tracing.
  const trace = /^00-([0-9a-f]{32})-[0-9a-f]{16}-([0-9a-f]{2})$/.exec(h.traceparent ?? "");
  h.traceparent = `00-${trace?.[1] ?? randomBytes(16).toString("hex")}-${randomBytes(8).toString("hex")}-${trace?.[2] ?? "01"}`;
  h["hookyard-event-id"] = job.eventId;
  h["hookyard-attempt"] = String(attempt);
  h["hookyard-signature"] = signOutbound(job.signingSecret, job.eventId, job.body, now);
  return h;
}

export async function deliverOne(c: Claimed, { allowPrivate = false } = {}) {
  const job = await loadJob(c);
  if (!job?.url) return null;
  const result: SendResult = await send(job.url, { headers: outboundHeaders(job, c.attempts), body: job.body, allowPrivate });
  const outcome = await record(c, job.maxAttempts, result);
  const label = outcome === "lease_lost" ? "lease_lost" : outcome.kind;
  metrics.attempts.inc({ outcome: label });
  metrics.duration.observe(result.durationMs / 1000);
  return outcome;
}

/** Runs until stop() is called, sending up to `concurrency` deliveries at a time. */
export function startWorker({ concurrency = 8, idleMs = 500, allowPrivate = false, log = console.error } = {}) {
  let running = true;
  let wake: (() => void) | null = null;
  const loop = (async () => {
    while (running) {
      let batch: Claimed[] = [];
      try {
        batch = await claim(concurrency, LEASE_MS);
        await Promise.all(batch.map((c) => deliverOne(c, { allowPrivate }).catch((err) => log("delivery failed", c.id, err))));
      } catch (err) {
        log("worker error", err);
      }
      if (batch.length === 0 && running) await new Promise<void>((r) => ((wake = r), setTimeout(r, idleMs)));
    }
  })();
  return {
    /** Lets a waiting worker check the queue now, after a new event arrives. */
    poke: () => wake?.(),
    stop: async () => {
      running = false;
      wake?.();
      await loop;
    },
  };
}
