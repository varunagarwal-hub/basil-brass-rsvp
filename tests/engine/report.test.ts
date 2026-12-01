import { describe, expect, it } from "vitest";
import { applyReply, startRun } from "@/engine/lifecycle";
import { buildReport, closeRun } from "@/engine/report";
import type { RunState } from "@/engine/types";
import { T0, makeInput, min, no, optOut, unclear, yes } from "./helpers";

function scenario(): RunState {
  const input = makeInput(
    [{ id: "G001", vip: true }, { id: "G002" }, { id: "G003" }, { id: "G004", vip: true }, { id: "G005" }],
    { venue_capacity: 4 },
  );
  let s = startRun(input, T0);
  s = applyReply(s, "G003", yes(1, { VEGETARIAN: 2 }), min(1)).state; // seated (2)
  s = applyReply(s, "G002", no, min(2)).state;
  s = applyReply(s, "G005", yes(2, { VEGAN: 1 }), min(3)).state; // party 3 → waitlisted
  s = applyReply(s, "G001", yes(1, { NUT_ALLERGY: 1, VEGETARIAN: 1 }), min(9)).state; // VIP, seated first (2)
  return s;
}

describe("buildReport", () => {
  it("renders the exact block, roster order, plus_ones mode", () => {
    const r = buildReport(scenario(), "plus_ones");
    expect(r.report).toBe(
      [
        "G001 | ATTENDING | 1",
        "G002 | DECLINED | 0",
        "G003 | ATTENDING | 1",
        "G004 | NO_REPLY | 0",
        "G005 | WAITLISTED | 0",
        "",
        "TOTAL HEADCOUNT: 4",
        "",
        "DIETARY REQUIREMENTS:",
        "NUT ALLERGY: 1",
        "VEGETARIAN: 3",
      ].join("\n"),
    );
    expect(r.lines).toHaveLength(5);
    expect(r.total_headcount).toBe(4);
    expect(r.dietary).toEqual({ "NUT ALLERGY": 1, VEGETARIAN: 3 });
  });

  it("total_seats mode changes only the per-line number, never the total", () => {
    const a = buildReport(scenario(), "plus_ones");
    const b = buildReport(scenario(), "total_seats");
    expect(b.lines).toEqual(["G001 | ATTENDING | 2", "G002 | DECLINED | 0", "G003 | ATTENDING | 2", "G004 | NO_REPLY | 0", "G005 | WAITLISTED | 0"]);
    expect(b.total_headcount).toBe(a.total_headcount);
    expect(b.report.split("\n").slice(5)).toEqual(a.report.split("\n").slice(5));
  });

  it("total_seats: a guest attending alone shows | 1", () => {
    const s = applyReply(startRun(makeInput([{ id: "G1" }]), T0), "G1", yes(0), min(1)).state;
    expect(buildReport(s, "total_seats").lines).toEqual(["G1 | ATTENDING | 1"]);
    expect(buildReport(s, "plus_ones").lines).toEqual(["G1 | ATTENDING | 0"]);
  });

  it("uses exactly ' | ' and only the four labels", () => {
    const r = buildReport(scenario());
    for (const line of r.lines) expect(line).toMatch(/^[^|]+ \| (ATTENDING|DECLINED|WAITLISTED|NO_REPLY) \| \d+$/);
  });

  it("prints NONE when nobody attending has dietary needs", () => {
    const s = applyReply(startRun(makeInput([{ id: "G1" }]), T0), "G1", yes(0), min(1)).state;
    expect(buildReport(s).report).toBe("G1 | ATTENDING | 1\n\nTOTAL HEADCOUNT: 1\n\nDIETARY REQUIREMENTS:\nNONE");
  });

  it("at t=0 every guest is NO_REPLY and the total is 0", () => {
    const r = buildReport(startRun(makeInput([{ id: "G1" }, { id: "G2" }]), T0));
    expect(r.report).toBe("G1 | NO_REPLY | 0\nG2 | NO_REPLY | 0\n\nTOTAL HEADCOUNT: 0\n\nDIETARY REQUIREMENTS:\nNONE");
  });

  it("waitlisted guests don't eat: their diet is excluded", () => {
    const r = buildReport(scenario());
    expect(r.dietary.VEGAN).toBeUndefined();
  });

  it("maps OPTED_OUT and UNCLEAR_FINAL to DECLINED; CLARIFY_SENT to NO_REPLY", () => {
    let s = startRun(makeInput([{ id: "A" }, { id: "B" }, { id: "C" }]), T0);
    s = applyReply(s, "A", optOut, min(1)).state;
    s = applyReply(s, "B", unclear, min(1)).state;
    s = applyReply(s, "B", unclear, min(2)).state;
    s = applyReply(s, "C", unclear, min(3)).state;
    expect(s.guests.map((g) => g.state)).toEqual(["OPTED_OUT", "UNCLEAR_FINAL", "CLARIFY_SENT"]);
    expect(buildReport(s).lines).toEqual(["A | DECLINED | 0", "B | DECLINED | 0", "C | NO_REPLY | 0"]);
  });

  it("dietary labels sort alphabetically by their rendered form", () => {
    let s = startRun(makeInput([{ id: "A" }]), T0);
    s = applyReply(s, "A", yes(4, { VEGAN: 1, GLUTEN_FREE: 1, DAIRY_FREE: 1, NUT_ALLERGY: 1, HALAL: 1 }), min(1)).state;
    const block = buildReport(s).report.split("DIETARY REQUIREMENTS:\n")[1];
    expect(block).toBe("DAIRY FREE: 1\nGLUTEN FREE: 1\nHALAL: 1\nNUT ALLERGY: 1\nVEGAN: 1");
  });
});

describe("closeRun", () => {
  it("escalates each unreplied VIP separately, then reports, then notifies guests", () => {
    const { outbound, state, report } = closeRun(scenario());
    expect(state.closed).toBe(true);
    expect(outbound.map((o) => `${o.kind}:${o.guest_id ?? "-"}:${o.to}`)).toEqual([
      "escalation:G004:host@agency.co",
      "final:-:host@agency.co",
      "seat_confirm:G001:g001@guests.co",
      "seat_confirm:G003:g003@guests.co",
      "waitlist:G005:g005@guests.co",
    ]);
    expect(outbound[0].subject).toBe("[EV-01] ESCALATION [G004]");
    expect(outbound[1].subject).toBe("[EV-01] Final headcount");
    // The unreplied VIP is not counted.
    expect(report.lines[3]).toBe("G004 | NO_REPLY | 0");
  });

  it("escalates a VIP left in CLARIFY_SENT", () => {
    let s = startRun(makeInput([{ id: "V", vip: true }]), T0);
    s = applyReply(s, "V", unclear, min(1)).state;
    expect(closeRun(s).outbound.map((o) => o.kind)).toEqual(["escalation", "final"]);
  });

  it("never mails the declined or opted-out at close", () => {
    let s = startRun(makeInput([{ id: "A" }, { id: "B" }]), T0);
    s = applyReply(s, "A", no, min(1)).state;
    s = applyReply(s, "B", optOut, min(1)).state;
    expect(closeRun(s).outbound.filter((o) => o.guest_id && o.kind !== "escalation")).toEqual([]);
  });

  it("every subject starts with [event_id]", () => {
    for (const o of closeRun(scenario()).outbound) expect(o.subject.startsWith("[EV-01] ")).toBe(true);
  });

  it("is idempotent: closing a closed run sends nothing", () => {
    const once = closeRun(scenario());
    expect(closeRun(once.state).outbound).toEqual([]);
  });
});
