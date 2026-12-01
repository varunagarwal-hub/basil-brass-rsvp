// All SQL lives here. Callers pass a Sql client from db().
import type { Classification, GuestRun, RunState } from "@/engine/types";
import type { Sql } from "./client";

type Row = Record<string, unknown>;
type Q = ReturnType<Sql["query"]>;

const iso = (ms: number | null | undefined) => (ms === null || ms === undefined ? null : new Date(ms).toISOString());

export type RunMode = "live" | "direct";
export type RunStatus = "INVALID" | "OPEN" | "CLOSED";
export type OutboxStatus = "pending" | "sending" | "sent" | "simulated" | "throttled" | "failed" | "unknown" | "capped" | "cancelled";

export interface RunRow {
  id: string;
  event_id: string | null;
  event_name: string | null;
  venue_capacity: number | null;
  host_email: string | null;
  reminder_gap_minutes: number | null;
  rsvp_window_minutes: number | null;
  mode: RunMode;
  status: RunStatus;
  file_hash: string | null;
  file_name: string | null;
  validation: { errors?: unknown[]; warnings?: unknown[]; message?: string; host_notified?: boolean } & Row;
  state: RunState | null;
  started_at: string;
  closes_at: string | null;
  closed_at: string | null;
  final_report: string | null;
  sends_count: number;
  client_hash: string | null;
  guest_mail_aborted: boolean;
  version: number;
}

export interface OutboxInsert {
  key: string;
  kind: string;
  guest_id: string | null;
  to_addr: string;
  subject: string;
  body: string | null;
  status: OutboxStatus;
  simulated_reason: string | null;
  created_at?: number;
}

export interface InboundInsert {
  provider_msg_id: string | null;
  /** RFC Message-ID, normalised "<...>" lowercase; cross-channel dedupe key. */
  message_id?: string | null;
  run_id: string | null;
  guest_id: string | null;
  source: "email" | "simulated" | "direct";
  from_addr: string | null;
  to_addr: string | null;
  subject: string | null;
  body: string | null;
  cleaned: string | null;
  match_method: string | null;
  classification: Classification | null;
  outcome?: string | null;
  received_at: number;
  processed_at?: number | null;
}

export interface LogInsert {
  level: "info" | "warn" | "error";
  message: string;
  meta?: unknown;
}

// ---------------------------------------------------------------------------
// Statement builders (return un-awaited queries so they can join a transaction)

export function qInsertRun(
  sql: Sql,
  r: {
    id: string;
    mode: RunMode;
    status: RunStatus;
    event: Partial<{ event_id: string; event_name: string; venue_capacity: number; host_email: string; reminder_gap_minutes: number; rsvp_window_minutes: number }>;
    file_hash: string | null;
    file_name: string | null;
    validation: unknown;
    state: RunState | null;
    started_at: number;
    closes_at: number | null;
    closed_at: number | null;
    final_report: string | null;
    client_hash: string | null;
  },
): Q {
  return sql.query(
    `INSERT INTO runs (id, event_id, event_name, venue_capacity, host_email, reminder_gap_minutes, rsvp_window_minutes,
       mode, status, file_hash, file_name, validation, state, started_at, closes_at, closed_at, final_report, client_hash)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12::jsonb,$13::jsonb,$14,$15,$16,$17,$18)`,
    [
      r.id,
      r.event.event_id ?? null,
      r.event.event_name ?? null,
      r.event.venue_capacity ?? null,
      r.event.host_email ?? null,
      r.event.reminder_gap_minutes ?? null,
      r.event.rsvp_window_minutes ?? null,
      r.mode,
      r.status,
      r.file_hash,
      r.file_name,
      JSON.stringify(r.validation ?? {}),
      r.state ? JSON.stringify(r.state) : null,
      iso(r.started_at),
      iso(r.closes_at),
      iso(r.closed_at),
      r.final_report,
      r.client_hash,
    ],
  );
}

/** Optimistic update guarded by version: a stale writer changes nothing. */
export function qUpdateRunState(
  sql: Sql,
  runId: string,
  expectedVersion: number,
  patch: { state: RunState; status: RunStatus; closed_at: number | null; final_report: string | null },
): Q {
  return sql.query(
    `UPDATE runs SET state = $3::jsonb, status = $4, closed_at = COALESCE($5, closed_at), final_report = COALESCE($6, final_report), version = version + 1
     WHERE id = $1 AND version = $2`,
    [runId, expectedVersion, JSON.stringify(patch.state), patch.status, iso(patch.closed_at), patch.final_report],
  );
}

