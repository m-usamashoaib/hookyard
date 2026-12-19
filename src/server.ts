import { readFileSync } from "node:fs";
import { join } from "node:path";
import Fastify, { type FastifyReply, type FastifyRequest } from "fastify";
import { z } from "zod";
import { metrics, registry } from "./metrics.ts";
import { claim, ingest, loadJob, MAX_BODY, replay } from "./queue.ts";
import { checkDestination, UnsafeDestination } from "./send.ts";
import { LEASE_MS, outboundHeaders } from "./worker.ts";
import { PROVIDERS, sameSecret } from "./verify.ts";
import * as ws from "./workspace.ts";

export type ServerOptions = {
  publicUrl: string;
  /** Only for local development and tests: destinations on this machine are allowed. */
  allowPrivate?: boolean;
  metricsToken?: string;
  /** Called when a new event is queued, so a waiting worker starts at once. */
  onQueued?: () => void;
};

const COOKIE = "hy_token";
const WEB = join(import.meta.dirname, "..", "web");
const PAGES: Record<string, [string, string]> = {
  "/": ["index.html", "text/html; charset=utf-8"],
  "/app.js": ["app.js", "text/javascript; charset=utf-8"],
  "/style.css": ["style.css", "text/css; charset=utf-8"],
};

const id = z.string().uuid();

