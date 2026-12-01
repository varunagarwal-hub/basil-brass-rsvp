// Drains the outbox. Each row is claimed by one atomic UPDATE before sending, so two
// concurrent ticks can never send the same email. Delivery is at-most-once: a row found
// stuck in "sending" after its claim expired (the worker died mid-send) is marked
// "unknown" and NOT retried, because the SMTP server may already have accepted it.
import { MAX_SENDS_PER_RUN } from "@/config";
import type { EventInfo, GuestRun, Issue, OutboundKind, RunState } from "@/engine/types";
import type { Sql } from "@/db/client";
import * as Q from "@/db/queries";
import { GmailProvider } from "./gmail";
import type { MailProvider } from "./provider";
import { renderBody } from "./templates";
import { isSendingPaused } from "@/lib/flags";

let provider: MailProvider = new GmailProvider();

export const GUEST_MAIL_KINDS = ["invite", "reminder", "clarify", "got_reply", "seat_confirm", "waitlist"];

/** Sending pace: batches of 5 guest emails, 2s apart; ~200s of sending per call at most. */
export const PACE = { batch: 5, pauseMs: 2000, budgetMs: 200_000 };

/** Tests swap in a fake provider. */
export function setMailProvider(p: MailProvider) {
  provider = p;
}
export function mailProvider(): MailProvider {
  return provider;
}

export interface DeliverSummary {
  run_id: string;
  sent: number;
  failed: number;
  retry: number;
  capped: number;
  unknown: number;
  paused?: boolean;
  /** Left queued for the next tick because this call's time budget ran out. */
  deferred?: number;
  skipped?: string;
}

type OutboxRow = {
  id: number;
  run_id: string;
  key: string;
  kind: OutboundKind;
  guest_id: string | null;
  to_addr: string;
  subject: string;
  attempts: number;
};

export function messageIdFor(runId: string, key: string): string {
  return `<${key.replace(/[^A-Za-z0-9._-]/g, ".")}.${runId}@rsvp.basil-brass>`;
}

function eventOf(run: Q.RunRow): EventInfo {
  return (
    run.state?.event ?? {
      event_id: run.event_id ?? "",
      event_name: run.event_name ?? "",
      venue_capacity: run.venue_capacity ?? 0,
      host_email: run.host_email ?? "",
      reminder_gap_minutes: run.reminder_gap_minutes ?? 0,
      rsvp_window_minutes: run.rsvp_window_minutes ?? 0,
    }
  );
}

