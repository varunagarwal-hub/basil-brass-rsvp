// Dashboard data: the run payload plus email log, replies and run log. Shared by the
// /api/run/:id/activity endpoint and the server-rendered dashboard page.
import { db } from "@/db/client";
import * as Q from "@/db/queries";
import type { SeatExplanation } from "@/engine/allocate";
import { explainSeating, labelReason } from "@/engine/report";
import { getPauseState } from "./flags";
import { listOverrides, type OverrideRow } from "./override";
import type { RunPayload } from "./payload";
import { loadRunPayload } from "./runs";

const iso = (v: unknown) => (v ? new Date(v as string).toISOString() : null);

export interface ActivityGuest {
  guest_id: string;
  name: string;
  email: string;
  vip: boolean;
  status: string;
  state: string;
  plus_ones: number;
  total_seats: number;
  dietary: string[];
  reminders_sent: number;
  clarify_sent: boolean;
  opted_out: boolean;
  dietary_raw: string | null;
  confirmed_at: string | null;
  last_contacted: string | null;
  replies: number;
  label_reason: string;
  seat: SeatExplanation | null;
}

export interface ActivityOut {
  id: number;
  kind: string;
  guest_id: string | null;
  to: string;
  subject: string;
  status: string;
  reason: string | null;
  error: string | null;
  attempts: number;
  created_at: string | null;
  sent_at: string | null;
}

export interface ActivityIn {
  id: number;
  guest_id: string | null;
  source: string;
  from: string | null;
  subject: string | null;
  text: string | null;
  raw: string | null;
  match: string | null;
  classification: {
    intent: string;
    plus_ones: number | null;
    dietary: Record<string, number> | null;
    dietary_raw?: string | null;
    confidence: number;
    source: string;
    reason?: string;
    fallback_reason?: string;
    model?: string;
    gemini_intent?: string;
    gemini_confidence?: number;
  } | null;
  outcome: string | null;
  received_at: string | null;
}

export interface Activity {
  ok: true;
  now: string;
  run: RunPayload;
  guests: ActivityGuest[];
  outbox: ActivityOut[];
  inbound: ActivityIn[];
  logs: { level: string; message: string; at: string | null }[];
  system: { sending_paused: boolean; paused_at: string | null; paused_by: string | null };
  guest_mail_aborted: boolean;
  overrides: OverrideRow[];
}

export async function loadActivity(id: string, base: string): Promise<{ status: number; data: Activity | null; message?: string }> {
  const sql = await db().catch(() => null);
  if (!sql) return { status: 200, data: null, message: "Database unavailable." };
  const { payload, status, run } = await loadRunPayload(id, base);
  if (!payload || !run) return { status, data: null, message: `No run with id "${id}".` };

  const [outbox, inbound, logs, pause, overrides] = await Promise.all([
    Q.listOutbox(sql, id),
    Q.listInbound(sql, id),
    Q.listLogs(sql, id, 150),
    getPauseState(sql).catch(() => ({ paused: false, updated_at: null, updated_by: null })),
    listOverrides(sql, id).catch(() => [] as OverrideRow[]),
  ]);
  const extra = new Map((run.state?.guests ?? []).map((g) => [g.guest_id, g]));
  const seats = new Map(run.state ? explainSeating(run.state).map((e) => [e.guest_id, e]) : []);

  return {
    status: 200,
    data: {
      ok: true,
      now: new Date().toISOString(),
      run: payload,
      guests: payload.guests.map((g) => {
        const x = extra.get(g.guest_id);
        return {
          ...g,
          opted_out: x?.opted_out ?? false,
          dietary_raw: x?.dietary_raw ?? null,
          confirmed_at: x?.confirmed_at ? new Date(x.confirmed_at).toISOString() : null,
          last_contacted: x?.last_outbound_at ? new Date(x.last_outbound_at).toISOString() : null,
          replies: x?.reply_count ?? 0,
          label_reason: x ? labelReason(x) : "",
          seat: seats.get(g.guest_id) ?? null,
        };
      }),
      outbox: outbox.map((o) => ({
        id: Number(o.id),
        kind: String(o.kind),
        guest_id: (o.guest_id as string | null) ?? null,
        to: String(o.to_addr),
        subject: String(o.subject),
        status: String(o.status),
        reason: (o.simulated_reason as string | null) ?? null,
        error: (o.error as string | null) ?? null,
        attempts: Number(o.attempts ?? 0),
        created_at: iso(o.created_at),
        sent_at: iso(o.sent_at),
      })),
      inbound: inbound.map((i) => ({
        id: Number(i.id),
        guest_id: (i.guest_id as string | null) ?? null,
        source: String(i.source),
        from: (i.from_addr as string | null) ?? null,
        subject: (i.subject as string | null) ?? null,
        text: ((i.cleaned as string | null) ?? (i.body as string | null)) || null,
        raw: (i.body as string | null) ?? null,
        match: (i.match_method as string | null) ?? null,
        classification: (i.classification as ActivityIn["classification"]) ?? null,
        outcome: (i.outcome as string | null) ?? null,
        received_at: iso(i.received_at),
      })),
      logs: logs.map((l) => ({ level: String(l.level), message: String(l.message), at: iso(l.created_at) })),
      system: { sending_paused: pause.paused, paused_at: pause.updated_at, paused_by: pause.updated_by },
      guest_mail_aborted: Boolean(run.guest_mail_aborted),
      overrides,
    },
  };
}
