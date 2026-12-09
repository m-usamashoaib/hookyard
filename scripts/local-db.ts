// Runs a local PostgreSQL for development, migrated and ready: npm run db:local
// Its data is kept in the temp folder between runs. Stop it with Ctrl+C.
import { tmpdir } from "node:os";
import { join } from "node:path";
import { migrate } from "./migrations.ts";
import { startPostgres } from "./postgres.ts";

const port = Number(process.env.LOCAL_DB_PORT ?? 5440);

async function main() {
  const pg = await startPostgres({ dir: join(tmpdir(), "hookyard-local-db"), port });
  const stop = () => {
    pg.stop();
    process.exit(0);
  };
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
  await pg.createDatabase("hookyard");
  await migrate(pg.url("hookyard"));
  console.log(`Local database ready. Put this in .env:\nDATABASE_URL=${pg.url("hookyard")}`);
  setInterval(() => {}, 60_000); // stay running
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
