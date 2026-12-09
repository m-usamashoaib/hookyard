// Brings the database in DATABASE_URL up to date: npm run db:migrate
import { migrate } from "./migrations.ts";

// Migrations hold a session-level lock, so use the direct connection where there is one.
const url = process.env.DATABASE_URL_UNPOOLED ?? process.env.DATABASE_URL;
if (!url) {
  console.error("Set DATABASE_URL (see .env.example).");
  process.exit(1);
}
migrate(url).then(
  () => console.log("Database is up to date."),
  (err: unknown) => {
    console.error(err);
    process.exit(1);
  },
);
