import { describe, expect, it } from "vitest";
import { applySendBudget, remaining } from "@/lib/budget";
import { renderBody } from "@/email/templates";
import { htmlToText, isAutoReply } from "@/email/resend-inbound";
import { messageIdFor } from "@/email/deliver";
import { classifyFallback, stripQuoted } from "@/engine/classify";
import { applyReply, planOutreach, startRun } from "@/engine/lifecycle";
import { closeRun } from "@/engine/report";
import type { OutboxInsert } from "@/db/queries";
import { T0, makeInput, min, yes } from "../engine/helpers";

const row = (kind: string, status: OutboxInsert["status"] = "pending"): OutboxInsert => ({
  key: `${kind}:x:${Math.random()}`,
  kind,
  guest_id: "G",
  to_addr: "a@b.co",
  subject: "s",
  body: null,
  status,
  simulated_reason: null,
});

describe("send budget", () => {
  it("defaults to 200/hour, 400/day per client and 450/day global; env overrides; global never above 480", async () => {
    const { sendBudget } = await import("@/lib/budget");
    for (const k of ["SEND_BUDGET_PER_CLIENT_HOUR", "SEND_BUDGET_PER_CLIENT_DAY", "SEND_BUDGET_GLOBAL_DAY"]) delete process.env[k];
    expect(sendBudget()).toEqual({ perClientPerHour: 200, perClientPerDay: 400, globalPerDay: 450 });
    process.env.SEND_BUDGET_PER_CLIENT_HOUR = "50";
    process.env.SEND_BUDGET_GLOBAL_DAY = "9999";
    process.env.SEND_BUDGET_PER_CLIENT_DAY = "nonsense";
    expect(sendBudget()).toEqual({ perClientPerHour: 50, perClientPerDay: 400, globalPerDay: 480 });
    for (const k of ["SEND_BUDGET_PER_CLIENT_HOUR", "SEND_BUDGET_PER_CLIENT_DAY", "SEND_BUDGET_GLOBAL_DAY"]) delete process.env[k];
  });
  const B = { perClientPerHour: 60, perClientPerDay: 300, globalPerDay: 450 };
  it("remaining is the tightest of the three windows", () => {
    expect(remaining({ clientHour: 0, clientDay: 0, globalDay: 0 }, B)).toBe(60);
    expect(remaining({ clientHour: 10, clientDay: 290, globalDay: 0 }, B)).toBe(10);
    expect(remaining({ clientHour: 0, clientDay: 0, globalDay: 449 }, B)).toBe(1);
    expect(remaining({ clientHour: 80, clientDay: 0, globalDay: 0 }, B)).toBe(0);
  });
  it("throttles guest emails beyond the budget, never host emails, never simulated ones", () => {
    const rows = [row("invite"), row("invite"), row("invite"), row("final"), row("escalation"), row("invite", "simulated")];
    const r = applySendBudget(rows, { clientHour: 58, clientDay: 0, globalDay: 0 }, B);
    expect(r.throttled).toBe(1);
    expect(r.rows.map((x) => x.status)).toEqual(["pending", "pending", "throttled", "pending", "pending", "simulated"]);
    expect(r.rows[2].simulated_reason).toBe("send_budget");
  });
  it("a fully used budget throttles every guest email but leaves the run alone", () => {
    const r = applySendBudget([row("invite"), row("reminder")], { clientHour: 60, clientDay: 60, globalDay: 60 }, B);
    expect(r.rows.every((x) => x.status === "throttled")).toBe(true);
  });
});

