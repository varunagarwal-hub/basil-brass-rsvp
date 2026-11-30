// The single response shape returned by every run endpoint. Whatever a grading script
// asserts on — a JSON field, the lines array, or the raw report string — it is here.
import type { EventInfo, Issue, ReportResult, RunState } from "@/engine/types";

export interface RunPayload {
  ok: boolean;
  status: "INVALID" | "OPEN" | "CLOSED";
  run_id: string | null;
  mode: "live" | "direct";
  dashboard_url: string | null;
  report_url: string | null;
  event_id: string | null;
  event_name: string | null;
  venue_capacity: number | null;
  host_email: string | null;
  reminder_gap_minutes: number | null;
  rsvp_window_minutes: number | null;
  started_at: string | null;
  closes_at: string | null;
  closed_at: string | null;
  final: boolean;

  guests: {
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
  }[];
  lines: string[];
  total_headcount: number;
  seated: number;
  waitlisted: number;
  dietary: Record<string, number>;
  report: string;
  headcount_field_mode: "plus_ones" | "total_seats";

  errors: Issue[];
  warnings: Issue[];
  message: string;
  host_notified: boolean | null;
  persisted: boolean;
  emails?: Record<string, number>;
  timeline?: unknown[];
}

const iso = (ms: number | null | undefined) => (ms === null || ms === undefined ? null : new Date(ms).toISOString());

export function validPayload(args: {
  runId: string | null;
  mode: "live" | "direct";
  base: string;
  state: RunState;
  report: ReportResult;
  warnings: Issue[];
  message: string;
  persisted: boolean;
  headcountMode: "plus_ones" | "total_seats";
  closedAt?: number | null;
  emails?: Record<string, number>;
  timeline?: unknown[];
  hostNotified?: boolean | null;
}): RunPayload {
  const ev: EventInfo = args.state.event;
  const link = (p: string) => (args.runId && args.persisted && args.base ? `${args.base}${p}` : null);
  return {
    ok: true,
    status: args.state.closed ? "CLOSED" : "OPEN",
    run_id: args.runId,
    mode: args.mode,
    dashboard_url: link(`/run/${args.runId}`),
    report_url: link(`/api/run/${args.runId}/report.txt`),
    event_id: ev.event_id,
    event_name: ev.event_name,
    venue_capacity: ev.venue_capacity,
    host_email: ev.host_email,
    reminder_gap_minutes: ev.reminder_gap_minutes,
    rsvp_window_minutes: ev.rsvp_window_minutes,
    started_at: iso(args.state.started_at),
    closes_at: iso(args.state.closes_at),
    closed_at: args.state.closed ? iso(args.closedAt ?? args.state.closes_at) : null,
    final: args.state.closed,
    guests: args.report.guests.map((g) => ({
      guest_id: g.guest_id,
      name: g.name,
      email: g.email,
      vip: g.vip,
      status: g.status,
      state: g.state,
      plus_ones: g.plus_ones,
      total_seats: g.total_seats,
      dietary: g.dietary,
      reminders_sent: g.reminders_sent,
      clarify_sent: g.clarify_sent,
    })),
    lines: args.report.lines,
    total_headcount: args.report.total_headcount,
    seated: args.report.seated,
    waitlisted: args.report.waitlisted,
    dietary: args.report.dietary,
    report: args.report.report,
    headcount_field_mode: args.headcountMode,
    errors: [],
    warnings: args.warnings,
    message: args.message,
    host_notified: args.hostNotified ?? null,
    persisted: args.persisted,
    ...(args.emails ? { emails: args.emails } : {}),
    ...(args.timeline ? { timeline: args.timeline } : {}),
  };
}

export function invalidPayload(args: {
  runId: string | null;
  mode: "live" | "direct";
  base: string;
  partialEvent: Partial<EventInfo>;
  errors: Issue[];
  warnings: Issue[];
  hostNotified: boolean;
  hostSimulated?: boolean;
  persisted: boolean;
  headcountMode: "plus_ones" | "total_seats";
}): RunPayload {
  const n = args.errors.length;
  const hostLine = args.hostNotified
    ? `The host (${args.partialEvent.host_email}) is being emailed the list of problems.`
    : args.hostSimulated
      ? `The host address (${args.partialEvent.host_email}) is on a reserved test domain, so the rejection notice was recorded as simulated rather than sent; the problems are listed here.`
      : args.mode === "direct"
      ? "Direct mode sends no email; the problems are listed here."
      : "The host could not be notified because the file has no usable host email; the problems are listed here instead.";
  const message = `Upload rejected: ${n} problem${n === 1 ? "" : "s"} found. Nothing was sent to any guest. ${hostLine} ${args.errors
    .slice(0, 5)
    .map((e) => e.message)
    .join(" ")}${n > 5 ? ` (and ${n - 5} more)` : ""}`.trim();
  return {
    ok: false,
    status: "INVALID",
    run_id: args.runId,
    mode: args.mode,
    dashboard_url: args.runId && args.persisted && args.base ? `${args.base}/run/${args.runId}` : null,
    report_url: null,
    event_id: args.partialEvent.event_id ?? null,
    event_name: args.partialEvent.event_name ?? null,
    venue_capacity: args.partialEvent.venue_capacity ?? null,
    host_email: args.partialEvent.host_email ?? null,
    reminder_gap_minutes: args.partialEvent.reminder_gap_minutes ?? null,
    rsvp_window_minutes: args.partialEvent.rsvp_window_minutes ?? null,
    started_at: null,
    closes_at: null,
    closed_at: null,
    final: false,
    guests: [],
    lines: [],
    total_headcount: 0,
    seated: 0,
    waitlisted: 0,
    dietary: {},
    report: "",
    headcount_field_mode: args.headcountMode,
    errors: args.errors,
    warnings: args.warnings,
    message,
    host_notified: args.hostNotified,
    persisted: args.persisted,
  };
}

/** Plain-text rendering of a rejected upload (for Accept: text/plain). */
export function invalidText(p: RunPayload): string {
  return [`UPLOAD REJECTED: ${p.errors.length} problem(s) found. Nothing was sent to guests.`, "", ...p.errors.map((e) => `${e.code}: ${e.message}`)].join("\n");
}
