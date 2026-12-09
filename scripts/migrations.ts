import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { Client } from "pg";

const DIR = join(import.meta.dirname, "..", "db", "migrations");

/** Applies every migration that hasn't run yet, each in its own transaction. */
export async function migrate(url: string, log: (line: string) => void = console.log): Promise<void> {
  const client = new Client({ connectionString: url });
  await client.connect();
  try {
    await client.query("SELECT pg_advisory_lock(727002)"); // one migrator at a time
    const { rowCount } = await client.query("SELECT 1 FROM pg_roles WHERE rolname = 'hookyard_app'");
    if (!rowCount) await client.query("CREATE ROLE hookyard_app NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS");
    // The connecting role may switch to hookyard_app, without inheriting anything from it.
    await client.query("GRANT hookyard_app TO CURRENT_USER WITH INHERIT FALSE, SET TRUE");

    await client.query("CREATE TABLE IF NOT EXISTS schema_migrations (name text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())");
    const done = new Set((await client.query<{ name: string }>("SELECT name FROM schema_migrations")).rows.map((r) => r.name));
    for (const name of readdirSync(DIR).filter((f) => f.endsWith(".sql")).sort()) {
      if (done.has(name)) continue;
      try {
        await client.query("BEGIN");
        await client.query(readFileSync(join(DIR, name), "utf8"));
        await client.query("INSERT INTO schema_migrations (name) VALUES ($1)", [name]);
        await client.query("COMMIT");
        log(`Applied ${name}`);
      } catch (err) {
        await client.query("ROLLBACK");
        throw err;
      }
    }
  } finally {
    await client.end();
  }
}