describe("templates", () => {
  const input = makeInput([{ id: "G1", name: "Neha Joshi" }, { id: "G2", name: "Arjun" }], { venue_capacity: 1 });
  let s = planOutreach(startRun(input, T0), T0).state;
  s = applyReply(s, "G1", yes(0, { VEGETARIAN: 1 }), min(1)).state;
  s = applyReply(s, "G2", yes(1, { NUT_ALLERGY: 2 }), min(2)).state;
  const closed = closeRun(s);
  const g1 = closed.state.guests[0];
  const g2 = closed.state.guests[1];
  const ctx = { event: input.event, closesAt: s.closes_at };

  it("invite asks all three questions, invites free text, and has the STOP line", () => {
    const b = renderBody({ ...ctx, kind: "invite", guest: g1 });
    expect(b).toMatch(/Hi Neha,/);
    expect(b).toMatch(/Are you coming\?/);
    expect(b).toMatch(/bringing anyone/);
    expect(b).toMatch(/dietary requirements/);
    expect(b).toMatch(/your own words/);
    expect(b).toMatch(/Annual Client Dinner/);
    expect(b).toMatch(/IST/);
    expect(b).toContain("Reply STOP and we won't email you again about this event.");
  });

  it("every guest-facing chase email carries the STOP line", () => {
    for (const kind of ["invite", "reminder", "clarify", "got_reply"] as const) {
      expect(renderBody({ ...ctx, kind, guest: g1 })).toContain("Reply STOP");
    }
  });

  it("got_reply says what we understood and that seats are confirmed at close — not 'confirmed'", () => {
    const b = renderBody({ ...ctx, kind: "got_reply", guest: g2 });
    expect(b).toMatch(/you plus 1 \(2 seats\)/);
    expect(b).toMatch(/nut allergy ×2/);
    expect(b).toMatch(/Seats are confirmed once replies close/);
    expect(b).not.toMatch(/you're confirmed/i);
  });

  it("waitlist is unambiguous and makes no promise that a seat may free up", () => {
    const b = renderBody({ ...ctx, kind: "waitlist", guest: g2 });
    expect(b).toMatch(/You're on the waitlist/);
    expect(b).toMatch(/not currently confirmed to attend/);
    expect(b).toMatch(/don't plan to come/);
    expect(b).not.toMatch(/free(s)? up|if a seat becomes available/i);
  });

  it("the final email body is byte-identical to the report", () => {
    expect(renderBody({ ...ctx, kind: "final", guest: null, report: closed.report.report })).toBe(closed.report.report);
  });

  it("escalation names the VIP and says they are not counted", () => {
    const b = renderBody({ ...ctx, kind: "escalation", guest: null, vip: { ...g1, state: "PENDING", reminders_sent: 2 } });
    expect(b).toMatch(/G1 \(Neha Joshi, g1@guests\.co\)/);
    expect(b).toMatch(/NOT counted/);
    expect(b).toMatch(/2 reminder/);
  });

  it("reject lists every problem and says nothing was sent", () => {
    const b = renderBody({ ...ctx, kind: "reject", guest: null, errors: [{ code: "A", severity: "error", message: "first" }, { code: "B", severity: "error", message: "second" }] });
    expect(b).toMatch(/nothing was sent to any guest/);
    expect(b).toMatch(/• first\n {2}• second/);
  });

  it("the second reminder says it is the last", () => {
    expect(renderBody({ ...ctx, kind: "reminder", guest: g1, reminderNumber: 2 })).toMatch(/last reminder/);
    expect(renderBody({ ...ctx, kind: "reminder", guest: g1, reminderNumber: 1 })).not.toMatch(/last reminder/);
  });
});

describe("auto-reply policy: classify everything, discard only a pure out-of-office", () => {
  it("an automated responder with Auto-Submitted and a clear yes +1 is PROCESSED", async () => {
    const { autoReplyVerdict, isAutoReply } = await import("@/email/resend-inbound");
    const mail = { headers: { "auto-submitted": "auto-replied" }, subject: "Automatic reply: [EV-01] RSVP: Annual Client Dinner" };
    expect(isAutoReply(mail)).toBe(true);
    const c = classifyFallback("Yes, I'll be there, +1");
    expect(c).toMatchObject({ intent: "ATTENDING", plus_ones: 1 });
    expect(autoReplyVerdict(true, c)).toBe("process");
  });
  it("auto markers plus a decline, an opt-out, a plus-one or a dietary note are all processed", async () => {
    const { autoReplyVerdict } = await import("@/email/resend-inbound");
    for (const t of ["Sorry, can't make it", "Unsubscribe", "Yes, 2 of us", "count me in, vegan"]) expect(autoReplyVerdict(true, classifyFallback(t)), t).toBe("process");
    expect(autoReplyVerdict(true, { intent: "UNCLEAR", plus_ones: 1, dietary: null, dietary_raw: null, confidence: 0.5, source: "gemini" })).toBe("process");
    expect(autoReplyVerdict(true, { intent: "UNCLEAR", plus_ones: null, dietary: { VEGAN: 1 }, dietary_raw: "vegan", confidence: 0.5, source: "gemini" })).toBe("process");
  });
  it("only an out-of-office with no RSVP signal is discarded", async () => {
    const { autoReplyVerdict } = await import("@/email/resend-inbound");
    expect(autoReplyVerdict(true, classifyFallback("I am out of the office until 5 December with limited access to email."))).toBe("discard_auto_reply");
    expect(autoReplyVerdict(true, null)).toBe("discard_auto_reply");
  });
  it("no auto markers → always processed, even when unclear", async () => {
    const { autoReplyVerdict } = await import("@/email/resend-inbound");
    expect(autoReplyVerdict(false, classifyFallback("Is there parking?"))).toBe("process");
  });
  it("normalises Message-IDs for cross-channel dedupe", async () => {
    const { normaliseMessageId } = await import("@/email/resend-inbound");
    expect(normaliseMessageId("<CAB=Xy+Q@mail.gmail.com>")).toBe("<cab=xy+q@mail.gmail.com>");
    expect(normaliseMessageId("cab=xy+q@mail.gmail.com")).toBe("<cab=xy+q@mail.gmail.com>");
    expect(normaliseMessageId("")).toBeNull();
  });
});

describe("IMAP relevance filter (the polled inbox is a real mailbox)", () => {
  const rel = { senders: new Set(["guest@acme.co"]), eventIds: new Set(["EV-01"]), eventNames: new Set(["annual client dinner"]) };
  const m = (o: Partial<{ from: string; to: string[]; subject: string; headers: Record<string, string>; text: string }>) => ({
    from: "x@y.co",
    to: ["me@gmail.com"],
    subject: "hello",
    headers: {},
    text: "",
    ...o,
  });
  it("keeps replies to our messages, token mail and [EV] subjects on their own", async () => {
    const { isRsvpRelated } = await import("@/email/gmail-imap");
    expect(isRsvpRelated(m({ headers: { "in-reply-to": "<invite.G001.0.abc@rsvp.basil-brass>" } }), rel)).toBe(true);
    expect(isRsvpRelated(m({ to: ["r123@abc.resend.app"] }), rel, "abc.resend.app")).toBe(true);
    expect(isRsvpRelated(m({ subject: "Re: [EV-01] RSVP: Dinner" }), rel)).toBe(true);
  });
  it("a guest's address alone is not enough: the mail must name the event or say RSVP", async () => {
    const { isRsvpRelated } = await import("@/email/gmail-imap");
    expect(isRsvpRelated(m({ from: "Guest@Acme.co", subject: "Lunch tomorrow?" }), rel)).toBe(false);
    expect(isRsvpRelated(m({ from: "guest@acme.co", subject: "Re: Annual Client Dinner" }), rel)).toBe(true);
    expect(isRsvpRelated(m({ from: "guest@acme.co", subject: "re", text: "Yes to the RSVP, +1" }), rel)).toBe(true);
    expect(isRsvpRelated(m({ from: "guest@acme.co", subject: "fwd", text: "about EV-01: count me in" }), rel)).toBe(true);
  });
  it("skips unrelated personal mail", async () => {
    const { isRsvpRelated } = await import("@/email/gmail-imap");
    expect(isRsvpRelated(m({ subject: "Your course timetable" }), rel)).toBe(false);
    expect(isRsvpRelated(m({ subject: "Re: [JIRA-12] bug" }), rel)).toBe(false);
  });
});

describe("inbound helpers", () => {
  it("detects auto-replies", () => {
    expect(isAutoReply({ headers: { "auto-submitted": "auto-replied" }, subject: "Re: RSVP" })).toBe(true);
    expect(isAutoReply({ headers: {}, subject: "Out of Office: back Monday" })).toBe(true);
    expect(isAutoReply({ headers: {}, subject: "Automatic reply: RSVP" })).toBe(true);
    expect(isAutoReply({ headers: { "auto-submitted": "no" }, subject: "Re: [EV-01] RSVP" })).toBe(false);
  });

  it("turns HTML replies into text, dropping the quoted original", () => {
    const html = `<div>Yes, count me in!<br>Bringing my wife.</div><blockquote>On Mon, Basil wrote: Are you coming?</blockquote>`;
    const t = stripQuoted(htmlToText(html));
    expect(t).toBe("Yes, count me in!\nBringing my wife.");
    expect(classifyFallback(t)).toMatchObject({ intent: "ATTENDING", plus_ones: 1 });
  });

  it("a typical Gmail reply classifies on the guest's words only", () => {
    const text = "Can't make it, sorry!\n\nOn Mon, 30 Nov 2026 at 18:01, Basil & Brass Events <rsvp@gmail.com> wrote:\n> Are you coming? Count me in / see you there\n> Reply STOP and we won't email you again";
    expect(classifyFallback(text).intent).toBe("DECLINED");
  });

  it("message ids are stable and RFC-shaped", () => {
    expect(messageIdFor("abc123", "reminder:G001:2")).toBe("<reminder.G001.2.abc123@rsvp.basil-brass>");
  });
});
