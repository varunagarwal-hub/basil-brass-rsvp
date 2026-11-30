// Direct mode: run the whole lifecycle on a virtual clock, with replies supplied inline.
// Uses exactly the same engine functions as the live email adapter; the only difference is
// where replies come from and how long they take to arrive.
import { HEADCOUNT_FIELD_MODE } from "../config";
import { applyReply, nextReminderAt, planOutreach, startRun, type ReplyOutcome } from "./lifecycle";
import { closeRun } from "./report";
import type { Classification, HeadcountMode, Outbound, ReportResult, RunState, ValidInput } from "./types";

const MINUTE = 60_000;

export interface SimReply {
  guest_id: string;
  text: string;
  classification: Classification;
  /** Minutes after the invite; null = immediately, in file order. */
  delay_minutes: number | null;
}

export interface TimelineEntry {
  at: number;
  minute: number;
  type: "out" | "in";
  guest_id: string | null;
  kind?: Outbound["kind"];
  to?: string;
  subject?: string;
  key?: string;
  text?: string;
  intent?: Classification["intent"];
  outcome?: ReplyOutcome;
}

export interface SimulationResult {
  state: RunState;
  report: ReportResult;
  timeline: TimelineEntry[];
  outbound: Outbound[];
}

export function simulate(input: ValidInput, replies: readonly SimReply[], startedAt: number, mode: HeadcountMode = HEADCOUNT_FIELD_MODE): SimulationResult {
  let state = startRun(input, startedAt);
  const timeline: TimelineEntry[] = [];
  const outbound: Outbound[] = [];
  const minute = (t: number) => Math.round(((t - startedAt) / MINUTE) * 100) / 100;

  // Exact times; a stable sort keeps file order for replies at the same moment. Seating
  // ties between identical timestamps are broken by guest_id, as the spec requires.
  const queue = replies
    .map((r, i) => ({ ...r, i, at: startedAt + (r.delay_minutes ?? 0) * MINUTE }))
    .sort((a, b) => a.at - b.at || a.i - b.i);

  const emit = (obs: Outbound[], at: number) => {
    for (const o of obs) {
      outbound.push(o);
      timeline.push({ at, minute: minute(at), type: "out", guest_id: o.guest_id, kind: o.kind, to: o.to, subject: o.subject, key: o.key });
    }
  };

  let t = startedAt;
  let r = planOutreach(state, t);
  state = r.state;
  emit(r.outbound, t);

  let qi = 0;
  for (let guard = 0; guard < 100_000; guard++) {
    const nextReply = qi < queue.length ? queue[qi].at : Infinity;
    let nextReminder = Infinity;
    for (const g of state.guests) {
      const due = nextReminderAt(state, g);
      if (due !== null && due < nextReminder) nextReminder = due;
    }
    const next = Math.min(nextReply, nextReminder);
    if (!(next < state.closes_at)) break;
    t = next;
    // Replies first: a reply arriving at the same moment a reminder falls due wins.
    while (qi < queue.length && queue[qi].at <= t) {
      const q = queue[qi++];
      const res = applyReply(state, q.guest_id, q.classification, q.at);
      state = res.state;
      timeline.push({ at: q.at, minute: minute(q.at), type: "in", guest_id: q.guest_id, text: q.text, intent: q.classification.intent, outcome: res.outcome });
      emit(res.outbound, q.at);
    }
    r = planOutreach(state, t);
    state = r.state;
    emit(r.outbound, t);
  }

  // Replies at or after close are recorded but never applied.
  while (qi < queue.length) {
    const q = queue[qi++];
    timeline.push({ at: q.at, minute: minute(q.at), type: "in", guest_id: q.guest_id, text: q.text, intent: q.classification.intent, outcome: "ignored_after_close" });
  }

  const closed = closeRun(state, mode);
  emit(closed.outbound, state.closes_at);
  return { state: closed.state, report: closed.report, timeline, outbound };
}
