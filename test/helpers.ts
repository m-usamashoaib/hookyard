// Shared by the *.dbtest.ts files: a throwaway PostgreSQL per file, run as a limited owner
// like a hosted database gives you, and small builders for test data.
import { createServer, type IncomingMessage, type Server } from "node:http";
import { Client } from "pg";
import { migrate } from "../scripts/migrations.ts";
import { startThrowawayPostgres, type LocalPostgres } from "../scripts/postgres.ts";

export type TestDb = { pg: LocalPostgres; admin: Client; close: () => Promise<void> };

/** Start it before importing anything that reads DATABASE_URL. */
export async function testDatabase(): Promise<TestDb> {
  const pg = await startThrowawayPostgres();
  try {
    await pg.createDatabase("test");
    const setup = new Client({ connectionString: pg.url("test") });
    await setup.connect();
    await setup.query("CREATE ROLE hosted_owner LOGIN PASSWORD 'local-only' NOSUPERUSER CREATEROLE CREATEDB NOBYPASSRLS");
    await setup.query("ALTER DATABASE test OWNER TO hosted_owner");
    await setup.end();
    const owner = new URL(pg.url("test"));
    owner.username = "hosted_owner";
    await migrate(owner.href, () => {});
    process.env.DATABASE_URL = owner.href;
    process.env.DATABASE_POOL_MAX = "30";
    const admin = new Client({ connectionString: pg.url("test") });
    await admin.connect();
    return {
      pg,
      admin,
      close: async () => {
        const { closePool } = await import("../src/db.ts");
        await closePool();
        await admin.end();
        pg.destroy();
      },
    };
  } catch (err) {
    pg.destroy();
    throw err;
  }
}

export type TestWorkspace = { id: string; source: string; key: string; secret: string; destinations: string[] };

/** A workspace with a Stripe source and `destinations` HTTP destinations pointing at `url`. */
export async function testWorkspace(admin: Client, { url = "http://127.0.0.1:9/never", destinations = 1, provider = "stripe", maxAttempts = 8 } = {}): Promise<TestWorkspace> {
  const id = crypto.randomUUID();
  const source = crypto.randomUUID();
  const key = `k_${crypto.randomUUID().replaceAll("-", "")}`;
  const secret = provider === "none" ? "" : "whsec_test";
  await admin.query("INSERT INTO workspaces (id, token_hash) VALUES ($1, $2)", [id, Buffer.from(id)]);
  await admin.query("INSERT INTO sources (id, workspace_id, ingest_key, name, provider, secret) VALUES ($1, $2, $3, 'Test', $4, $5)", [source, id, key, provider, secret]);
  const ids: string[] = [];
  for (let i = 0; i < destinations; i++) {
    const d = crypto.randomUUID();
    ids.push(d);
    await admin.query(
      "INSERT INTO destinations (id, workspace_id, source_id, name, kind, url, signing_secret, max_attempts) VALUES ($1, $2, $3, $4, 'http', $5, 'hy_dest', $6)",
      [d, id, source, `D${i}`, url, maxAttempts],
    );
  }
  return { id, source, key, secret, destinations: ids };
}

export type Receiver = { url: string; hits: { headers: IncomingMessage["headers"]; body: string }[]; close: () => Promise<void>; server: Server };

/** A local destination that answers each request with the next status in `script`, then 200s. */
export async function receiver(script: (number | "hang")[] = []): Promise<Receiver> {
  const hits: Receiver["hits"] = [];
  let i = 0;
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      hits.push({ headers: req.headers, body });
      const next = script[i++] ?? 200;
      if (next === "hang") return;
      res.writeHead(next).end(`status ${next}`);
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  return {
    url: `http://127.0.0.1:${(server.address() as { port: number }).port}/hook`,
    hits,
    server,
    close: () =>
      new Promise((r) => {
        server.closeAllConnections();
        server.close(() => r());
      }),
  };
}
