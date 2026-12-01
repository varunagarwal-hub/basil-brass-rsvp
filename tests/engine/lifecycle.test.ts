import { describe, expect, it } from "vitest";
import { applyReply, planOutreach, startRun } from "@/engine/lifecycle";
import { buildReport } from "@/engine/report";
import type { Outbound, RunState } from "@/engine/types";
import { T0, makeInput, min, no, optOut, unclear, yes } from "./helpers";

/** Tick every minute from t=0 until close, collecting everything sent. */
function runTicks(s: RunState, until = 45, replies: Record<number, (s: RunState) => RunState> = {}) {
  const sent: (Outbound & { minute: number })[] = [];
  for (let m = 0; m <= until; m++) {
    if (replies[m]) s = replies[m](s);
    const r = planOutreach(s, min(m));
    s = r.state;
    sent.push(...r.outbound.map((o) => ({ ...o, minute: m })));
  }
  return { s, sent };
}

describe("outreach", () => {
  it("invites everyone once at t=0, then reminders at 15 and 30, never a third", () => {
    const { sent } = runTicks(startRun(makeInput([{ id: "G1" }]), T0), 120);
    expect(sent.map((o) => `${o.minute}:${o.kind}:${o.seq}`)).toEqual(["0:invite:0", "15:reminder:1", "30:reminder:2"]);
  });

  it("no reminder at or after close", () => {
    const input = makeInput([{ id: "G1" }], { reminder_gap_minutes: 20, rsvp_window_minutes: 40 });
    const { sent } = runTicks(startRun(input, T0), 100);
    expect(sent.map((o) => `${o.minute}:${o.kind}`)).toEqual(["0:invite", "20:reminder"]);
  });

  it("a late tick sends one reminder, not a burst", () => {
    let s = startRun(makeInput([{ id: "G1" }]), T0);
    s = planOutreach(s, min(0)).state;
    const r = planOutreach(s, min(40)); // missed ticks 15 and 30
    expect(r.outbound.map((o) => o.kind)).toEqual(["reminder"]);
    expect(planOutreach(r.state, min(41)).outbound).toEqual([]);
  });

  it("replied guests are never reminded", () => {
    const { sent } = runTicks(startRun(makeInput([{ id: "A" }, { id: "B" }, { id: "C" }]), T0), 45, {
      5: (s) => applyReply(applyReply(s, "A", yes(), min(5)).state, "B", no, min(5)).state,
    });
    expect(sent.filter((o) => o.kind === "reminder").map((o) => o.guest_id)).toEqual(["C", "C"]);
  });

  it("calling planOutreach twice at the same instant sends nothing twice", () => {
    const s = startRun(makeInput([{ id: "A" }]), T0);
    const a = planOutreach(s, min(0));
    expect(planOutreach(a.state, min(0)).outbound).toEqual([]);
  });

  it("each outbound has a unique dedupe key", () => {
    const { sent } = runTicks(startRun(makeInput([{ id: "A" }, { id: "B" }]), T0));
    expect(new Set(sent.map((o) => o.key)).size).toBe(sent.length);
  });

  it("subjects carry the event prefix", () => {
    const { sent } = runTicks(startRun(makeInput([{ id: "A" }]), T0));
    expect(sent.map((o) => o.subject)).toEqual([
      "[EV-01] RSVP: Annual Client Dinner",
      "[EV-01] Reminder: RSVP for Annual Client Dinner",
      "[EV-01] Reminder: RSVP for Annual Client Dinner",
    ]);
  });
});

