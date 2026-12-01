import { describe, expect, it } from "vitest";
import { classifyFallback } from "@/engine/classify";
import { simulate, type SimReply } from "@/engine/simulate";
import { isReservedAddress } from "@/engine/address";
import { T0, loadFixture } from "./helpers";

function runFixture(name: string, mode: "plus_ones" | "total_seats" = "plus_ones") {
  const v = loadFixture(name);
  if (!v.input) throw new Error(JSON.stringify(v.errors));
  const replies: SimReply[] = v.replies.map((r) => ({ guest_id: r.guest_id, text: r.reply_text, classification: classifyFallback(r.reply_text), delay_minutes: r.delay_minutes }));
  return simulate(v.input, replies, T0, mode);
}

describe("end-to-end scenario: valid-with-replies (direct mode)", () => {
  const sim = runFixture("valid-with-replies");

  it("produces the exact final report", () => {
    expect(sim.report.report).toBe(
      [
        "G001 | ATTENDING | 0",
        "G002 | ATTENDING | 1",
        "G003 | DECLINED | 0",
        "G004 | NO_REPLY | 0",
        "G005 | WAITLISTED | 0",
        "G006 | DECLINED | 0",
        "G007 | ATTENDING | 2",
        "G008 | WAITLISTED | 0",
        "",
        "TOTAL HEADCOUNT: 6",
        "",
        "DIETARY REQUIREMENTS:",
        "NUT ALLERGY: 1",
        "VEGETARIAN: 1",
      ].join("\n"),
    );
  });

  it("keeps internal states richer than the labels", () => {
    expect(Object.fromEntries(sim.state.guests.map((g) => [g.guest_id, g.state]))).toEqual({
      G001: "CONFIRMED_YES",
      G002: "CONFIRMED_YES",
      G003: "CONFIRMED_NO",
      G004: "PENDING",
      G005: "CONFIRMED_YES",
      G006: "OPTED_OUT",
      G007: "CONFIRMED_YES",
      G008: "CONFIRMED_YES",
    });
  });

  it("sends the right emails at the right minutes", () => {
    const outs = sim.timeline.filter((e) => e.type === "out").map((e) => `${Math.floor(e.minute)}:${e.kind}:${e.guest_id ?? "host"}`);
    expect(outs.filter((x) => x.startsWith("0:invite"))).toHaveLength(8);
    // G004 never replies: two reminders, never three.
    expect(outs.filter((x) => x.endsWith(":reminder:G004"))).toEqual(["15:reminder:G004", "30:reminder:G004"]);
    // G001 replies at exactly t=30, the moment its second reminder falls due: the reply wins.
    expect(outs.filter((x) => x.endsWith(":G001") && x.includes("reminder"))).toEqual(["15:reminder:G001"]);
    // Clarification once for G005, then the clear answer.
    expect(outs.filter((x) => x.endsWith(":G005"))).toEqual(["0:invite:G005", "6:clarify:G005", "20:got_reply:G005", "45:waitlist:G005"]);
    // Declined and opted-out get nothing after replying.
    expect(outs.filter((x) => x.endsWith(":G003"))).toEqual(["0:invite:G003"]);
    expect(outs.filter((x) => x.endsWith(":G006"))).toEqual(["0:invite:G006"]);
    // Close: escalation, final, seat confirmations, waitlist notices.
    expect(outs.filter((x) => x.startsWith("45:"))).toEqual([
      "45:escalation:G004",
      "45:final:host",
      "45:seat_confirm:G001",
      "45:seat_confirm:G002",
      "45:waitlist:G005",
      "45:seat_confirm:G007",
      "45:waitlist:G008",
    ]);
  });

  it("every subject starts with [EV-02]", () => {
    for (const o of sim.outbound) expect(o.subject.startsWith("[EV-02] ")).toBe(true);
  });

  it("never exceeds capacity", () => {
    expect(sim.report.total_headcount).toBeLessThanOrEqual(6);
  });

  it("every fixture recipient is a reserved address (never really sent)", () => {
    for (const o of sim.outbound) expect(isReservedAddress(o.to)).toBe(true);
  });

  it("is byte-identical across runs", () => {
    const again = runFixture("valid-with-replies");
    expect(JSON.stringify(again)).toBe(JSON.stringify(sim));
  });

  it("total_seats mode changes only the per-guest numbers", () => {
    const ts = runFixture("valid-with-replies", "total_seats");
    expect(ts.report.lines.slice(0, 2)).toEqual(["G001 | ATTENDING | 1", "G002 | ATTENDING | 2"]);
    expect(ts.report.total_headcount).toBe(sim.report.total_headcount);
  });
});

describe("other scenarios", () => {
  it("valid-over-capacity: VIP first, first-fit, capacity respected", () => {
    const sim = runFixture("valid-over-capacity");
    expect(sim.report.total_headcount).toBeLessThanOrEqual(8);
    expect(sim.report.guests.find((g) => g.guest_id === "G009")?.status).toBe("ATTENDING");
    expect(sim.report.waitlisted).toBeGreaterThan(0);
    expect(sim.report.report).toMatchSnapshot();
  });

  it("valid-all-vip: reply order among VIPs; unreplied VIP escalated", () => {
    const sim = runFixture("valid-all-vip");
    expect(sim.report.lines).toEqual(["V001 | ATTENDING | 1", "V002 | ATTENDING | 0", "V003 | WAITLISTED | 0", "V004 | NO_REPLY | 0"]);
    expect(sim.outbound.filter((o) => o.kind === "escalation").map((o) => o.subject)).toEqual(["[EV-04] ESCALATION [V004]"]);
  });

  it("valid-basic with no replies: everyone NO_REPLY, VIPs escalated", () => {
    const sim = runFixture("valid-basic");
    expect(sim.report.report).toBe("G001 | NO_REPLY | 0\nG002 | NO_REPLY | 0\nG003 | NO_REPLY | 0\nG004 | NO_REPLY | 0\n\nTOTAL HEADCOUNT: 0\n\nDIETARY REQUIREMENTS:\nNONE");
    expect(sim.outbound.filter((o) => o.kind === "escalation").map((o) => o.guest_id)).toEqual(["G001", "G004"]);
    expect(sim.outbound.filter((o) => o.kind === "reminder")).toHaveLength(8);
  });
});

describe("isReservedAddress", () => {
  it("flags reserved names", () => {
    for (const a of ["a@example.com", "a@EXAMPLE.org", "a@mail.example.net", "a@foo.test", "a@x.invalid", "a@y.example", "a@localhost", "a@app.localhost"]) {
      expect(isReservedAddress(a), a).toBe(true);
    }
  });
  it("never suppresses a real, routable address — including look-alikes", () => {
    for (const a of [
      "a@gmail.com",
      "a@pg27.mesaschool.co",
      "a@examples.com",
      "a@myexample.com",
      "a@example.co.in",
      "a@example.com.au",
      "a@example.io",
      "a@test.com",
      "a@mail.test.com",
      "a@testing.io",
      "a@invalid.com",
      "a@localhost.com",
      "a@company.tech",
      "a@x.example.co",
      "test@outlook.com",
      "example@yahoo.co.in",
    ]) {
      expect(isReservedAddress(a), a).toBe(false);
    }
  });
});
