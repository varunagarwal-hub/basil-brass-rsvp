// Run orchestration: the glue between transports, the pure engine, the classification
// stage and persistence. Email delivery (block D) drains the outbox this module fills.
import { customAlphabet } from "nanoid";
import { HEADCOUNT_FIELD_MODE } from "@/config";
import { applySendBudget, sendBudget } from "./budget";
import { gmailImap } from "@/email/gmail-imap";
import { isReservedAddress } from "@/engine/address";
import { applyReply, planOutreach, startRun } from "@/engine/lifecycle";
import { parseWorkbook } from "@/engine/parse";
import { buildReport, closeRun, labelFor, computeSeating } from "@/engine/report";
import { simulate, type SimReply } from "@/engine/simulate";
import { subjectFor } from "@/engine/subjects";
import type { Classification, Issue, Outbound, RunState, ValidInput } from "@/engine/types";
import { validate } from "@/engine/validate";
import { classifyReply, cleanReply } from "@/ai/classify";
import { db, type Sql } from "@/db/client";
import * as Q from "@/db/queries";
import type { ExtractedInput } from "./input";
import { invalidPayload, validPayload, type RunPayload } from "./payload";

type InboxPoller = (sql: Sql, opts: { force?: boolean }) => Promise<unknown>;
let inboxPoller: InboxPoller = (sql, opts) => gmailImap.poll(sql, { ...opts, budgetMs: 25_000 });
/** Tests swap in a fake inbox. */
export function setInboxPoller(p: InboxPoller) {
  inboxPoller = p;
}

const GUEST_KINDS = new Set(["invite", "reminder", "clarify", "got_reply", "seat_confirm", "waitlist"]);

export const newRunId = customAlphabet("23456789abcdefghjkmnpqrstuvwxyz", 10);
const newToken = customAlphabet("0123456789abcdefghijklmnopqrstuvwxyz", 14);


export interface CreateResult {
  status: number;
  payload: RunPayload;
  /** Set when there is outbox work to deliver after responding. */
  deliverRunId: string | null;
}

/** Decide the initial outbox status. Reserved-domain recipients are never really emailed. */
export function initialStatus(mode: "live" | "direct", to: string): { status: Q.OutboxStatus; reason: string | null } {
  if (mode === "direct") return { status: "simulated", reason: "direct_mode" };
  if (isReservedAddress(to)) return { status: "simulated", reason: "reserved_domain" };
  return { status: "pending", reason: null };
}

function toOutboxRows(mode: "live" | "direct", obs: Outbound[], at?: number): Q.OutboxInsert[] {
  return obs.map((o) => {
    const s = initialStatus(mode, o.to);
    return { key: o.key, kind: o.kind, guest_id: o.guest_id, to_addr: o.to, subject: o.subject, body: null, status: s.status, simulated_reason: s.reason, created_at: at };
  });
}

function labelsOf(state: RunState): Map<string, string> {
  const seated = computeSeating(state);
  return new Map(state.guests.map((g) => [g.guest_id, labelFor(g, seated)]));
}

function countEmails(rows: { status: string; kind?: string }[]): Record<string, number> {
  const out: Record<string, number> = {};
  for (const r of rows) out[r.status] = (out[r.status] ?? 0) + 1;
  return out;
}

async function safeDb(): Promise<{ sql: Sql | null; problem: Issue | null }> {
  try {
    const sql = await db();
    if (!sql) return { sql: null, problem: { code: "DB_UNAVAILABLE", severity: "warning", message: "No database is configured; this run was computed but not saved." } };
    return { sql, problem: null };
  } catch (e) {
    console.error("[db] unavailable", e);
    return { sql: null, problem: { code: "DB_UNAVAILABLE", severity: "warning", message: "The database could not be reached; this run was computed but not saved." } };
  }
}

// ---------------------------------------------------------------------------
// Create

