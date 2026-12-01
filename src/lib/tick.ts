// The tick: for every OPEN live run — ingest replies, chase, close — then drain the outbox.
// Idempotent: the lease serialises processing per run, outbox keys dedupe emails, and each
// outbox row is claimed before it is sent. Safe to call from cron, the dashboard poll and
// the manual button at the same time.
import type { Sql } from "@/db/client";
import * as Q from "@/db/queries";
import { deliverRun, runsWithPendingOutbox, type DeliverSummary } from "@/email/deliver";
import { gmailImap } from "@/email/gmail-imap";
import type { PollResult } from "@/email/provider";
import { newOwner } from "./http";
import { processRun, type ProcessSummary } from "./runs";

export interface TickSummary {
  at: string;
  imap: PollResult | { error: string };
  runs: (ProcessSummary & { delivery?: DeliverSummary; error?: string })[];
  deliveries: DeliverSummary[];
  ms: number;
}

/** Pull channel: poll Gmail IMAP (throttled to once per 45s across all ticks). Never throws. */
export async function pollInbound(sql: Sql, opts: { force?: boolean } = {}): Promise<PollResult | { error: string }> {
  try {
    return await gmailImap.poll(sql, { budgetMs: 25_000, force: opts.force });
  } catch (e) {
    return { error: (e as Error).message.slice(0, 200) };
  }
}

export type RunTick = ProcessSummary & { delivery?: DeliverSummary; error?: string };

export async function tickRun(sql: Sql, runId: string, now = Date.now(), opts: { forceClose?: boolean; waitForLeaseMs?: number } = {}): Promise<RunTick> {
  const owner = newOwner();
  let processed: ProcessSummary;
  try {
    processed = await processRun(sql, runId, now, owner, opts);
  } catch (e) {
    await Promise.resolve(Q.qLog(sql, runId, [{ level: "error", message: "Tick failed for run", meta: { error: (e as Error).message } }])).catch(() => undefined);
    return { run_id: runId, replies_applied: 0, queued: {}, closed: false, error: (e as Error).message } as ProcessSummary & { error: string };
  }
  let delivery: DeliverSummary | undefined;
  try {
    delivery = await deliverRun(sql, runId);
  } catch (e) {
    console.error("[tick] deliver", runId, e);
  }
  return { ...processed, delivery };
}

export async function tickAll(sql: Sql, now = Date.now(), budgetMs = 240_000): Promise<TickSummary> {
  const started = Date.now();
  // 0. Heartbeat: proves the external pinger (cron-job.org) is actually arriving.
  await sql
    .query(
      `INSERT INTO system_flags (key, value, updated_at, updated_by) VALUES ('tick_heartbeat', jsonb_build_object('ticks', jsonb_build_array(now())), now(), 'tick')
       ON CONFLICT (key) DO UPDATE SET updated_at = now(), value = jsonb_build_object('ticks',
         (SELECT COALESCE(jsonb_agg(t), '[]'::jsonb) FROM (
            SELECT t FROM jsonb_array_elements(system_flags.value->'ticks') AS t
            WHERE (t #>> '{}')::timestamptz > now() - interval '15 minutes'
            UNION ALL SELECT to_jsonb(now())) x))`,
    )
    .catch(() => undefined);
  // 1. Pull replies that reached the Gmail inbox (the webhook pushes the rest).
  const imap = await pollInbound(sql);
  const out: TickSummary = { at: new Date(now).toISOString(), imap, runs: [], deliveries: [], ms: 0 };
  const open = await Q.listOpenRunIds(sql, 50);
  for (const id of open) {
    if (Date.now() - started > budgetMs) break;
    out.runs.push(await tickRun(sql, id, now));
  }
  // Anything still queued elsewhere (rejection notices, closed runs' last emails, retries).
  for (const id of await runsWithPendingOutbox(sql, 25)) {
    if (Date.now() - started > budgetMs) break;
    if (open.includes(id)) continue;
    try {
      out.deliveries.push(await deliverRun(sql, id));
    } catch (e) {
      console.error("[tick] deliver", id, e);
    }
  }
  out.ms = Date.now() - started;
  return out;
}
