// Runs the database integration tests against an ISOLATED Neon branch.
//   npm run test:db
//
// TEST_DATABASE_URL comes from .env.test.local (gitignored). It must never be the production
// DATABASE_URL: since the live site's cron tick processes every open run, test runs in the
// production database would be picked up and really emailed (this happened once, 1 Dec 2026:
// 11 bounces to made-up test addresses). Files run one at a time (shared global flags).
import { spawnSync } from "node:child_process";

const test = process.env.TEST_DATABASE_URL;
const prod = process.env.DATABASE_URL;
if (!test) {
  console.error("TEST_DATABASE_URL is not set. Put an isolated Neon branch's URL in .env.test.local.");
  process.exit(1);
}
const host = (u) => {
  try {
    return new URL(u).host;
  } catch {
    return u;
  }
};
if (prod && host(test) === host(prod)) {
  console.error("Refusing to run: TEST_DATABASE_URL points at the production database host.");
  process.exit(1);
}
// IMAP_DISABLED: tests never log in to a real inbox (the close forces an inbox poll).
const env = { ...process.env, TEST_DATABASE_URL: test, DATABASE_URL: test, IMAP_DISABLED: "1" };
const r = spawnSync(process.execPath, ["./node_modules/vitest/vitest.mjs", "run", "tests/db", "--no-file-parallelism"], { stdio: "inherit", env });
process.exit(r.status ?? 1);