export function qUpsertGuests(sql: Sql, runId: string, guests: GuestRun[], labels: Map<string, string | null>): Q | null {
  if (guests.length === 0) return null;
  const cols = 17;
  const values: unknown[] = [];
  const tuples = guests.map((g, i) => {
    const b = i * cols;
    values.push(
      runId,
      g.guest_id,
      g.row_index,
      g.name,
      g.email,
      g.email_lc,
      g.vip,
      g.state,
      labels.get(g.guest_id) ?? null,
      g.plus_ones,
      JSON.stringify(g.dietary),
      g.dietary_raw,
      iso(g.confirmed_at),
      g.reminders_sent,
      g.clarify_sent,
      g.opted_out,
      iso(g.last_outbound_at),
    );
    return `(${Array.from({ length: cols }, (_, k) => `$${b + k + 1}${k === 10 ? "::jsonb" : ""}`).join(",")})`;
  });
  return sql.query(
    `INSERT INTO guests (run_id, guest_id, row_index, name, email, email_lc, vip, state, final_label, plus_ones, dietary, dietary_raw,
       confirmed_at, reminders_sent, clarify_sent, opted_out, last_outbound_at)
     VALUES ${tuples.join(",")}
     ON CONFLICT (run_id, guest_id) DO UPDATE SET
       state = EXCLUDED.state, final_label = EXCLUDED.final_label, plus_ones = EXCLUDED.plus_ones, dietary = EXCLUDED.dietary,
       dietary_raw = EXCLUDED.dietary_raw, confirmed_at = EXCLUDED.confirmed_at, reminders_sent = EXCLUDED.reminders_sent,
       clarify_sent = EXCLUDED.clarify_sent, opted_out = EXCLUDED.opted_out, last_outbound_at = EXCLUDED.last_outbound_at`,
    values,
  );
}

export function qSetReplyTokens(sql: Sql, runId: string, tokens: Map<string, string>): Q | null {
  if (tokens.size === 0) return null;
  const ids = [...tokens.keys()];
  const toks = ids.map((id) => tokens.get(id) as string);
  return sql.query(
    `UPDATE guests g SET reply_token = t.token FROM unnest($2::text[], $3::text[]) AS t(guest_id, token)
     WHERE g.run_id = $1 AND g.guest_id = t.guest_id`,
    [runId, ids, toks],
  );
}

export function qInsertOutbox(sql: Sql, runId: string, rows: OutboxInsert[]): Q | null {
  if (rows.length === 0) return null;
  const cols = 10;
  const values: unknown[] = [];
  const tuples = rows.map((r, i) => {
    const b = i * cols;
    values.push(runId, r.key, r.kind, r.guest_id, r.to_addr, r.subject, r.body, r.status, r.simulated_reason, iso(r.created_at ?? null));
    return `(${Array.from({ length: cols }, (_, k) => (k === 9 ? `COALESCE($${b + k + 1}::timestamptz, now())` : `$${b + k + 1}`)).join(",")})`;
  });
  return sql.query(
    `INSERT INTO outbox (run_id, key, kind, guest_id, to_addr, subject, body, status, simulated_reason, created_at)
     VALUES ${tuples.join(",")}
     ON CONFLICT (run_id, key) DO NOTHING`,
    values,
  );
}

export function qInsertInbound(sql: Sql, rows: InboundInsert[]): Q | null {
  if (rows.length === 0) return null;
  const cols = 15;
  const values: unknown[] = [];
  const tuples = rows.map((r, i) => {
    const b = i * cols;
    values.push(
      r.provider_msg_id,
      r.message_id ?? null,
      r.run_id,
      r.guest_id,
      r.source,
      r.from_addr,
      r.to_addr,
      r.subject,
      r.body,
      r.cleaned,
      r.match_method,
      r.classification ? JSON.stringify(r.classification) : null,
      r.outcome ?? null,
      iso(r.received_at),
      iso(r.processed_at ?? null),
    );
    return `(${Array.from({ length: cols }, (_, k) => `$${b + k + 1}${k === 11 ? "::jsonb" : ""}`).join(",")})`;
  });
  return sql.query(
    `INSERT INTO inbound (provider_msg_id, message_id, run_id, guest_id, source, from_addr, to_addr, subject, body, cleaned, match_method,
       classification, outcome, received_at, processed_at)
     VALUES ${tuples.join(",")}
     ON CONFLICT DO NOTHING
     RETURNING id`,
    values,
  );
}

/**
 * Last statement of a closing transaction. Errors (division by zero) — rolling the whole
 * close back — if any reply for the run is still unprocessed. Runs after the transaction's
 * first statement has locked the run row, so no new reply can be stored while it runs.
 */
export function qCloseGuard(sql: Sql, runId: string): Q {
  return sql.query(
    `SELECT 1 / (CASE WHEN EXISTS (SELECT 1 FROM inbound WHERE run_id = $1 AND processed_at IS NULL) THEN 0 ELSE 1 END) AS close_guard`,
    [runId],
  );
}