export function buildServer(o: ServerOptions) {
  const app = Fastify({ trustProxy: true, logger: process.env.NODE_ENV === "test" ? false : { level: "info", redact: ["req.headers.authorization", "req.headers.cookie"] } });
  const secure = o.publicUrl.startsWith("https:");

  app.addHook("onSend", async (_req, reply) => {
    reply.header("x-content-type-options", "nosniff");
    reply.header("x-frame-options", "DENY");
    reply.header("referrer-policy", "no-referrer");
    reply.header("content-security-policy", "default-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'");
  });

  /* ---------------- The dashboard's files ---------------- */

  const files = Object.fromEntries(Object.entries(PAGES).map(([path, [file, type]]) => [path, { body: readFileSync(join(WEB, file)), type }]));
  for (const [path, f] of Object.entries(files)) app.get(path, (_req, reply) => reply.type(f.type).header("cache-control", "no-cache").send(f.body));
  app.get("/healthz", async () => ({ ok: true }));

  /* ---------------- Incoming webhooks: any content type, read as raw bytes ---------------- */

  app.register(async (inbound) => {
    // The signature covers the exact bytes, so nothing may parse or reformat the body.
    inbound.removeAllContentTypeParsers();
    inbound.addContentTypeParser("*", { parseAs: "buffer", bodyLimit: MAX_BODY }, (_req, body, done) => done(null, body));
    const handler = async (req: FastifyRequest<{ Params: { key: string } }>, reply: FastifyReply) => {
      const body = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
      const r = await ingest(req.params.key, req.method, req.headers, body);
      metrics.received.inc({ result: r.kind });
      if (r.kind === "stored") o.onQueued?.();
      // Providers retry anything but a 2xx, so: stored or already stored is 200, everything else isn't.
      const [status, payload] =
        r.kind === "stored" ? [200, { id: r.eventId }]
        : r.kind === "duplicate" ? [200, { id: r.eventId, duplicate: true }]
        : r.kind === "unverified" ? [401, { error: r.reason }]
        : r.kind === "limit" ? [429, { error: "This workspace has reached its daily limit of events." }]
        : [404, { error: "Unknown address" }];
      return reply.code(status).send(payload);
    };
    inbound.post("/in/:key", handler);
    inbound.put("/in/:key", handler);
  });

  /* ---------------- A demo receiver that fails some of the time ---------------- */

  app.register(async (demo) => {
    demo.removeAllContentTypeParsers();
    demo.addContentTypeParser("*", { parseAs: "buffer", bodyLimit: MAX_BODY }, (_req, body, done) => done(null, body));
    demo.post("/demo/receiver", async (req, reply) => {
      const fail = Math.min(1, Math.max(0, Number((req.query as { fail?: string }).fail ?? 0) || 0));
      if (Math.random() < fail) return reply.code(503).send({ error: "The demo receiver is pretending to be down" });
      return { received: true, eventId: req.headers["hookyard-event-id"] ?? null };
    });
  });

  /* ---------------- The API ---------------- */

  const tokenOf = (req: FastifyRequest) => {
    const bearer = req.headers.authorization?.match(/^Bearer (\S+)$/)?.[1];
    const cookie = req.headers.cookie?.split(/;\s*/).find((c) => c.startsWith(`${COOKIE}=`))?.slice(COOKIE.length + 1);
    return bearer ?? cookie ?? "";
  };
  const setCookie = (reply: FastifyReply, token: string) =>
    reply.header("set-cookie", `${COOKIE}=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${ws.DEMO_HOURS * 3600}${secure ? "; Secure" : ""}`);

  app.register(async (api) => {
    // JSON only: a form on another site can't send it, so a visitor's cookie can't be used against them.
    api.removeAllContentTypeParsers();
    api.addContentTypeParser("application/json", { parseAs: "string", bodyLimit: 20_000 }, (_req, body, done) => {
      try {
        done(null, body ? JSON.parse(body as string) : {});
      } catch {
        done(Object.assign(new Error("Send valid JSON."), { statusCode: 400 }), undefined);
      }
    });

    api.setErrorHandler((err: Error & { statusCode?: number }, _req, reply) => {
      if (err instanceof z.ZodError) return reply.code(400).send({ error: err.issues[0]?.message ?? "Check what you sent." });
      if (err instanceof ws.NotFound) return reply.code(404).send({ error: err.message });
      if (err instanceof ws.LimitError) return reply.code(429).send({ error: err.message });
      if (err instanceof UnsafeDestination) return reply.code(400).send({ error: err.message });
      if (err.statusCode && err.statusCode < 500) return reply.code(err.statusCode).send({ error: err.message });
      app.log.error(err);
      return reply.code(500).send({ error: "Something went wrong." });
    });

    // Whether the visitor has a workspace, without an error in the console when they don't.
    api.get("/api/session", async (req) => ({ signedIn: Boolean(await ws.workspaceForToken(tokenOf(req))) }));

    api.post("/api/workspaces", async (_req, reply) => {
      const created = await ws.createWorkspace(o.publicUrl);
      setCookie(reply, created.token);
      return { token: created.token };
    });

    // Everything below needs the workspace's token, from the cookie or an Authorization header.
    api.register(async (authed) => {
      authed.decorateRequest("workspaceId", "");
      authed.addHook("preHandler", async (req, reply) => {
        const workspaceId = await ws.workspaceForToken(tokenOf(req));
        if (!workspaceId) return reply.code(401).send({ error: "Your workspace has expired, or the token is wrong." });
        (req as FastifyRequest & { workspaceId: string }).workspaceId = workspaceId;
      });
      const wid = (req: FastifyRequest) => (req as FastifyRequest & { workspaceId: string }).workspaceId;

      authed.get("/api/workspace", (req) => ws.overview(wid(req), o.publicUrl));
      authed.get("/api/events/:id", (req) => ws.eventDetail(wid(req), id.parse((req.params as { id: string }).id)));

      authed.post("/api/events/:id/replay", async (req) => {
        const body = z.object({ destinationId: id.optional() }).parse(req.body ?? {});
        const n = await replay(wid(req), id.parse((req.params as { id: string }).id), body.destinationId);
        if (n === null) throw new ws.NotFound("Only events that passed their signature check can be replayed.");
        o.onQueued?.();
        return { queued: n };
      });

      authed.post("/api/sources", async (req) => {
        const s = z
          .object({ name: z.string().trim().min(1).max(60), provider: z.enum(PROVIDERS as [string, ...string[]]), secret: z.string().trim().max(200).default("") })
          .parse(req.body);
        if (s.provider !== "none" && !s.secret) throw Object.assign(new Error("Paste the signing secret from the provider."), { statusCode: 400 });
        return { id: await ws.addSource(wid(req), s as never) };
      });
      authed.post("/api/sources/:id/test", async (req) => {
        const r = await ws.sendTestEvent(wid(req), id.parse((req.params as { id: string }).id));
        if (r.kind === "stored") o.onQueued?.();
        return r;
      });
      authed.post("/api/destinations", async (req) => {
        const d = z
          .object({
            sourceId: id,
            name: z.string().trim().min(1).max(60),
            kind: z.enum(["http", "cli"]),
            url: z.string().trim().max(2000).nullable().default(null),
            maxAttempts: z.number().int().min(1).max(20).default(8),
          })
          .parse(req.body);
        if (d.kind === "http") checkDestination(d.url ?? "", { allowPrivate: o.allowPrivate });
        return { id: await ws.addDestination(wid(req), d) };
      });
      authed.patch("/api/destinations/:id", async (req) => {
        const { active } = z.object({ active: z.boolean() }).parse(req.body);
        await ws.setDestinationActive(wid(req), id.parse((req.params as { id: string }).id), active);
        return { ok: true };
      });
      for (const table of ["sources", "destinations"] as const)
        authed.delete(`/api/${table}/:id`, async (req) => {
          await ws.remove(wid(req), table, id.parse((req.params as { id: string }).id));
          return { ok: true };
        });
      authed.post("/api/token", async (req, reply) => {
        const token = await ws.rotateToken(wid(req));
        setCookie(reply, token);
        return { token };
      });

      /* ----- The CLI: waits for a delivery, forwards it locally, reports back ----- */

      authed.get("/api/cli/next", async (req, reply) => {
        const wait = Math.min(25, Math.max(0, Number((req.query as { wait?: string }).wait ?? 20) || 0)) * 1000;
        const until = Date.now() + wait;
        let closed = false;
        req.raw.on("close", () => (closed = true));
        do {
          const [c] = await claim(1, LEASE_MS, "cli", wid(req));
          if (c) {
            const job = await loadJob(c);
            if (!job) continue;
            return {
              deliveryId: c.id,
              leaseToken: c.lease_token,
              eventId: job.eventId,
              attempt: c.attempts,
              method: job.method,
              headers: outboundHeaders(job, c.attempts),
              body: job.body.toString("base64"),
            };
          }
          await new Promise((r) => setTimeout(r, 500));
        } while (Date.now() < until && !closed);
        return reply.code(204).send();
      });

      authed.post("/api/cli/result", async (req) => {
        const r = z
          .object({
            deliveryId: id,
            leaseToken: id,
            status: z.number().int().min(100).max(599).nullable(),
            durationMs: z.number().int().min(0).max(600_000),
            response: z.string().max(4096).default(""),
            error: z.string().max(500).optional(),
          })
          .parse(req.body);
        const outcome = await ws.recordCliResult(wid(req), r.deliveryId, r.leaseToken, { ...r, response: r.response.slice(0, 2048) });
        return { outcome: typeof outcome === "string" ? outcome : outcome.kind };
      });
    });
  });

  /* ---------------- Metrics ---------------- */

  app.get("/metrics", async (req, reply) => {
    // Off unless a token is set: queue sizes are nobody else's business.
    if (!o.metricsToken || !sameSecret(req.headers.authorization ?? "", `Bearer ${o.metricsToken}`)) return reply.code(401).send();
    return reply.type(registry.contentType).send(await registry.metrics());
  });

  return app;
}
