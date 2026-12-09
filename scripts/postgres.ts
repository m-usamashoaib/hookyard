// A real PostgreSQL server for development and tests, with nothing to install. The
// binaries come from the embedded-postgres packages; this starts them directly because
// Windows can't run them from a deep folder (260-character paths).
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { Client } from "pg";

// Only ever listens on this machine, and holds nothing but test data.
const USER = "postgres";
const PASSWORD = "local-only";
export const localUrl = (port: number, db: string) => `postgresql://${USER}:${PASSWORD}@127.0.0.1:${port}/${db}`;

export async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const s = createServer();
    s.once("error", reject);
    s.listen(0, "127.0.0.1", () => {
      const { port } = s.address() as { port: number };
      s.close(() => resolve(port));
    });
  });
}

function binDir(): string {
  const os = process.platform === "win32" ? "windows" : process.platform;
  const entry = createRequire(import.meta.url).resolve(`@embedded-postgres/${os}-${process.arch}`);
  const native = join(dirname(entry), "..", "native");
  if (process.platform !== "win32" || native.length < 120) return join(native, "bin");
  // A junction under the temp folder gives Windows a short path to the same files.
  const link = join(tmpdir(), `hookyard-pg-${createHash("sha256").update(native).digest("hex").slice(0, 10)}`);
  if (!existsSync(link)) {
    rmSync(link, { force: true, recursive: false });
    symlinkSync(native, link, "junction");
  }
  return join(link, "bin");
}

function run(bin: string, args: string[], logFile?: string) {
  // pg_ctl leaves the server running with its handles, so its output can't be a pipe.
  const res = spawnSync(join(binDir(), bin), args, { stdio: logFile ? "ignore" : "pipe", encoding: "utf8", windowsHide: true });
  if (res.status === 0) return;
  const detail = logFile && existsSync(logFile) ? readFileSync(logFile, "utf8").slice(-1500) : `${res.stdout ?? ""}${res.stderr ?? ""}`;
  throw new Error(`${bin} failed (${res.error?.message ?? res.status})\n${detail}`);
}

export function stopPostgres(dir: string, mode: "fast" | "immediate") {
  run("pg_ctl", ["stop", "-w", "-D", dir, "-m", mode], `${dir}.log`);
}

export async function startPostgres({ dir, port }: { dir: string; port: number }) {
  const logFile = `${dir}.log`;
  if (!existsSync(join(dir, "PG_VERSION"))) {
    mkdirSync(dirname(dir), { recursive: true });
    const pwFile = `${dir}.pw`;
    writeFileSync(pwFile, PASSWORD);
    try {
      run("initdb", ["-D", dir, "-U", USER, "-A", "scram-sha-256", `--pwfile=${pwFile}`, "-E", "UTF8", "--locale=C", "--no-sync"]);
    } finally {
      rmSync(pwFile, { force: true });
    }
  }
  const options = `-p ${port} -c listen_addresses=127.0.0.1 -c max_connections=120 -c fsync=off`;
  run("pg_ctl", ["start", "-w", "-D", dir, "-l", logFile, "-o", options], logFile);
  const url = (db: string) => localUrl(port, db);
  return {
    url,
    /** Creates the database if it isn't there yet. */
    createDatabase: async (name: string) => {
      const admin = new Client({ connectionString: url("postgres") });
      await admin.connect();
      const { rowCount } = await admin.query("SELECT 1 FROM pg_database WHERE datname = $1", [name]);
      if (!rowCount) await admin.query(`CREATE DATABASE ${admin.escapeIdentifier(name)}`);
      await admin.end();
    },
    stop: () => stopPostgres(dir, "fast"),
    /** Stops the server and deletes its data. */
    destroy: () => {
      stopPostgres(dir, "immediate");
      rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
      rmSync(logFile, { force: true, maxRetries: 10, retryDelay: 200 });
    },
  };
}

export type LocalPostgres = Awaited<ReturnType<typeof startPostgres>>;

/** A throwaway server for one test run. */
export async function startThrowawayPostgres(): Promise<LocalPostgres> {
  const port = await freePort();
  return startPostgres({ dir: join(tmpdir(), `hookyard-test-${process.pid}-${port}`), port });
}
