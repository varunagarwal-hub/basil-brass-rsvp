// Runs the database integration tests against DATABASE_URL (loaded from .env.local).
//   npm run test:db
import { spawnSync } from "node:child_process";

if (!process.env.DATABASE_URL) {
  console.error("DATABASE_URL is not set; run `vercel env pull .env.local` first.");
  process.exit(1);
}
const r = spawnSync(process.execPath, ["./node_modules/vitest/vitest.mjs", "run", "tests/db"], {
  stdio: "inherit",
  env: { ...process.env, TEST_DATABASE_URL: process.env.DATABASE_URL },
});
process.exit(r.status ?? 1);
