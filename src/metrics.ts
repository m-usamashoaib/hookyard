import { Counter, Gauge, Histogram, Registry, collectDefaultMetrics } from "prom-client";
import { withoutTenant } from "./db.ts";

export const registry = new Registry();
collectDefaultMetrics({ register: registry });

export const metrics = {
  received: new Counter({ name: "hookyard_events_received_total", help: "Incoming webhooks by result", labelNames: ["result"], registers: [registry] }),
  attempts: new Counter({ name: "hookyard_delivery_attempts_total", help: "Delivery attempts by outcome", labelNames: ["outcome"], registers: [registry] }),
  duration: new Histogram({
    name: "hookyard_delivery_seconds",
    help: "Time for a destination to answer",
    buckets: [0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10],
    registers: [registry],
  }),
  queue: new Gauge({
    name: "hookyard_queue_deliveries",
    help: "Deliveries waiting, being sent, or given up on",
    labelNames: ["status"],
    registers: [registry],
    async collect() {
      const rows = await withoutTenant((tx) => tx.query<{ status: string; n: number }>("SELECT * FROM queue_stats()"));
      for (const s of ["pending", "in_flight", "dead"]) this.set({ status: s }, rows.find((r) => r.status === s)?.n ?? 0);
    },
  }),
};
