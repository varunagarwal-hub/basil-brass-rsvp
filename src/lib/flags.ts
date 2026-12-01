// Global system flags. sending_paused is the kill switch: when set, the outbox stops
// draining (rows stay queued, nothing is lost) while ticks, ingestion and classification
// keep running. We stop sending, not thinking.
import type { Sql } from "@/db/client";

export interface PauseState {
  paused: boolean;
  updated_at: string | null;
  updated_by: string | null;
}

export async function getPauseState(sql: Sql): Promise<PauseState> {
  const rows = (await sql.query(`SELECT value, updated_at, updated_by FROM system_flags WHERE key = 'sending_paused'`)) as {
    value: unknown;
    updated_at: string;
    updated_by: string | null;
  }[];
  const r = rows[0];
  return { paused: r?.value === true, updated_at: r ? new Date(r.updated_at).toISOString() : null, updated_by: r?.updated_by ?? null };
}

export async function isSendingPaused(sql: Sql): Promise<boolean> {
  try {
    return (await getPauseState(sql)).paused;
  } catch {
    // If the flag can't be read, fail safe: do not send.
    return true;
  }
}

export async function setSendingPaused(sql: Sql, paused: boolean, by: string): Promise<PauseState> {
  await sql.query(
    `INSERT INTO system_flags (key, value, updated_at, updated_by) VALUES ('sending_paused', $1::jsonb, now(), $2)
     ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now(), updated_by = EXCLUDED.updated_by`,
    [JSON.stringify(paused), by],
  );
  await sql.query(`INSERT INTO run_log (run_id, level, message, meta) VALUES (NULL, 'warn', $1, $2::jsonb)`, [
    paused ? "Sending PAUSED (kill switch)" : "Sending resumed",
    JSON.stringify({ by }),
  ]);
  return getPauseState(sql);
}