export async function createRun(input: ExtractedInput, ctx: { base: string; client: string; now: number }): Promise<CreateResult> {
  const now = ctx.now;
  const mode0 = input.mode;

  // Transport-level failure (no file, bad URL).
  if (input.error) {
    return rejected({ runId: null, mode: mode0 ?? "live", errors: [input.error], warnings: [], partial: {}, base: ctx.base, sqlInfo: null, fileHash: null, fileName: input.fileName, client: ctx.client, now });
  }

  const parsed = parseWorkbook(input.bytes);
  if (!parsed.ok) {
    return rejected({ runId: null, mode: mode0 ?? "live", errors: [parsed.error], warnings: [], partial: {}, base: ctx.base, sqlInfo: null, fileHash: null, fileName: input.fileName, client: ctx.client, now });
  }

  const v = validate(parsed.workbook);
  const fileHash = input.bytes ? (await import("./http")).sha256(input.bytes) : null;

  // Inline replies: JSON body replies win over a Replies sheet.
  const replyRows = input.replies ?? v.replies;
  const warnings = [...v.warnings];
  if (input.replies) {
    const ids = new Map(v.partial_guests.map((g) => [g.guest_id.toLowerCase(), g.guest_id]));
    for (const r of input.replies) {
      const canon = ids.get(r.guest_id.toLowerCase());
      if (!canon) warnings.push({ code: "REPLY_UNKNOWN_GUEST", severity: "warning", value: r.guest_id, message: `A reply references unknown guest "${r.guest_id}" and was ignored.` });
      else r.guest_id = canon;
    }
  }
  const hasReplies = (input.replies?.length ?? 0) > 0 || v.replies.length > 0;
  const mode: "live" | "direct" = mode0 ?? (hasReplies ? "direct" : "live");
  if (mode === "live" && hasReplies) {
    warnings.push({ code: "REPLIES_IGNORED_IN_LIVE_MODE", severity: "warning", message: "Inline replies are only used in direct mode; this live run waits for real email replies." });
  }

  const runId = newRunId();
  if (!v.ok || !v.input) {
    const { sql, problem } = await safeDb();
    return rejected({ runId, mode, errors: v.errors, warnings: problem ? [...warnings, problem] : warnings, partial: v.partial_event, base: ctx.base, sqlInfo: sql, fileHash, fileName: input.fileName, client: ctx.client, now });
  }

  if (mode === "direct") {
    const known = new Set(v.input.guests.map((g) => g.guest_id));
    const rows = replyRows.filter((r) => known.has(r.guest_id));
    return createDirect(v.input, rows, warnings, { runId, base: ctx.base, client: ctx.client, now, fileHash, fileName: input.fileName });
  }
  return createLive(v.input, warnings, { runId, base: ctx.base, client: ctx.client, now, fileHash, fileName: input.fileName });
}

async function rejected(a: {
  runId: string | null;
  mode: "live" | "direct";
  errors: Issue[];
  warnings: Issue[];
  partial: Partial<RunState["event"]>;
  base: string;
  sqlInfo: Sql | null;
  fileHash: string | null;
  fileName: string | null;
  client: string;
  now: number;
}): Promise<CreateResult> {
  const hostUsable = !!a.partial.host_email;
  let persisted = false;
  let hostNotified = false;
  let hostSimulated = false;
  let deliverRunId: string | null = null;
  if (a.sqlInfo && a.runId) {
    try {
      const sendReject = a.mode === "live" && hostUsable;
      const status = sendReject ? initialStatus("live", a.partial.host_email as string) : null;
      const rejectSubject = subjectFor("reject", a.partial.event_id, a.partial.event_name);
      await Q.atomically(a.sqlInfo, [
        Q.qInsertRun(a.sqlInfo, {
          id: a.runId,
          mode: a.mode,
          status: "INVALID",
          event: a.partial,
          file_hash: a.fileHash,
          file_name: a.fileName,
          validation: { errors: a.errors, warnings: a.warnings },
          state: null,
          started_at: a.now,
          closes_at: null,
          closed_at: null,
          final_report: null,
          client_hash: a.client,
        }),
        sendReject && status
          ? Q.qInsertOutbox(a.sqlInfo, a.runId, [
              { key: "reject:host:0", kind: "reject", guest_id: null, to_addr: a.partial.host_email as string, subject: rejectSubject, body: null, status: status.status, simulated_reason: status.reason },
            ])
          : null,
        Q.qLog(a.sqlInfo, a.runId, [{ level: "warn", message: `Upload rejected with ${a.errors.length} error(s)`, meta: { codes: a.errors.map((e) => e.code) } }]),
      ]);
      persisted = true;
      hostNotified = sendReject && status?.status === "pending";
      hostSimulated = sendReject && status?.status === "simulated";
      if (hostNotified) deliverRunId = a.runId;
    } catch (e) {
      console.error("[createRun] could not persist rejected run", e);
    }
  }
  const payload = invalidPayload({
    runId: persisted ? a.runId : null,
    mode: a.mode,
    base: a.base,
    partialEvent: a.partial,
    errors: a.errors,
    warnings: a.warnings,
    hostNotified,
    hostSimulated,
    persisted,
    headcountMode: HEADCOUNT_FIELD_MODE,
  });
  return { status: 400, payload, deliverRunId };
}

