// The guest state machine and outreach rules. Pure: every function takes the current
// state and an explicit time, and returns a new state plus the emails that should go out.
// The adapters persist the state and deliver the emails through an outbox.
import { MAX_PLUS_ONES, MAX_REMINDERS } from "../config";
import { subjectFor } from "./subjects";
import type { Classification, GuestRun, Outbound, OutboundKind, RunState, ValidInput } from "./types";

const MINUTE = 60_000;

export function startRun(input: ValidInput, startedAt: number): RunState {
  return {
    event: input.event,
    started_at: startedAt,
    closes_at: startedAt + input.event.rsvp_window_minutes * MINUTE,
    closed: false,
    guests: input.guests.map((g) => ({
      ...g,
      state: "PENDING",
      plus_ones: 0,
      dietary: {},
      dietary_raw: null,
      confirmed_at: null,
      first_reply_at: null,
      last_reply_at: null,
      reply_count: 0,
      opted_out: false,
      reminders_sent: 0,
      clarify_sent: false,
      invited_at: null,
      last_outbound_at: null,
    })),
  };
}

function guestOutbound(state: RunState, g: GuestRun, kind: OutboundKind, seq: number): Outbound {
  return {
    kind,
    guest_id: g.guest_id,
    to: g.email,
    subject: subjectFor(kind, state.event.event_id, state.event.event_name, g.guest_id),
    seq,
    key: `${kind}:${g.guest_id}:${seq}`,
  };
}

function replaceGuest(state: RunState, g: GuestRun): RunState {
  return { ...state, guests: state.guests.map((x) => (x.guest_id === g.guest_id ? g : x)) };
}

// ---------------------------------------------------------------------------
// Outreach: invites and reminders

/** Time at which this guest's next reminder becomes due, or null if none ever will. */
export function nextReminderAt(state: RunState, g: GuestRun): number | null {
  if (state.closed) return null;
  if (g.state !== "PENDING" || g.opted_out) return null;
  if (g.invited_at === null || g.last_outbound_at === null) return null;
  if (g.reminders_sent >= MAX_REMINDERS) return null;
  const due = g.last_outbound_at + state.event.reminder_gap_minutes * MINUTE;
  return due < state.closes_at ? due : null;
}

/**
 * Everything due at `now`: the initial invite for anyone not yet invited, and at most one
 * reminder per guest whose gap has elapsed. Never more than MAX_REMINDERS in total, never
 * to anyone who has replied, and never once the window has closed.
 */
export function planOutreach(state: RunState, now: number): { state: RunState; outbound: Outbound[] } {
  if (state.closed || now >= state.closes_at) return { state, outbound: [] };
  const outbound: Outbound[] = [];
  const guests = state.guests.map((g) => {
    if (g.invited_at === null) {
      // Anyone who replied before their invite went out (possible only in tests) is not invited.
      if (g.state !== "PENDING") return g;
      outbound.push(guestOutbound(state, g, "invite", 0));
      return { ...g, invited_at: now, last_outbound_at: now };
    }
    const due = nextReminderAt(state, g);
    if (due !== null && now >= due) {
      const seq = g.reminders_sent + 1;
      outbound.push(guestOutbound(state, g, "reminder", seq));
      return { ...g, reminders_sent: seq, last_outbound_at: now };
    }
    return g;
  });
  return { state: { ...state, guests }, outbound };
}

// ---------------------------------------------------------------------------
// Replies

export type ReplyOutcome =
  | "confirmed"
  | "reconsented"
  | "updated"
  | "declined"
  | "opted_out"
  | "clarify_sent"
  | "unclear_final"
  | "ignored_after_close"
  | "ignored_before_start"
  | "ignored_opted_out"
  | "ignored_unknown_guest"
  | "ignored_unclear_kept_answer"
  | "ignored_already_declined";

export interface ReplyResult {
  state: RunState;
  outbound: Outbound[];
  outcome: ReplyOutcome;
}

/**
 * Apply one already-classified reply.
 *
 *   OPT_OUT    any open state          → OPTED_OUT     (never emailed again; terminal)
 *   DECLINED   any but OPTED_OUT        → CONFIRMED_NO  (no email, ever)
 *   ATTENDING  any but OPTED_OUT        → CONFIRMED_YES ("Got your reply")
 *   UNCLEAR    PENDING                  → CLARIFY_SENT  (one clarification, ever)
 *   UNCLEAR    CLARIFY_SENT             → UNCLEAR_FINAL
 *   UNCLEAR    YES / NO / UNCLEAR_FINAL → unchanged     (latest *clear* answer wins)
 *
 * Seating order uses the time the guest's current CONFIRMED_YES streak began: a guest who
 * declines and later accepts is ordered by the acceptance. YES → YES updates (more guests,
 * a dietary note) keep the original time.
 */