describe("replies", () => {
  const fresh = () => planOutreach(startRun(makeInput([{ id: "A" }, { id: "B" }]), T0), min(0)).state;

  it("ATTENDING → CONFIRMED_YES with a 'Got your reply' email", () => {
    const r = applyReply(fresh(), "A", yes(1, { VEGAN: 1 }), min(3));
    expect(r.outcome).toBe("confirmed");
    expect(r.outbound.map((o) => o.subject)).toEqual(["[EV-01] Got your reply: Annual Client Dinner"]);
    expect(r.state.guests[0]).toMatchObject({ state: "CONFIRMED_YES", plus_ones: 1, dietary: { VEGAN: 1 }, confirmed_at: min(3) });
  });

  it("DECLINED sends nothing, and nothing ever again", () => {
    const r = applyReply(fresh(), "A", no, min(3));
    expect(r.outbound).toEqual([]);
    const { sent } = runTicks(r.state, 45);
    expect(sent.filter((o) => o.guest_id === "A")).toEqual([]);
  });

  it("OPT_OUT is silent and stops all chasing", () => {
    const r = applyReply(fresh(), "A", optOut, min(3));
    expect(r.outbound).toEqual([]);
    expect(r.state.guests[0]).toMatchObject({ state: "OPTED_OUT", opted_out: true });
    expect(runTicks(r.state, 45).sent.filter((o) => o.guest_id === "A")).toEqual([]);
  });

  it("opted-out guest who writes back 'coming' is counted, seated, and timed by the new yes", () => {
    let s = startRun(makeInput([{ id: "OPT" }, { id: "B" }], { venue_capacity: 1 }), T0);
    s = applyReply(s, "OPT", optOut, min(2)).state;
    s = applyReply(s, "B", yes(), min(10)).state;
    const r = applyReply(s, "OPT", yes(0, { VEGAN: 1 }), min(20));
    expect(r.outcome).toBe("reconsented");
    // Replying to their own message is allowed.
    expect(r.outbound.map((o) => o.kind)).toEqual(["got_reply"]);
    expect(r.state.guests[0]).toMatchObject({ state: "CONFIRMED_YES", confirmed_at: min(20), opted_out: true });
    // Seated by the time of the new yes: B (min 10) wins the single seat.
    expect(buildReport(r.state).lines).toEqual(["OPT | WAITLISTED | 0", "B | ATTENDING | 0"]);
  });

  it("re-consent allows the closing seat/waitlist email but never a reminder", () => {
    let s = planOutreach(startRun(makeInput([{ id: "OPT" }]), T0), min(0)).state;
    s = applyReply(s, "OPT", optOut, min(1)).state;
    s = applyReply(s, "OPT", yes(), min(2)).state;
    expect(runTicks(s, 44).sent).toEqual([]);
    s = applyReply(s, "OPT", no, min(3)).state; // later declines: still never chased
    s = applyReply(s, "OPT", unclear, min(4)).state;
    expect(runTicks(s, 44).sent).toEqual([]);
  });

  it("opted-out guest: decline or unclear changes nothing and sends nothing", () => {
    const s = applyReply(fresh(), "A", optOut, min(3)).state;
    for (const c of [no, unclear, optOut]) {
      const r = applyReply(s, "A", c, min(4));
      expect(r.outcome).toBe("ignored_opted_out");
      expect(r.outbound).toEqual([]);
      expect(r.state.guests[0].state).toBe("OPTED_OUT");
    }
  });

  it("clarification happens exactly once, and is not a reminder", () => {
    let r = applyReply(fresh(), "A", unclear, min(3));
    expect(r.outcome).toBe("clarify_sent");
    expect(r.outbound.map((o) => o.kind)).toEqual(["clarify"]);
    expect(r.state.guests[0]).toMatchObject({ state: "CLARIFY_SENT", clarify_sent: true, reminders_sent: 0 });
    r = applyReply(r.state, "A", unclear, min(5));
    expect(r.outcome).toBe("unclear_final");
    expect(r.outbound).toEqual([]);
    // No reminders while awaiting a clarification answer.
    expect(runTicks(r.state, 45).sent.filter((o) => o.guest_id === "A")).toEqual([]);
  });

  it("an answer to the clarification is honoured", () => {
    let s = applyReply(fresh(), "A", unclear, min(3)).state;
    s = applyReply(s, "A", yes(2), min(8)).state;
    expect(s.guests[0]).toMatchObject({ state: "CONFIRMED_YES", plus_ones: 2, confirmed_at: min(8) });
  });

  it("changed mind: seating order uses the reply that entered CONFIRMED_YES", () => {
    let s = startRun(makeInput([{ id: "FLIP" }, { id: "STEADY" }], { venue_capacity: 1 }), T0);
    s = applyReply(s, "FLIP", no, min(5)).state;
    s = applyReply(s, "STEADY", yes(), min(10)).state;
    s = applyReply(s, "FLIP", yes(), min(30)).state;
    expect(s.guests[0].confirmed_at).toBe(min(30));
    expect(buildReport(s).lines).toEqual(["FLIP | WAITLISTED | 0", "STEADY | ATTENDING | 0"]);
  });

  it("YES → YES update keeps the original confirmation time but takes new details", () => {
    let s = applyReply(fresh(), "A", yes(0, { VEGAN: 1 }), min(3)).state;
    const r = applyReply(s, "A", yes(2, null), min(20));
    s = r.state;
    expect(r.outcome).toBe("updated");
    expect(s.guests[0]).toMatchObject({ plus_ones: 2, dietary: { VEGAN: 1 }, confirmed_at: min(3) });
  });

  it("YES then NO then YES restarts the clock", () => {
    let s = applyReply(fresh(), "A", yes(), min(3)).state;
    s = applyReply(s, "A", no, min(4)).state;
    expect(s.guests[0]).toMatchObject({ state: "CONFIRMED_NO", confirmed_at: null });
    s = applyReply(s, "A", yes(), min(9)).state;
    expect(s.guests[0].confirmed_at).toBe(min(9));
  });

  it("an unclear reply after a clear answer keeps the clear answer", () => {
    const s = applyReply(fresh(), "A", yes(1), min(3)).state;
    const r = applyReply(s, "A", unclear, min(4));
    expect(r.outcome).toBe("ignored_unclear_kept_answer");
    expect(r.state.guests[0].state).toBe("CONFIRMED_YES");
    expect(r.outbound).toEqual([]);
  });

  it("replies at or after close are ignored", () => {
    const r = applyReply(fresh(), "A", yes(), min(45));
    expect(r.outcome).toBe("ignored_after_close");
    expect(r.state.guests[0].state).toBe("PENDING");
  });

  it("a message dated before the run started is ignored (seen live via the inbox poll)", () => {
    const r = applyReply(fresh(), "A", yes(), T0 - 4 * 3600_000);
    expect(r.outcome).toBe("ignored_before_start");
    expect(r.state.guests[0].state).toBe("PENDING");
    expect(r.outbound).toEqual([]);
  });

  it("unknown guest is ignored, never a crash", () => {
    expect(applyReply(fresh(), "NOPE", yes(), min(1)).outcome).toBe("ignored_unknown_guest");
  });

  it("does not mutate the input state", () => {
    const s = fresh();
    const snapshot = JSON.stringify(s);
    applyReply(s, "A", yes(3), min(2));
    planOutreach(s, min(20));
    expect(JSON.stringify(s)).toBe(snapshot);
  });
});