interface Ctx {
  runId: string;
  base: string;
  client: string;
  now: number;
  fileHash: string | null;
  fileName: string | null;
}

async function createLive(input: ValidInput, warnings: Issue[], ctx: Ctx): Promise<CreateResult> {
  const started = startRun(input, ctx.now);
  const { state, outbound } = planOutreach(started, ctx.now);
  const report = buildReport(state, HEADCOUNT_FIELD_MODE);
  let outRows = toOutboxRows("live", outbound);
  const simulatedCount = outRows.filter((r) => r.status === "simulated").length;

  const { sql, problem } = await safeDb();
  const allWarnings = problem ? [...warnings, problem] : [...warnings];
  let throttledCount = 0;
  if (sql && outRows.some((r) => r.status === "pending")) {
    // Throttle the sending, never the run: the upload always succeeds with the full report.
    const used = await Q.guestSendsUsed(sql, ctx.client).catch(() => ({ clientHour: 0, clientDay: 0, globalDay: 0 }));
    const b = applySendBudget(outRows, used);
    outRows = b.rows;
    throttledCount = b.throttled;
  }
  const realRecipients = outRows.filter((r) => r.status === "pending").length;
  if (throttledCount > 0) {
    allWarnings.push({
      code: "SEND_BUDGET_THROTTLED",
      severity: "warning",
      message: `${throttledCount} invitation(s) exceeded the send budget (${sendBudget().perClientPerHour}/hour, ${sendBudget().perClientPerDay}/day per client) and were recorded as throttled instead of sent. The run and its report are unaffected.`,
    });
  }
  if (simulatedCount > 0) {
    allWarnings.push({
      code: "RESERVED_RECIPIENTS_SIMULATED",
      severity: "warning",
      message: `${simulatedCount} recipient address${simulatedCount === 1 ? " is" : "es are"} on reserved test domains (example.com, .test, …); those emails are recorded as simulated, never sent.`,
    });
  }

  let persisted = false;
  if (sql) {
    try {
      const tokens = new Map(state.guests.map((g) => [g.guest_id, `r${newToken()}`]));
      await Q.atomically(sql, [
        Q.qInsertRun(sql, {
          id: ctx.runId,
          mode: "live",
          status: "OPEN",
          event: state.event,
          file_hash: ctx.fileHash,
          file_name: ctx.fileName,
          validation: { errors: [], warnings: allWarnings },
          state,
          started_at: state.started_at,
          closes_at: state.closes_at,
          closed_at: null,
          final_report: null,
          client_hash: ctx.client,
        }),
        Q.qUpsertGuests(sql, ctx.runId, state.guests, labelsOf(state)),
        Q.qSetReplyTokens(sql, ctx.runId, tokens),
        Q.qInsertOutbox(sql, ctx.runId, outRows),
        Q.qLog(sql, ctx.runId, [
          { level: "info", message: `Run started: ${state.guests.length} guests, window ${state.event.rsvp_window_minutes} min, capacity ${state.event.venue_capacity}` },
          { level: "info", message: `Queued ${outRows.length} invite(s): ${realRecipients} to send, ${simulatedCount} simulated (reserved domain), ${throttledCount} throttled (send budget)` },
        ]),
      ]);
      persisted = true;
    } catch (e) {
      console.error("[createLive] persist failed", e);
      allWarnings.push({ code: "DB_UNAVAILABLE", severity: "warning", message: "The run could not be saved; no email will be sent for it." });
    }
  }

  const message = persisted
    ? `Run started. ${state.guests.length} invitation(s) queued (${realRecipients} to send, ${simulatedCount} simulated, ${throttledCount} throttled). The RSVP window closes at ${new Date(state.closes_at).toISOString()}; the host then receives the final headcount.`
    : "The file is valid and the report below reflects it, but the run could not be saved, so no email will be sent.";
  const payload = validPayload({
    runId: persisted ? ctx.runId : null,
    mode: "live",
    base: ctx.base,
    state,
    report,
    warnings: allWarnings,
    message,
    persisted,
    headcountMode: HEADCOUNT_FIELD_MODE,
    emails: countEmails(outRows),
  });
  return { status: 200, payload, deliverRunId: persisted && realRecipients > 0 ? ctx.runId : null };
}