export function applyReply(state: RunState, guestId: string, c: Classification, at: number): ReplyResult {
  const g0 = state.guests.find((g) => g.guest_id === guestId);
  if (!g0) return { state, outbound: [], outcome: "ignored_unknown_guest" };
  if (state.closed || at >= state.closes_at) return { state, outbound: [], outcome: "ignored_after_close" };
  // A message from before this run began cannot be a reply to it (e.g. an old email from the
  // same address picked up by the inbox poll).
  if (at < state.started_at) return { state, outbound: [], outcome: "ignored_before_start" };
  // An opted-out guest who writes back saying they're coming has re-initiated contact:
  // they are counted and seated, and may receive replies to their own message
  // (acknowledgement, seat confirmation, waitlist). They are never chased again.
  // Anything else from them changes nothing and sends nothing.
  if (g0.state === "OPTED_OUT" && c.intent !== "ATTENDING") {
    return { state, outbound: [], outcome: "ignored_opted_out" };
  }

  const g: GuestRun = {
    ...g0,
    first_reply_at: g0.first_reply_at ?? at,
    last_reply_at: at,
    reply_count: g0.reply_count + 1,
  };

  switch (c.intent) {
    case "OPT_OUT":
      return { state: replaceGuest(state, { ...g, state: "OPTED_OUT", opted_out: true, mail_suppressed: true, confirmed_at: null }), outbound: [], outcome: "opted_out" };

    case "DECLINED":
      if (g0.state === "CONFIRMED_NO") return { state: replaceGuest(state, g), outbound: [], outcome: "ignored_already_declined" };
      return { state: replaceGuest(state, { ...g, state: "CONFIRMED_NO", confirmed_at: null }), outbound: [], outcome: "declined" };

    case "ATTENDING": {
      const wasYes = g0.state === "CONFIRMED_YES";
      const next: GuestRun = {
        ...g,
        state: "CONFIRMED_YES",
        confirmed_at: wasYes ? g0.confirmed_at : at,
        plus_ones: c.plus_ones !== null ? c.plus_ones : wasYes ? g0.plus_ones : 0,
        dietary: c.dietary !== null ? { ...c.dietary } : wasYes ? g0.dietary : {},
        dietary_raw: c.dietary !== null ? c.dietary_raw : wasYes ? g0.dietary_raw : null,
        last_outbound_at: at,
        // They wrote to us: replies to their own message are allowed again.
        mail_suppressed: false,
      };
      const s = replaceGuest(state, next);
      const outcome: ReplyOutcome = wasYes ? "updated" : g0.state === "OPTED_OUT" ? "reconsented" : "confirmed";
      return { state: s, outbound: [guestOutbound(s, next, "got_reply", next.reply_count)], outcome };
    }

    case "UNCLEAR":
      if (g0.state === "PENDING" && !g0.clarify_sent) {
        const next: GuestRun = { ...g, state: "CLARIFY_SENT", clarify_sent: true, last_outbound_at: at };
        const s = replaceGuest(state, next);
        return { state: s, outbound: [guestOutbound(s, next, "clarify", 0)], outcome: "clarify_sent" };
      }
      if (g0.state === "CLARIFY_SENT") {
        return { state: replaceGuest(state, { ...g, state: "UNCLEAR_FINAL" }), outbound: [], outcome: "unclear_final" };
      }
      return { state: replaceGuest(state, g), outbound: [], outcome: "ignored_unclear_kept_answer" };
  }
}

// ---------------------------------------------------------------------------
// Host override

export interface OverrideInput {
  to: "CONFIRMED_YES" | "CONFIRMED_NO";
  /** Only for CONFIRMED_YES; omitted = keep the current value (0 for a new yes). */
  plus_ones?: number | null;
}

export type OverrideResult =
  | { ok: true; state: RunState; before: GuestRun; after: GuestRun; outbound: Outbound[] }
  | { ok: false; error: "unknown_guest" | "closed" | "no_change" };

/**
 * The host corrects a judgement before the window closes. Never sends email itself (the
 * returned outbound is always empty); the normal close still sends a seat confirmation or
 * waitlist notice — except to anyone who asked not to be emailed and has not written back
 * since (mail_suppressed), whom an override can count but never contact.
 *
 * Seating time for an override to "attending" is the guest's latest reply (the reply the
 * host is re-reading), or the override time if they never replied.
 */
export function applyOverride(state: RunState, guestId: string, o: OverrideInput, at: number): OverrideResult {
  const g0 = state.guests.find((g) => g.guest_id === guestId);
  if (!g0) return { ok: false, error: "unknown_guest" };
  if (state.closed || at >= state.closes_at) return { ok: false, error: "closed" };
  let next: GuestRun;
  if (o.to === "CONFIRMED_YES") {
    const plus = o.plus_ones === undefined || o.plus_ones === null ? (g0.state === "CONFIRMED_YES" ? g0.plus_ones : 0) : Math.max(0, Math.min(MAX_PLUS_ONES, Math.round(o.plus_ones)));
    next = {
      ...g0,
      state: "CONFIRMED_YES",
      plus_ones: plus,
      confirmed_at: g0.state === "CONFIRMED_YES" ? g0.confirmed_at : (g0.last_reply_at ?? at),
    };
  } else {
    next = { ...g0, state: "CONFIRMED_NO", confirmed_at: null };
  }
  if (next.state === g0.state && next.plus_ones === g0.plus_ones) return { ok: false, error: "no_change" };
  return { ok: true, state: replaceGuest(state, next), before: g0, after: next, outbound: [] };
}