/**
 * Store a reply routed to a run, serialised against that run's close: takes FOR SHARE on the
 * run row (blocked while a close holds it) and reads the run's status under that lock. While
 * the run is OPEN the reply is stored pending; once the close has committed it is stored as
 * ignored_after_close (recorded, visible, never silently lost). Returns null on a duplicate.
 */
export async function insertRoutedInbound(sql: Sql, r: InboundInsert & { run_id: string }): Promise<{ id: number; outcome: string | null } | null> {
  const rows = (await sql.query(
    `WITH r AS (SELECT status FROM runs WHERE id = $3 FOR SHARE)
     INSERT INTO inbound (provider_msg_id, message_id, run_id, guest_id, source, from_addr, to_addr, subject, body, cleaned,
       match_method, classification, outcome, received_at, processed_at)
     SELECT $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12::jsonb,
            CASE WHEN r.status = 'OPEN' THEN $13 ELSE COALESCE($13, 'ignored_after_close') END,
            $14,
            CASE WHEN r.status = 'OPEN' THEN $15::timestamptz ELSE COALESCE($15::timestamptz, now()) END
     FROM r
     ON CONFLICT DO NOTHING
     RETURNING id, outcome`,
    [
      r.provider_msg_id,
      r.message_id ?? null,
      r.run_id,
      r.guest_id,
      r.source,
      r.from_addr,
      r.to_addr,
      r.subject,
      r.body,
      r.cleaned,
      r.match_method,
      r.classification ? JSON.stringify(r.classification) : null,
      r.outcome ?? null,
      iso(r.received_at),
      iso(r.processed_at ?? null),
    ],
  )) as { id: string; outcome: string | null }[];
  return rows[0] ? { id: Number(rows[0].id), outcome: rows[0].outcome } : null;
}

export function qMarkInboundProcessed(sql: Sql, id: number, outcome: string, classification: Classification | null): Q {
  return sql.query(`UPDATE inbound SET processed_at = now(), outcome = $2, classification = COALESCE($3::jsonb, classification) WHERE id = $1`, [
    id,
    outcome,
    classification ? JSON.stringify(classification) : null,
  ]);
}

export function qLog(sql: Sql, runId: string | null, entries: LogInsert[]): Q | null {
  if (entries.length === 0) return null;
  const values: unknown[] = [];
  const tuples = entries.map((e, i) => {
    values.push(runId, e.level, e.message, e.meta === undefined ? null : JSON.stringify(e.meta));
    return `($${i * 4 + 1},$${i * 4 + 2},$${i * 4 + 3},$${i * 4 + 4}::jsonb)`;
  });
  return sql.query(`INSERT INTO run_log (run_id, level, message, meta) VALUES ${tuples.join(",")}`, values);
}

/** Run the given statements atomically (nulls skipped). */
export async function atomically(sql: Sql, qs: (Q | null)[]): Promise<Row[][]> {
  const list = qs.filter((q): q is Q => q !== null);
  if (list.length === 0) return [];
  return (await sql.transaction(list as unknown as Parameters<Sql["transaction"]>[0])) as Row[][];
}

// ---------------------------------------------------------------------------
// Reads

export async function getRun(sql: Sql, id: string): Promise<RunRow | null> {
  const rows = (await sql.query(`SELECT * FROM runs WHERE id = $1`, [id])) as RunRow[];
  return rows[0] ?? null;
}

export async function listRecentRuns(sql: Sql, limit = 20): Promise<Row[]> {
  return (await sql.query(
    `SELECT id, event_id, event_name, mode, status, started_at, closes_at, closed_at,
            jsonb_array_length(COALESCE(validation->'errors', '[]'::jsonb)) AS error_count,
            (SELECT count(*) FROM guests g WHERE g.run_id = runs.id) AS guest_count
     FROM runs ORDER BY started_at DESC LIMIT $1`,
    [limit],
  )) as Row[];
}

export async function listOpenRunIds(sql: Sql, limit = 50): Promise<string[]> {
  const rows = (await sql.query(
    `SELECT id FROM runs WHERE status = 'OPEN' AND mode = 'live' ORDER BY closes_at ASC LIMIT $1`,
    [limit],
  )) as { id: string }[];
  return rows.map((r) => r.id);
}

export async function getGuestTokens(sql: Sql, runId: string): Promise<Map<string, string>> {
  const rows = (await sql.query(`SELECT guest_id, reply_token FROM guests WHERE run_id = $1`, [runId])) as { guest_id: string; reply_token: string }[];
  return new Map(rows.map((r) => [r.guest_id, r.reply_token]));
}

export async function listOutbox(sql: Sql, runId: string): Promise<Row[]> {
  return (await sql.query(
    `SELECT id, key, kind, guest_id, to_addr, subject, status, simulated_reason, attempts, provider_msg_id, error, created_at, sent_at
     FROM outbox WHERE run_id = $1 ORDER BY created_at ASC, id ASC`,
    [runId],
  )) as Row[];
}

