// Purge test runs from the database (e.g. before recording the demo).
//
//   npm run cleanup               dry run: lists what would be deleted
//   npm run cleanup -- --yes      deletes it
//
// A "test run" is one that never had a real recipient: every email it queued was simulated
// (reserved domains such as example.com, or direct mode), plus rejected uploads whose host
// address was missing or reserved. Runs that emailed a real address are always kept.
// Options: --keep <id>   keep a specific run (repeatable)
//          --older-than <minutes>   only runs started at least this long ago
import { neon } from "@neondatabase/serverless";

const args = process.argv.slice(2);
const yes = args.includes("--yes");
const keep = args.flatMap((a, i) => (a === "--keep" ? [args[i + 1]] : []));
const olderIdx = args.indexOf("--older-than");
const olderMin = olderIdx >= 0 ? Number(args[olderIdx + 1]) : 0;

async function main() {
  const url = process.env.DATABASE_URL;
  if (!url) {
    console.error("DATABASE_URL is not set (try: node --env-file=.env.local, or npm run cleanup which loads it).");
    process.exit(1);
  }
  const sql = neon(url);
  const rows = (await sql.query(
    `SELECT r.id, r.event_id, r.mode, r.status, r.started_at, r.host_email,
            (SELECT count(*) FROM guests g WHERE g.run_id = r.id) AS guests,
            (SELECT count(*) FROM outbox o WHERE o.run_id = r.id) AS emails
     FROM runs r
     WHERE NOT EXISTS (
             SELECT 1 FROM outbox o WHERE o.run_id = r.id
             AND o.status NOT IN ('simulated')
           )
       AND r.started_at < now() - make_interval(mins => $1)
       AND NOT (r.id = ANY($2::text[]))
     ORDER BY r.started_at`,
    [olderMin, keep],
  )) as { id: string; event_id: string | null; mode: string; status: string; started_at: string; guests: string; emails: string }[];

  if (rows.length === 0) {
    console.log("Nothing to clean up.");
    return;
  }
  console.log(`${rows.length} test run(s) ${yes ? "will be deleted" : "would be deleted (dry run; pass --yes to delete)"}:\n`);
  for (const r of rows) {
    console.log(`  ${r.id}  ${String(r.event_id ?? "—").padEnd(8)} ${r.mode.padEnd(6)} ${r.status.padEnd(7)} guests=${r.guests} emails=${r.emails}  ${new Date(r.started_at).toISOString()}`);
  }
  if (!yes) return;
  const ids = rows.map((r) => r.id);
  // ON DELETE CASCADE removes guests, outbox, inbound and run_log rows for these runs.
  const deleted = (await sql.query(`DELETE FROM runs WHERE id = ANY($1::text[]) RETURNING id`, [ids])) as unknown[];
  await sql.query(`DELETE FROM run_log WHERE run_id IS NULL AND created_at < now() - interval '1 minute'`);
  await sql.query(`DELETE FROM rate_limits`);
  console.log(`\nDeleted ${deleted.length} run(s) and their guests, emails, replies and logs.`);
}

main().catch((e) => {
  console.error("cleanup failed:", e);
  process.exit(1);
});
