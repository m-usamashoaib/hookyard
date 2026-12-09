import { Pool, types, type QueryResultRow } from "pg";

types.setTypeParser(20, Number); // bigint counts

export type Tx = {
  query: <R extends QueryResultRow>(text: string, params?: unknown[]) => Promise<R[]>;
  /** Runs `fn` so that a constraint it breaks undoes only its own work, not the transaction. */
  savepoint: <T>(fn: () => Promise<T>) => Promise<T>;
};

const globalForPg = globalThis as unknown as { _hookyardPool?: Pool };

function pool(): Pool {
  // Reuse one pool across hot reloads and warm serverless invocations.
  if (!globalForPg._hookyardPool) {
    const connectionString = process.env.DATABASE_URL;
    if (!connectionString) throw new Error("Missing environment variable DATABASE_URL. See .env.example.");
    const p = new Pool({ connectionString, max: Number(process.env.DATABASE_POOL_MAX ?? 5), idleTimeoutMillis: 10_000 });
    p.on("error", (err) => console.error("Idle database connection failed", err));
    globalForPg._hookyardPool = p;
  }
  return globalForPg._hookyardPool;
}

export async function closePool(): Promise<void> {
  await globalForPg._hookyardPool?.end();
  globalForPg._hookyardPool = undefined;
}

/** Deadlocks and serialization failures: safe to run again from the start. */
const RETRYABLE = new Set(["40P01", "40001"]);

export const pgCode = (err: unknown) => (err as { code?: string } | null)?.code;

async function transaction<T>(workspaceId: string | null, fn: (tx: Tx) => Promise<T>): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    const client = await pool().connect();
    let broken: Error | undefined;
    try {
      await client.query("BEGIN");
      // From here on: not the connection's own role, and only this workspace's rows.
      await client.query("SET LOCAL ROLE hookyard_app");
      await client.query("SELECT set_config('app.workspace_id', $1, true)", [workspaceId ?? ""]);
      let depth = 0;
      const tx: Tx = {
        query: async (text, params) => (await client.query(text, params)).rows as never,
        savepoint: async (inner) => {
          const name = `sp_${++depth}`;
          await client.query(`SAVEPOINT ${name}`);
          try {
            const value = await inner();
            await client.query(`RELEASE SAVEPOINT ${name}`);
            return value;
          } catch (err) {
            await client.query(`ROLLBACK TO SAVEPOINT ${name}`);
            throw err;
          }
        },
      };
      const value = await fn(tx);
      await client.query("COMMIT");
      return value;
    } catch (err) {
      // If even the rollback fails, the connection is unusable: drop it from the pool.
      await client.query("ROLLBACK").catch((e: Error) => void (broken = e));
      if (attempt < 4 && RETRYABLE.has(pgCode(err) ?? "")) continue;
      throw err;
    } finally {
      client.release(broken);
    }
  }
}

/**
 * Runs `fn` in a transaction that can only see and change one workspace's data. With
 * withoutTenant, this is the only way the app reaches the database.
 */
export function withTenant<T>(workspaceId: string, fn: (tx: Tx) => Promise<T>): Promise<T> {
  return transaction(workspaceId, fn);
}

/** Before the workspace is known: no table shows any rows, only the lookup functions answer. */
export function withoutTenant<T>(fn: (tx: Tx) => Promise<T>): Promise<T> {
  return transaction(null, fn);
}