export async function listInbound(sql: Sql, runId: string): Promise<Row[]> {
  return (await sql.query(
    `SELECT id, guest_id, source, from_addr, subject, cleaned, body, match_method, classification, outcome, received_at, processed_at
     FROM inbound WHERE run_id = $1 ORDER BY received_at ASC, id ASC`,
    [runId],
  )) as Row[];
}

export async function listUnmatchedInbound(sql: Sql, limit = 20): Promise<Row[]> {
  return (await sql.query(
    `SELECT id, from_addr, to_addr, subject, cleaned, received_at FROM inbound WHERE run_id IS NULL ORDER BY received_at DESC LIMIT $1`,
    [limit],
  )) as Row[];
}

export async function listPendingInbound(sql: Sql, runId: string): Promise<Row[]> {
  return (await sql.query(
    `SELECT id, guest_id, body, cleaned, classification, received_at FROM inbound
     WHERE run_id = $1 AND processed_at IS NULL ORDER BY received_at ASC, id ASC`,
    [runId],
  )) as Row[];
}

export async function listLogs(sql: Sql, runId: string, limit = 200): Promise<Row[]> {
  return (await sql.query(`SELECT level, message, meta, created_at FROM run_log WHERE run_id = $1 ORDER BY id DESC LIMIT $2`, [runId, limit])) as Row[];
}

export async function getGuestMirror(sql: Sql, runId: string): Promise<Row[]> {
  return (await sql.query(`SELECT guest_id, reply_token, last_outbound_at FROM guests WHERE run_id = $1 ORDER BY row_index`, [runId])) as Row[];
}

// ---------------------------------------------------------------------------
// Lease: one worker per run at a time, without locks (works over the HTTP driver).

export async function claimLease(sql: Sql, runId: string, owner: string, seconds = 90): Promise<boolean> {
  const rows = (await sql.query(
    `UPDATE runs SET lease_until = now() + make_interval(secs => $3), lease_owner = $2
     WHERE id = $1 AND (lease_until IS NULL OR lease_until < now()) RETURNING id`,
    [runId, owner, seconds],
  )) as Row[];
  return rows.length === 1;
}

export async function releaseLease(sql: Sql, runId: string, owner: string): Promise<void> {
  await sql.query(`UPDATE runs SET lease_until = NULL, lease_owner = NULL WHERE id = $1 AND lease_owner = $2`, [runId, owner]);
}

// ---------------------------------------------------------------------------
// Send budget: guest emails queued or sent for a client (and globally) in a window.

export async function guestSendsUsed(sql: Sql, clientHash: string | null): Promise<{ clientHour: number; clientDay: number; globalDay: number }> {
  const rows = (await sql.query(
    `SELECT
       count(*) FILTER (WHERE r.client_hash = $1 AND o.created_at > now() - interval '1 hour') AS client_hour,
       count(*) FILTER (WHERE r.client_hash = $1) AS client_day,
       count(*) AS global_day
     FROM outbox o JOIN runs r ON r.id = o.run_id
     WHERE o.created_at > now() - interval '1 day'
       AND o.status IN ('pending', 'sending', 'sent', 'unknown')
       AND o.kind IN ('invite', 'reminder', 'clarify', 'got_reply', 'seat_confirm', 'waitlist')`,
    [clientHash ?? ""],
  )) as Record<string, string>[];
  const r = rows[0] ?? {};
  return { clientHour: Number(r.client_hour ?? 0), clientDay: Number(r.client_day ?? 0), globalDay: Number(r.global_day ?? 0) };
}

// ---------------------------------------------------------------------------
// Rate limiting (fixed window, atomic upsert).

export async function rateLimitHit(sql: Sql, bucket: string, limit: number, windowSeconds: number): Promise<{ allowed: boolean; count: number }> {
  const rows = (await sql.query(
    `INSERT INTO rate_limits (bucket, count, window_start) VALUES ($1, 1, now())
     ON CONFLICT (bucket) DO UPDATE SET
       count = CASE WHEN rate_limits.window_start < now() - make_interval(secs => $2) THEN 1 ELSE rate_limits.count + 1 END,
       window_start = CASE WHEN rate_limits.window_start < now() - make_interval(secs => $2) THEN now() ELSE rate_limits.window_start END
     RETURNING count`,
    [bucket, windowSeconds],
  )) as { count: number }[];
  const count = Number(rows[0]?.count ?? 0);
  return { allowed: count <= limit, count };
}

export async function ping(sql: Sql): Promise<boolean> {
  const rows = (await sql.query(`SELECT 1 AS ok`)) as Row[];
  return rows.length === 1;
}