async function createDirect(input: ValidInput, replies: { guest_id: string; reply_text: string; delay_minutes: number | null }[], warnings: Issue[], ctx: Ctx): Promise<CreateResult> {
  // Classification stage: runs once; its output is persisted and fed to the engine.
  const classified: Classification[] = [];
  for (let i = 0; i < replies.length; i += 5) {
    const batch = await Promise.all(replies.slice(i, i + 5).map((r) => classifyReply(r.reply_text)));
    classified.push(...batch);
  }
  const simReplies: SimReply[] = replies.map((r, i) => ({ guest_id: r.guest_id, text: r.reply_text, classification: classified[i], delay_minutes: r.delay_minutes }));
  const sim = simulate(input, simReplies, ctx.now, HEADCOUNT_FIELD_MODE);

  const timeline = sim.timeline.map((t) => ({
    minute: t.minute,
    at: new Date(t.at).toISOString(),
    direction: t.type,
    guest_id: t.guest_id,
    ...(t.type === "out" ? { kind: t.kind, to: t.to, subject: t.subject } : { text: t.text, intent: t.intent, outcome: t.outcome }),
  }));

  const { sql, problem } = await safeDb();
  const allWarnings = problem ? [...warnings, problem] : [...warnings];
  let persisted = false;
  if (sql) {
    try {
      const outRows: Q.OutboxInsert[] = [];
      for (const t of sim.timeline) {
        if (t.type !== "out" || !t.kind || !t.key) continue;
        outRows.push({ key: t.key, kind: t.kind, guest_id: t.guest_id, to_addr: t.to as string, subject: t.subject as string, body: null, status: "simulated", simulated_reason: "direct_mode", created_at: t.at });
      }
      const inRows: Q.InboundInsert[] = [];
      let k = 0;
      for (const t of sim.timeline) {
        if (t.type !== "in") continue;
        const idx = simReplies.findIndex((r, i) => i >= k && r.guest_id === t.guest_id && r.text === t.text);
        const cls = idx >= 0 ? simReplies[idx].classification : null;
        if (idx >= 0) k = idx + 1;
        inRows.push({
          provider_msg_id: `direct:${ctx.runId}:${inRows.length}`,
          run_id: ctx.runId,
          guest_id: t.guest_id,
          source: "direct",
          from_addr: null,
          to_addr: null,
          subject: null,
          body: t.text ?? null,
          cleaned: t.text ? cleanReply(t.text) : null,
          match_method: "direct",
          classification: cls,
          outcome: t.outcome ?? null,
          received_at: t.at,
          processed_at: t.at,
        });
      }
      const tokens = new Map(sim.state.guests.map((g) => [g.guest_id, `r${newToken()}`]));
      await Q.atomically(sql, [
        Q.qInsertRun(sql, {
          id: ctx.runId,
          mode: "direct",
          status: "CLOSED",
          event: sim.state.event,
          file_hash: ctx.fileHash,
          file_name: ctx.fileName,
          validation: { errors: [], warnings: allWarnings },
          state: sim.state,
          started_at: sim.state.started_at,
          closes_at: sim.state.closes_at,
          closed_at: sim.state.closes_at,
          final_report: sim.report.report,
          client_hash: ctx.client,
        }),
        Q.qUpsertGuests(sql, ctx.runId, sim.state.guests, labelsOf(sim.state)),
        Q.qSetReplyTokens(sql, ctx.runId, tokens),
        Q.qInsertOutbox(sql, ctx.runId, outRows),
        Q.qInsertInbound(sql, inRows),
        Q.qLog(sql, ctx.runId, [{ level: "info", message: `Direct-mode run: ${replies.length} inline replies on a virtual ${sim.state.event.rsvp_window_minutes}-minute clock; ${outRows.length} emails simulated` }]),
      ]);
      persisted = true;
    } catch (e) {
      console.error("[createDirect] persist failed", e);
      allWarnings.push({ code: "DB_UNAVAILABLE", severity: "warning", message: "The run was computed but could not be saved." });
    }
  }

  const payload = validPayload({
    runId: persisted ? ctx.runId : null,
    mode: "direct",
    base: ctx.base,
    state: sim.state,
    report: sim.report,
    warnings: allWarnings,
    message: `Direct mode: the full ${sim.state.event.rsvp_window_minutes}-minute lifecycle ran in-request with ${replies.length} inline replies. No email was sent; ${sim.outbound.length} emails were simulated. This is the final report.`,
    persisted,
    headcountMode: HEADCOUNT_FIELD_MODE,
    closedAt: sim.state.closes_at,
    emails: { simulated: sim.outbound.length },
    timeline,
    hostNotified: false,
  });
  return { status: 200, payload, deliverRunId: null };
}

