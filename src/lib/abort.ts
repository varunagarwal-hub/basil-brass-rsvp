// Per-run abort: drain the run's queued guest emails without sending them, and stop any new
// guest email for the run. The run itself keeps working — replies are still read, the window
// still closes, and the host still gets the final report.
import type { Sql } from "@/db/client";
import { GUEST_MAIL_KINDS } from "@/email/deliver";

export async function abortRunGuestMail(sql: Sql, runId: string, by: string): Promise<{ ok: boolean; cancelled: number }> {
  const run = (await sql.query(`UPDATE runs SET guest_mail_aborted = true WHERE id = $1 RETURNING id`, [runId])) as unknown[];
  if (run.length === 0) return { ok: false, cancelled: 0 };
  const rows = (await sql.query(
    `UPDATE outbox SET status = 'cancelled', simulated_reason = 'run_aborted'
     WHERE run_id = $1 AND status = 'pending' AND kind = ANY($2::text[]) RETURNING id`,
    [runId, GUEST_MAIL_KINDS],
  )) as unknown[];
  await sql.query(`INSERT INTO run_log (run_id, level, message, meta) VALUES ($1, 'warn', $2, $3::jsonb)`, [
    runId,
    `Guest email ABORTED for this run: ${rows.length} queued email(s) cancelled; no further guest email will be sent`,
    JSON.stringify({ by }),
  ]);
  return { ok: true, cancelled: rows.length };
}
