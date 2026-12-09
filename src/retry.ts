// When to try a failed delivery again. Pure functions.

export const BASE_DELAY_MS = 5_000;
export const MAX_DELAY_MS = 6 * 60 * 60 * 1000; // never wait more than 6 hours

/**
 * Exponential backoff with jitter: 5 s, 10 s, 20 s ... up to 6 hours, each randomised
 * between half and all of that, so a receiver that comes back up isn't hit by every
 * retry at the same moment.
 */
export function backoffMs(attempt: number, random: () => number = Math.random): number {
  const ceiling = Math.min(MAX_DELAY_MS, BASE_DELAY_MS * 2 ** Math.max(0, attempt - 1));
  return Math.round(ceiling / 2 + random() * (ceiling / 2));
}

/**
 * Whether another try could help. Server errors, timeouts and rate limits: yes. Any other
 * 4xx means the receiver understood and refused, so the same request will fail again.
 */
export function retryable(status: number | null): boolean {
  if (status === null) return true; // no answer at all: network error or timeout
  if (status === 408 || status === 425 || status === 429) return true;
  return status >= 500;
}

/** A Retry-After header, in milliseconds from now, if it's sensible. */
export function retryAfterMs(value: string | undefined, nowMs: number): number | null {
  if (!value) return null;
  const seconds = /^\d{1,12}$/.test(value.trim()) ? Number(value) * 1000 : Date.parse(value) - nowMs;
  return Number.isFinite(seconds) && seconds >= 0 ? Math.min(seconds, MAX_DELAY_MS) : null;
}

export type Outcome = { kind: "succeeded" } | { kind: "retry"; delayMs: number } | { kind: "failed" } | { kind: "dead" };

/** What to do after an attempt. */
export function decide(
  r: { status: number | null; retryAfter?: string },
  attempt: number,
  maxAttempts: number,
  nowMs: number,
  random: () => number = Math.random,
): Outcome {
  if (r.status !== null && r.status >= 200 && r.status < 300) return { kind: "succeeded" };
  if (!retryable(r.status)) return { kind: "failed" };
  if (attempt >= maxAttempts) return { kind: "dead" };
  const asked = r.status === 429 || r.status === 503 ? retryAfterMs(r.retryAfter, nowMs) : null;
  return { kind: "retry", delayMs: Math.max(asked ?? 0, backoffMs(attempt, random)) };
}