// ---------------------------------------------------------------------------
// Process (the per-run tick): ingest replies, chase, close. Idempotent; one worker at a
// time per run via the lease.

/**
 * Privacy: at the end of a run, drop stored inbound messages that turned out not to be RSVPs
 * (sent before the run began, pure out-of-office, or unclear with no RSVP signal after the
 * guest had already answered). Real replies — anything that changed or confirmed state, or
 * triggered a clarification — are kept for the decision trail.
 */
export async function purgeNonRsvpInbound(sql: Sql, runId: string): Promise<number> {
  const rows = (await sql.query(
    `DELETE FROM inbound
     WHERE run_id = $1 AND source = 'email' AND (
       outcome IN ('ignored_before_start', 'ignored_auto_reply', 'unmatched')
       OR (outcome = 'ignored_unclear_kept_answer'
           AND COALESCE(classification->>'intent', 'UNCLEAR') = 'UNCLEAR'
           AND COALESCE(jsonb_typeof(classification->'plus_ones'), 'null') = 'null'
           AND (COALESCE(jsonb_typeof(classification->'dietary'), 'null') = 'null' OR classification->'dietary' = '{}'::jsonb))
     )
     RETURNING id`,
    [runId],
  )) as unknown[];
  return rows.length;
}

export interface ProcessSummary {
  run_id: string;
  skipped?: string;
  /** The forced inbox poll taken just before a close. */
  inbox_poll?: unknown;
  /** How many times a close was redone because a reply landed mid-close. */
  close_retries?: number;
  replies_applied: number;
  queued: Record<string, number>;
  closed: boolean;
}

