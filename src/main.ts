// Runs the web server and a delivery worker in one process. On a bigger setup, run more
// processes: they share the work through the queue.

import { closePool, withoutTenant } from "./db.ts";
import { buildServer } from "./server.ts";
import { startWorker } from "./worker.ts";

const port = Number(process.env.PORT ?? 8080);
// Render sets RENDER_EXTERNAL_URL to the service's address.
const publicUrl = (process.env.PUBLIC_URL ?? process.env.RENDER_EXTERNAL_URL ?? `http://localhost:${port}`).replace(/\/$/, "");
const allowPrivate = process.env.ALLOW_PRIVATE_DESTINATIONS === "1";
if (allowPrivate && process.env.NODE_ENV === "production") throw new Error("ALLOW_PRIVATE_DESTINATIONS is for local development only.");

const worker = process.env.WORKER === "off" ? null : startWorker({ concurrency: Number(process.env.WORKER_CONCURRENCY ?? 8), allowPrivate });
const app = buildServer({ publicUrl, allowPrivate, metricsToken: process.env.METRICS_TOKEN, onQueued: () => worker?.poke() });

// Expired demo workspaces, with all their events, are deleted every 10 minutes.
const purge = setInterval(() => {
  withoutTenant((tx) => tx.query("SELECT purge_expired()")).catch((err) => app.log.error(err, "purge failed"));
}, 600_000);

let stopping = false;
async function shutdown(signal: string) {
  if (stopping) return;
  stopping = true;
  app.log.info(`${signal}: finishing in-flight work`);
  clearInterval(purge);
  // Stop taking requests, let sends that started finish (their leases cover a crash anyway).
  await app.close();
  await worker?.stop();
  await closePool();
  process.exit(0);
}
process.on("SIGTERM", () => void shutdown("SIGTERM"));
process.on("SIGINT", () => void shutdown("SIGINT"));

await app.listen({ port, host: "0.0.0.0" });
