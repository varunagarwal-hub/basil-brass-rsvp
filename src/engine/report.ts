// State → labels, seating, and the exact host report text block. Pure.
import { HEADCOUNT_FIELD_MODE } from "../config";
import { allocate, explainAllocation } from "./allocate";
import { subjectFor } from "./subjects";
import { DIETARY_TAGS } from "./types";
import type { DietaryTag, GuestResult, GuestRun, HeadcountMode, Outbound, OutputLabel, ReportResult, RunState } from "./types";

export const SEP = " | ";

/** Canonical tag (NUT_ALLERGY) → report label (NUT ALLERGY). */
export function dietaryLabel(tag: string): string {
  return tag.replace(/_/g, " ");
}

function cmpStr(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function seatRequests(state: RunState) {
  return state.guests
    .filter((g) => g.state === "CONFIRMED_YES")
    .map((g) => ({ guest_id: g.guest_id, vip: g.vip, confirmed_at: g.confirmed_at ?? state.closes_at, party: 1 + g.plus_ones }));
}

export function computeSeating(state: RunState): Map<string, boolean> {
  const decisions = allocate(seatRequests(state), state.event.venue_capacity);
  return new Map(decisions.map((d) => [d.guest_id, d.seated]));
}

/** Per-guest seating explanation (for the decision trail). */
export function explainSeating(state: RunState) {
  return explainAllocation(seatRequests(state), state.event.venue_capacity);
}

/** Why a guest carries the label they do, in one sentence. */
export function labelReason(g: GuestRun): string {
  switch (g.state) {
    case "CONFIRMED_YES":
      return "Confirmed attending; seated or waitlisted by the allocator (below).";
    case "CONFIRMED_NO":
      return "Declined.";
    case "OPTED_OUT":
      return "Asked not to be emailed again. Reported as DECLINED (the brief defines only four labels).";
    case "UNCLEAR_FINAL":
      return "Still unclear after the one clarification. Counted as not attending and reported as DECLINED.";
    case "CLARIFY_SENT":
      return g.vip
        ? "Replied unclearly and did not answer the clarification. Reported as NO_REPLY; as a VIP, escalated to the host at close."
        : "Replied unclearly and did not answer the clarification. Reported as NO_REPLY.";
    case "PENDING":
      return g.vip ? "No reply. Reported as NO_REPLY, not counted; as a VIP, escalated to the host at close." : "No reply. Reported as NO_REPLY and not counted.";
  }
}

export function labelFor(g: GuestRun, seated: Map<string, boolean>): OutputLabel {
  switch (g.state) {
    case "CONFIRMED_YES":
      return seated.get(g.guest_id) ? "ATTENDING" : "WAITLISTED";
    case "CONFIRMED_NO":
    case "OPTED_OUT":
    case "UNCLEAR_FINAL":
      return "DECLINED";
    case "PENDING":
    case "CLARIFY_SENT":
      return "NO_REPLY";
  }
}

/**
 * The report reflecting the current state. Before close it is provisional (seats as if the
 * window closed now); after close it is final. Lines follow the original roster order.
 */
export function buildReport(state: RunState, mode: HeadcountMode = HEADCOUNT_FIELD_MODE): ReportResult {
  const seated = computeSeating(state);
  const ordered = [...state.guests].sort((a, b) => a.row_index - b.row_index);

  const guests: GuestResult[] = [];
  const lines: string[] = [];
  const dietTotals = new Map<DietaryTag, number>();
  let total = 0;
  let seatedCount = 0;
  let waitlisted = 0;

  for (const g of ordered) {
    const status = labelFor(g, seated);
    const attending = status === "ATTENDING";
    const plus = attending ? g.plus_ones : 0;
    const seats = attending ? 1 + g.plus_ones : 0;
    if (attending) {
      total += seats;
      seatedCount += 1;
      for (const tag of DIETARY_TAGS) {
        const n = g.dietary[tag];
        if (n && n > 0) dietTotals.set(tag, (dietTotals.get(tag) ?? 0) + n);
      }
    }
    if (status === "WAITLISTED") waitlisted += 1;
    const field = mode === "total_seats" ? seats : plus;
    lines.push(`${g.guest_id}${SEP}${status}${SEP}${field}`);
    guests.push({
      guest_id: g.guest_id,
      name: g.name,
      email: g.email,
      vip: g.vip,
      state: g.state,
      status,
      plus_ones: g.state === "CONFIRMED_YES" ? g.plus_ones : 0,
      total_seats: seats,
      dietary: DIETARY_TAGS.filter((t) => (g.dietary[t] ?? 0) > 0),
      dietary_counts: { ...g.dietary },
      reminders_sent: g.reminders_sent,
      clarify_sent: g.clarify_sent,
      confirmed_at: g.confirmed_at,
    });
  }

  const dietary: Record<string, number> = {};
  const dietLines = [...dietTotals.entries()]
    .map(([tag, n]) => [dietaryLabel(tag), n] as const)
    .sort((a, b) => cmpStr(a[0], b[0]));
  for (const [label, n] of dietLines) dietary[label] = n;

  const body = [
    ...lines,
    "",
    `TOTAL HEADCOUNT: ${total}`,
    "",
    "DIETARY REQUIREMENTS:",
    ...(dietLines.length > 0 ? dietLines.map(([label, n]) => `${label}: ${n}`) : ["NONE"]),
  ];

  return { guests, lines, total_headcount: total, seated: seatedCount, waitlisted, dietary, report: body.join("\n") };
}

/**
 * Close the window: freeze the state, allocate seats, and produce every closing email.
 * Order: one ESCALATION per unreplied VIP (immediately), the host's Final headcount, then a
 * seat confirmation to each seated guest and a waitlist notice to each waitlisted guest.
 */
export function closeRun(state: RunState, mode: HeadcountMode = HEADCOUNT_FIELD_MODE): { state: RunState; report: ReportResult; outbound: Outbound[] } {
  if (state.closed) return { state, report: buildReport(state, mode), outbound: [] };
  const closed: RunState = { ...state, closed: true };
  const report = buildReport(closed, mode);
  const byId = new Map(closed.guests.map((g) => [g.guest_id, g]));
  const ordered = [...closed.guests].sort((a, b) => a.row_index - b.row_index);
  const { event_id, event_name, host_email } = closed.event;

  const host = (kind: "escalation" | "final", guestId: string | null): Outbound => ({
    kind,
    guest_id: guestId,
    to: host_email,
    subject: subjectFor(kind, event_id, event_name, guestId),
    seq: 0,
    key: `${kind}:${guestId ?? "host"}:0`,
  });
  const guestMail = (kind: "seat_confirm" | "waitlist", g: GuestRun): Outbound => ({
    kind,
    guest_id: g.guest_id,
    to: g.email,
    subject: subjectFor(kind, event_id, event_name, g.guest_id),
    seq: 0,
    key: `${kind}:${g.guest_id}:0`,
  });

  const outbound: Outbound[] = [];
  for (const g of ordered) {
    if (g.vip && (g.state === "PENDING" || g.state === "CLARIFY_SENT")) outbound.push(host("escalation", g.guest_id));
  }
  outbound.push(host("final", null));
  for (const r of report.guests) {
    const g = byId.get(r.guest_id) as GuestRun;
    if (g.mail_suppressed) continue;
    if (r.status === "ATTENDING") outbound.push(guestMail("seat_confirm", g));
    else if (r.status === "WAITLISTED") outbound.push(guestMail("waitlist", g));
  }
  return { state: closed, report, outbound };
}