export async function processRun(
  sql: Sql,
  runId: string,
  now: number,
  owner: string,
  opts: { forceClose?: boolean; waitForLeaseMs?: number; __beforeCommit?: () => Promise<void> } = {},
): Promise<ProcessSummary> {
  const summary: ProcessSummary = { run_id: runId, replies_applied: 0, queued: {}, closed: false };
  // Processing a run takes a second or two; 45s bounds how long a crashed worker can block it.
  let claimed = await Q.claimLease(sql, runId, owner, 45);
  const deadline = Date.now() + (opts.waitForLeaseMs ?? 0);
  while (!claimed && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 600));
    claimed = await Q.claimLease(sql, runId, owner, 45);
  }
  if (!claimed) return { ...summary, skipped: "leased" };
  try {
    // The close is retried (at most 3 times) if a reply lands between reading the pending
    // replies and committing the close: see CLOSE_GUARD below.
    for (let attempt = 1; ; attempt++) {
    const run = await Q.getRun(sql, runId);
    if (!run || run.status !== "OPEN" || run.mode !== "live" || !run.state) return { ...summary, skipped: run ? `status ${run.status}` : "missing" };
    let state = run.state;
    let forced = false;
    if (opts.forceClose && !state.closed && now < state.closes_at) {
      // Test harness: pull the window shut now. Replies already received still count.
      state = { ...state, closes_at: now };
      forced = true;
    }
    const closing = !state.closed && now >= state.closes_at;
    if (closing && attempt === 1) {
      // Never close on stale inbox state: pull Gmail now, ignoring the 45 s throttle.
      const polled = await inboxPoller(sql, { force: true }).catch((e: Error) => ({ error: e.message }));
      summary.inbox_poll = polled;
    }
    const outbound: { o: Outbound; at: number }[] = [];
    const inboundMarks: ReturnType<typeof Q.qMarkInboundProcessed>[] = [];
    const logs: Q.LogInsert[] = [];

    // 1. Ingest
    for (const p of await Q.listPendingInbound(sql, runId)) {
      const id = Number(p.id);
      const receivedAt = new Date(p.received_at as string).getTime();
      let cls = (p.classification as Classification | null) ?? null;
      if (!cls) cls = await classifyReply(String(p.body ?? ""));
      if (!p.guest_id) {
        inboundMarks.push(Q.qMarkInboundProcessed(sql, id, "unmatched", cls));
        continue;
      }
      const res = applyReply(state, String(p.guest_id), cls, receivedAt);
      state = res.state;
      for (const o of res.outbound) outbound.push({ o, at: receivedAt });
      inboundMarks.push(Q.qMarkInboundProcessed(sql, id, res.outcome, cls));
      logs.push({ level: "info", message: `Reply from ${p.guest_id}: ${cls.intent} (${cls.source}, ${cls.confidence}) → ${res.outcome}`, meta: { guest_id: p.guest_id, classification: cls } });
      summary.replies_applied++;
    }

    // 2. Chase
    const plan = planOutreach(state, now);
    state = plan.state;
    for (const o of plan.outbound) outbound.push({ o, at: now });

    // 3. Close
    let purgeOnClose = false;
    let finalReport: string | null = null;
    let closedAt: number | null = null;
    if (now >= state.closes_at && !state.closed) {
      const c = closeRun(state, HEADCOUNT_FIELD_MODE);
      state = c.state;
      finalReport = c.report.report;
      closedAt = now;
      for (const o of c.outbound) outbound.push({ o, at: now });
      logs.push({ level: "info", message: `Window closed: headcount ${c.report.total_headcount}, ${c.report.seated} seated, ${c.report.waitlisted} waitlisted` });
      purgeOnClose = true;
      summary.closed = true;
    }

    let rows = outbound.flatMap(({ o, at }) => toOutboxRows("live", [o], at));
    if (run.guest_mail_aborted) {
      // Guest emailing was aborted for this run: state still advances, guest mail is recorded
      // as cancelled. Host emails (final report, escalations) still go.
      rows = rows.map((r) => (GUEST_KINDS.has(r.kind) && r.status === "pending" ? { ...r, status: "cancelled" as const, simulated_reason: "run_aborted" } : r));
    }
    if (rows.some((r) => r.status === "pending")) {
      const used = await Q.guestSendsUsed(sql, run.client_hash).catch(() => ({ clientHour: 0, clientDay: 0, globalDay: 0 }));
      const b = applySendBudget(rows, used);
      rows = b.rows;
      if (b.throttled > 0) logs.push({ level: "warn", message: `${b.throttled} guest email(s) throttled by the send budget (recorded, not sent)` });
    }
    for (const r of rows) summary.queued[r.kind] = (summary.queued[r.kind] ?? 0) + 1;
    if (rows.length > 0) logs.push({ level: "info", message: `Queued ${rows.length} email(s)`, meta: summary.queued });

    if (forced) logs.unshift({ level: "warn", message: "Window force-closed from the test harness" });
    const changed = summary.replies_applied > 0 || rows.length > 0 || summary.closed || inboundMarks.length > 0 || forced;
    if (opts.__beforeCommit) await opts.__beforeCommit(); // tests: inject a mid-close reply
    if (changed) {
      try {
        await Q.atomically(sql, [
          // First statement: locks the run row. Inbound inserts take a FOR SHARE lock on the
          // same row, so from here until commit no reply for this run can be stored.
          Q.qUpdateRunState(sql, runId, run.version, { state, status: state.closed ? "CLOSED" : "OPEN", closed_at: closedAt, final_report: finalReport }),
          forced ? sql.query(`UPDATE runs SET closes_at = $2 WHERE id = $1`, [runId, new Date(state.closes_at).toISOString()]) : null,
          Q.qUpsertGuests(sql, runId, state.guests, labelsOf(state)),
          Q.qInsertOutbox(sql, runId, rows),
          ...inboundMarks,
          Q.qLog(sql, runId, logs),
          // CLOSE_GUARD, last: a reply stored after we listed the pending ones (but before we
          // took the lock) is still unprocessed here — abort the whole close and redo it.
          summary.closed ? Q.qCloseGuard(sql, runId) : null,
        ]);
      } catch (e) {
        if (summary.closed && /division by zero/i.test((e as Error).message) && attempt < 3) {
          Object.assign(summary, { replies_applied: 0, queued: {}, closed: false, close_retries: attempt });
          continue;
        }
        throw e;
      }
    }
    if (purgeOnClose) {
      const purged = await purgeNonRsvpInbound(sql, runId).catch(() => 0);
      if (purged > 0) await Promise.resolve(Q.qLog(sql, runId, [{ level: "info", message: `Purged ${purged} stored message(s) that carried no RSVP signal` }])).catch(() => undefined);
    }
    return summary;
    }
  } finally {
    await Q.releaseLease(sql, runId, owner).catch(() => undefined);
  }
}

