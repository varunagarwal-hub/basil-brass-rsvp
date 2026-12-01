import { describe, expect, it } from "vitest";
import { applyOverride, applyReply, planOutreach, startRun } from "@/engine/lifecycle";
import { buildReport, closeRun } from "@/engine/report";
import { T0, makeInput, min, no, optOut, unclear, yes } from "./helpers";

const base = () => planOutreach(startRun(makeInput([{ id: "A" }, { id: "B" }, { id: "C" }], { venue_capacity: 3 }), T0), T0).state;

describe("host override", () => {
  it("corrects an unclear reply to attending; seated by the time of that reply; never sends email", () => {
    let s = applyReply(base(), "A", unclear, min(4)).state;
    s = applyReply(s, "B", yes(), min(6)).state;
    const r = applyOverride(s, "A", { to: "CONFIRMED_YES", plus_ones: 1 }, min(20));
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.outbound).toEqual([]);
    expect(r.before.state).toBe("CLARIFY_SENT");
    expect(r.after).toMatchObject({ state: "CONFIRMED_YES", plus_ones: 1, confirmed_at: min(4) });
    expect(buildReport(r.state).lines).toEqual(["A | ATTENDING | 1", "B | ATTENDING | 0", "C | NO_REPLY | 0"]);
  });

  it("a guest who never replied (told the host by phone) is timed by the override", () => {
    const r = applyOverride(base(), "C", { to: "CONFIRMED_YES" }, min(30));
    expect(r.ok && r.after.confirmed_at).toBe(min(30));
    // Overridden guests stop being chased: no reminder at minute 30.
    if (r.ok) expect(planOutreach(r.state, min(30)).outbound.filter((o) => o.guest_id === "C")).toEqual([]);
  });

  it("changes plus-ones only, keeping the confirmation time", () => {
    const s = applyReply(base(), "A", yes(0), min(3)).state;
    const r = applyOverride(s, "A", { to: "CONFIRMED_YES", plus_ones: 2 }, min(9));
    expect(r.ok && r.after).toMatchObject({ plus_ones: 2, confirmed_at: min(3) });
  });

  it("overrides to declined", () => {
    const s = applyReply(base(), "A", yes(1), min(3)).state;
    const r = applyOverride(s, "A", { to: "CONFIRMED_NO" }, min(9));
    expect(r.ok && r.after).toMatchObject({ state: "CONFIRMED_NO", confirmed_at: null });
  });

  it("refuses after close, for unknown guests, and when nothing changes", () => {
    const s = applyReply(base(), "A", yes(0), min(3)).state;
    expect(applyOverride(s, "A", { to: "CONFIRMED_YES", plus_ones: 1 }, min(45))).toEqual({ ok: false, error: "closed" });
    expect(applyOverride(s, "Z", { to: "CONFIRMED_YES" }, min(5))).toEqual({ ok: false, error: "unknown_guest" });
    expect(applyOverride(s, "A", { to: "CONFIRMED_YES", plus_ones: 0 }, min(5))).toEqual({ ok: false, error: "no_change" });
  });

  it("an opted-out guest overridden to attending is counted but never emailed", () => {
    let s = applyReply(base(), "A", optOut, min(2)).state;
    const r = applyOverride(s, "A", { to: "CONFIRMED_YES" }, min(10));
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    s = r.state;
    const c = closeRun(s);
    expect(c.report.lines[0]).toBe("A | ATTENDING | 0");
    expect(c.outbound.filter((o) => o.guest_id === "A")).toEqual([]);
  });

  it("but if that guest then writes back themselves, replies to them are allowed again", () => {
    let s = applyReply(base(), "A", optOut, min(2)).state;
    s = applyReply(s, "A", yes(), min(12)).state;
    expect(closeRun(s).outbound.filter((o) => o.guest_id === "A").map((o) => o.kind)).toEqual(["seat_confirm"]);
  });

  it("a later clear reply from the guest still wins over an earlier override", () => {
    let s = base();
    const r = applyOverride(s, "B", { to: "CONFIRMED_YES" }, min(5));
    if (!r.ok) throw new Error("override failed");
    s = applyReply(r.state, "B", no, min(15)).state;
    expect(s.guests[1].state).toBe("CONFIRMED_NO");
  });
});