async function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([p, new Promise<T>((_, rej) => (timer = setTimeout(() => rej(new Error(`send timed out after ${ms}ms`)), ms)))]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export async function deliverRun(
  sql: Sql,
  runId: string,
  opts: { limit?: number; batchSize?: number; pauseMs?: number; budgetMs?: number } = {},
): Promise<DeliverSummary> {
  const s: DeliverSummary = { run_id: runId, sent: 0, failed: 0, retry: 0, capped: 0, unknown: 0 };

  // At-most-once: rows abandoned mid-send are never retried.
  const stale = (await sql.query(
    `UPDATE outbox SET status = 'unknown', error = 'worker stopped mid-send; outcome unknown, not retried to avoid a duplicate'
     WHERE run_id = $1 AND status = 'sending' AND claimed_until < now() RETURNING id`,
    [runId],
  )) as unknown[];
  s.unknown = stale.length;

  if (!provider.configured()) return { ...s, skipped: "mail provider not configured" };
  if (await isSendingPaused(sql)) return { ...s, skipped: "sending paused" };

  const pending = (await sql.query(
    `SELECT id, run_id, key, kind, guest_id, to_addr, subject, attempts FROM outbox
     WHERE run_id = $1 AND status = 'pending'
     ORDER BY CASE WHEN kind IN ('final', 'escalation', 'reject') THEN 0 ELSE 1 END, created_at ASC, id ASC LIMIT $2`,
    [runId, opts.limit ?? 200],
  )) as OutboxRow[];
  if (pending.length === 0) return s;

  const run = await Q.getRun(sql, runId);
  if (!run) return { ...s, skipped: "run missing" };
  const state: RunState | null = run.state;
  const guests = new Map<string, GuestRun>((state?.guests ?? []).map((g) => [g.guest_id, g]));
  const tokens = await Q.getGuestTokens(sql, runId);
  const inboundDomain = process.env.RESEND_INBOUND_DOMAIN;
  const event = eventOf(run);
  const errors = ((run.validation?.errors as Issue[] | undefined) ?? []) as Issue[];

  const work = async (row: OutboxRow) => {
    // Kill switch, checked before every claim: a pause mid-batch stops the very next send.
    if (await isSendingPaused(sql)) {
      s.paused = true;
      return;
    }
    // Claim. The WHERE clause is the idempotency guard (and refuses guest mail for an aborted
    // run); the trigger forbids guest mail for INVALID runs; the per-run cap bounds the blast
    // radius of any single upload.
    const claimed = (await sql.query(
      `UPDATE outbox SET status = 'sending', claimed_until = now() + interval '2 minutes', attempts = attempts + 1
       WHERE id = $1 AND status = 'pending'
         AND NOT (kind = ANY($2::text[]) AND EXISTS (SELECT 1 FROM runs r WHERE r.id = outbox.run_id AND r.guest_mail_aborted))
       RETURNING id`,
      [row.id, GUEST_MAIL_KINDS],
    )) as unknown[];
    if (claimed.length === 0) return;

    const capRows = (await sql.query(
      `UPDATE runs SET sends_count = sends_count + 1 WHERE id = $1 AND sends_count < $2 RETURNING sends_count`,
      [runId, MAX_SENDS_PER_RUN],
    )) as unknown[];
    if (capRows.length === 0) {
      await sql.query(`UPDATE outbox SET status = 'capped', error = 'per-run send cap reached' WHERE id = $1`, [row.id]);
      s.capped++;
      return;
    }

    const guest = row.guest_id ? guests.get(row.guest_id) ?? null : null;
    const body = renderBody({
      kind: row.kind,
      event,
      closesAt: state?.closes_at ?? Date.now(),
      guest: row.kind === "escalation" ? null : guest,
      vip: row.kind === "escalation" ? guest : null,
      report: run.final_report ?? undefined,
      errors,
      reminderNumber: row.kind === "reminder" ? Number(row.key.split(":").pop()) : undefined,
    });
    const token = row.guest_id ? tokens.get(row.guest_id) : undefined;
    const isGuestMail = !["final", "escalation", "reject"].includes(row.kind);
    const messageId = messageIdFor(runId, row.key);
    try {
      await withTimeout(
        provider.send({
          to: row.to_addr,
          subject: row.subject,
          text: body,
          replyTo: isGuestMail && token && inboundDomain ? `${token}@${inboundDomain}` : null,
          listUnsubscribe: isGuestMail && token && inboundDomain ? `<mailto:${token}@${inboundDomain}?subject=STOP&body=STOP>` : null,
          messageId,
        }),
        25_000,
      );
      await sql.query(`UPDATE outbox SET status = 'sent', sent_at = now(), provider_msg_id = $2, body = $3, error = NULL WHERE id = $1`, [row.id, messageId, body]);
      s.sent++;
    } catch (e) {
      const msg = (e as Error)?.message?.slice(0, 300) ?? "send failed";
      const retry = row.attempts + 1 < 3;
      await sql.query(`UPDATE outbox SET status = $2, error = $3, claimed_until = NULL, body = $4 WHERE id = $1`, [row.id, retry ? "pending" : "failed", msg, body]);
      await sql.query(`UPDATE runs SET sends_count = GREATEST(sends_count - 1, 0) WHERE id = $1`, [runId]);
      await Q.qLog(sql, runId, [{ level: retry ? "warn" : "error", message: `Send ${retry ? "will retry" : "failed"}: ${row.kind} → ${row.to_addr}`, meta: { error: msg, key: row.key } }]);
      if (retry) s.retry++;
      else s.failed++;
    }
  };

  // Small concurrency; one guest failing never aborts the batch.
  // Deliverability: a fresh account firing dozens of messages at once to unknown recipients
  // is what gets throttled or spam-foldered. Host emails go first; guest emails go out one at
  // a time in batches of PACE.batch with a pause between batches, over one SMTP connection.
  // Anything not sent within the time budget stays queued for the next tick.
  const started = Date.now();
  const batch = Math.max(1, opts.batchSize ?? PACE.batch);
  const pause = opts.pauseMs ?? PACE.pauseMs;
  const budgetMs = opts.budgetMs ?? PACE.budgetMs;
  let sinceLastPause = 0;
  for (const r of pending) {
    if (Date.now() - started > budgetMs) {
      s.deferred = (s.deferred ?? 0) + 1;
      continue;
    }
    if (GUEST_MAIL_KINDS.includes(r.kind) && sinceLastPause >= batch) {
      await new Promise((res) => setTimeout(res, pause));
      sinceLastPause = 0;
    }
    await work(r).catch((e) => console.error("[deliver] row", r.id, e));
    if (GUEST_MAIL_KINDS.includes(r.kind)) sinceLastPause++;
  }
  if (s.sent + s.failed > 0) {
    await Q.qLog(sql, runId, [{ level: "info", message: `Delivered ${s.sent} email(s)${s.failed ? `, ${s.failed} failed` : ""}${s.retry ? `, ${s.retry} to retry` : ""}` }]);
  }
  return s;
}

export async function runsWithPendingOutbox(sql: Sql, limit = 25): Promise<string[]> {
  const rows = (await sql.query(
    `SELECT run_id FROM outbox WHERE status IN ('pending', 'sending') GROUP BY run_id ORDER BY min(created_at) LIMIT $1`,
    [limit],
  )) as { run_id: string }[];
  return rows.map((r) => r.run_id);
}