// ---------------------------------------------------------------------------
// Read

export async function loadRunPayload(runId: string, base: string): Promise<{ status: number; payload: RunPayload | null; run: Q.RunRow | null }> {
  const { sql } = await safeDb();
  if (!sql) return { status: 503, payload: null, run: null };
  const run = await Q.getRun(sql, runId);
  if (!run) return { status: 404, payload: null, run: null };
  const validation = (run.validation ?? {}) as { errors?: Issue[]; warnings?: Issue[] };
  if (run.status === "INVALID" || !run.state) {
    const outbox = await Q.listOutbox(sql, runId);
    const payload = invalidPayload({
      runId,
      mode: run.mode,
      base,
      partialEvent: {
        event_id: run.event_id ?? undefined,
        event_name: run.event_name ?? undefined,
        host_email: run.host_email ?? undefined,
        venue_capacity: run.venue_capacity ?? undefined,
        reminder_gap_minutes: run.reminder_gap_minutes ?? undefined,
        rsvp_window_minutes: run.rsvp_window_minutes ?? undefined,
      },
      errors: validation.errors ?? [],
      warnings: validation.warnings ?? [],
      hostNotified: outbox.some((o) => o.kind === "reject" && o.status !== "simulated"),
      hostSimulated: outbox.some((o) => o.kind === "reject" && o.status === "simulated"),
      persisted: true,
      headcountMode: HEADCOUNT_FIELD_MODE,
    });
    return { status: 200, payload, run };
  }
  const state = run.state;
  const report = buildReport(state, HEADCOUNT_FIELD_MODE);
  const outbox = await Q.listOutbox(sql, runId);
  // Which mode did a closed run's emailed report use? Re-render both and match byte-for-byte,
  // so the dashboard labels an older run correctly after the default changed.
  // When both renderings are identical (nobody attending, or no plus-ones), the report is valid
  // in either mode, so it keeps the current default label.
  let reportMode: "plus_ones" | "total_seats" = HEADCOUNT_FIELD_MODE;
  if (run.final_report && run.final_report !== buildReport(state, HEADCOUNT_FIELD_MODE).report) {
    const other = HEADCOUNT_FIELD_MODE === "plus_ones" ? "total_seats" : "plus_ones";
    if (run.final_report === buildReport(state, other).report) reportMode = other;
  }
  const payload = validPayload({
    runId,
    mode: run.mode,
    base,
    state,
    // A closed run reports exactly what the host was emailed — even if the headcount-field
    // setting has changed since — so `report` and `lines` always agree.
    report: run.final_report ? { ...report, report: run.final_report, lines: run.final_report.split("\n\n")[0].split("\n") } : report,
    warnings: validation.warnings ?? [],
    message:
      run.status === "CLOSED"
        ? "The RSVP window has closed. This is the final report."
        : `The RSVP window is open until ${run.closes_at}. The report reflects replies so far (provisional seating).`,
    persisted: true,
    headcountMode: reportMode,
    closedAt: run.closed_at ? new Date(run.closed_at).getTime() : null,
    emails: countEmails(outbox as { status: string }[]),
  });
  return { status: 200, payload, run };
}
