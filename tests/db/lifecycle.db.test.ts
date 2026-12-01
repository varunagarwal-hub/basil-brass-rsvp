// Database integration test: the live lifecycle against real Postgres, with a fake mail
// provider (nothing is really sent). Runs only when TEST_DATABASE_URL is set:
//   TEST_DATABASE_URL=$DATABASE_URL npx vitest run tests/db
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import * as XLSX from "xlsx";
import type { MailProvider, OutgoingMail } from "@/email/provider";

const URL_ = process.env.TEST_DATABASE_URL;
const d = URL_ ? describe : describe.skip;

class FakeMail implements MailProvider {
  readonly name = "fake";
  sent: OutgoingMail[] = [];
  failNext = 0;
  configured() {
    return true;
  }
  async send(m: OutgoingMail) {
    await new Promise((r) => setTimeout(r, 5));
    if (this.failNext > 0) {
      this.failNext--;
      throw new Error("SMTP 421 try later");
    }
    this.sent.push(m);
    return { messageId: m.messageId, accepted: true };
  }
}

function workbook(guests: [string, string, string, string][], cap = 2): Uint8Array {
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet([["guest_id", "name", "email", "vip"], ...guests]), "Guests");
  XLSX.utils.book_append_sheet(
    wb,
    XLSX.utils.aoa_to_sheet([
      ["event_id", "event_name", "venue_capacity", "host_email", "reminder_gap_minutes", "rsvp_window_minutes"],
      ["EV-T1", "DB Test Dinner", cap, "host@bb-test.co", 15, 45],
    ]),
    "Event",
  );
  return new Uint8Array(XLSX.write(wb, { type: "buffer", bookType: "xlsx" }) as Buffer);
}

d("live lifecycle against Postgres", () => {
  const fake = new FakeMail();
  const created: string[] = [];
  // Late imports so DATABASE_URL is set before the client module reads it.
  let mods: {
    db: typeof import("@/db/client");
    Q: typeof import("@/db/queries");
    runs: typeof import("@/lib/runs");
    deliver: typeof import("@/email/deliver");
    inbound: typeof import("@/email/resend-inbound");
    tick: typeof import("@/lib/tick");
  };
  let runId = "";

  beforeAll(async () => {
    process.env.DATABASE_URL = URL_;
    process.env.RESEND_INBOUND_DOMAIN = "in.bb-test.co";
    mods = {
      db: await import("@/db/client"),
      Q: await import("@/db/queries"),
      runs: await import("@/lib/runs"),
      deliver: await import("@/email/deliver"),
      inbound: await import("@/email/resend-inbound"),
      tick: await import("@/lib/tick"),
    };
    mods.deliver.setMailProvider(fake);
  }, 60_000);

  afterAll(async () => {
    const sql = await mods.db.db();
    if (sql && created.length) await sql.query(`DELETE FROM runs WHERE id = ANY($1::text[])`, [created]);
  }, 60_000);

  const sql = async () => (await mods.db.db())!;

  it("creates a live run and queues one invite per guest", async () => {
    const res = await mods.runs.createRun(
      { bytes: workbook([["A", "Asha", "asha@bb-test.co", "yes"], ["B", "Bala", "bala@bb-test.co", ""], ["C", "Chitra", "chitra@bb-test.co", ""], ["X", "Ex", "ex@example.com", ""]]), fileName: null, mode: null, replies: null, transport: "binary", error: null },
      { base: "https://t", client: `test-${Date.now()}`, now: Date.now() },
    );
    expect(res.status).toBe(200);
    runId = res.payload.run_id as string;
    created.push(runId);
    expect(res.payload.emails).toEqual({ pending: 3, simulated: 1 });
  }, 60_000);

  it("concurrent deliveries never double-send", async () => {
    const s = await sql();
    const [a, b, c] = await Promise.all([mods.deliver.deliverRun(s, runId), mods.deliver.deliverRun(s, runId), mods.deliver.deliverRun(s, runId)]);
    expect(a.sent + b.sent + c.sent).toBe(3);
    expect(fake.sent.map((m) => m.to).sort()).toEqual(["asha@bb-test.co", "bala@bb-test.co", "chitra@bb-test.co"]);
    expect(fake.sent.every((m) => m.subject === "[EV-T1] RSVP: DB Test Dinner")).toBe(true);
    expect(fake.sent.every((m) => /^r[0-9a-z]{14}@in\.bb-test\.co$/.test(m.replyTo ?? ""))).toBe(true);
    const again = await mods.deliver.deliverRun(s, runId);
    expect(again.sent).toBe(0);
  }, 60_000);

  it("routes replies by token, by In-Reply-To, and by sender; stores unmatched", async () => {
    const s = await sql();
    const toAsha = fake.sent.find((m) => m.to === "asha@bb-test.co")!;
    const toBala = fake.sent.find((m) => m.to === "bala@bb-test.co")!;
    const now = Date.now();
    const r1 = await mods.inbound.ingestInbound(s, { provider_msg_id: `t:${now}:1`, from: "Asha <asha@bb-test.co>", to: [toAsha.replyTo!], subject: "Re: RSVP", text: "Yes! 2 of us, both veg", headers: {}, received_at: now });
    expect(r1.route).toMatchObject({ run_id: runId, guest_id: "A", method: "reply_token" });
    const r2 = await mods.inbound.ingestInbound(s, { provider_msg_id: `t:${now}:2`, from: "someone@else.co", to: ["rsvp@gmail.com"], subject: "Re: RSVP", text: "Sorry, can't make it", headers: { "in-reply-to": toBala.messageId }, received_at: now + 1 });
    expect(r2.route).toMatchObject({ guest_id: "B", method: "in_reply_to" });
    const r3 = await mods.inbound.ingestInbound(s, { provider_msg_id: `t:${now}:3`, from: "chitra@bb-test.co", to: ["nobody@x.co"], subject: "hello", text: "maybe, let me check", headers: {}, received_at: now + 2 });
    expect(r3.route).toMatchObject({ guest_id: "C", method: "sender" });
    const r4 = await mods.inbound.ingestInbound(s, { provider_msg_id: `t:${now}:4`, from: "stranger@nowhere.co", to: ["x@y.co"], subject: "spam", text: "hi", headers: {}, received_at: now + 3 });
    expect(r4.route.method).toBe("unmatched");
    expect(r4.outcome).toBe("unmatched");
    const dup = await mods.inbound.ingestInbound(s, { provider_msg_id: `t:${now}:1`, from: "asha@bb-test.co", to: [toAsha.replyTo!], subject: "Re: RSVP", text: "Yes!", headers: {}, received_at: now });
    expect(dup.duplicate).toBe(true);
    await s.query(`DELETE FROM inbound WHERE provider_msg_id = $1`, [`t:${now}:4`]);
  }, 60_000);

  it("the tick applies replies once and sends acknowledgement and clarification", async () => {
    const s = await sql();
    fake.sent = [];
    const t1 = await mods.tick.tickRun(s, runId);
    expect(t1.replies_applied).toBe(3);
    expect(t1.delivery?.sent).toBe(2);
    expect(fake.sent.map((m) => m.subject).sort()).toEqual(["[EV-T1] Got your reply: DB Test Dinner", "[EV-T1] Quick clarification: DB Test Dinner"]);
    const t2 = await mods.tick.tickRun(s, runId);
    expect(t2.replies_applied).toBe(0);
    expect(t2.delivery?.sent ?? 0).toBe(0);
    const run = await mods.Q.getRun(s, runId);
    expect(run?.state?.guests.map((g) => g.state)).toEqual(["CONFIRMED_YES", "CONFIRMED_NO", "CLARIFY_SENT", "PENDING"]);
  }, 60_000);

  it("a failed send is retried, then succeeds exactly once", async () => {
    const s = await sql();
    fake.sent = [];
    fake.failNext = 1;
    // Simulate a fresh reply so there is something to send.
    await mods.inbound.ingestInbound(s, { provider_msg_id: `t:${Date.now()}:5`, from: "asha@bb-test.co", to: ["x@y.co"], subject: "Re", text: "Count me in, one vegan too", headers: {}, received_at: Date.now() });
    const t = await mods.tick.tickRun(s, runId);
    expect(t.delivery?.retry).toBe(1);
    const d2 = await mods.deliver.deliverRun(s, runId);
    expect(d2.sent).toBe(1);
    expect(fake.sent).toHaveLength(1);
  }, 60_000);

  it("a row abandoned mid-send becomes 'unknown' and is never resent", async () => {
    const s = await sql();
    await s.query(
      `INSERT INTO outbox (run_id, key, kind, guest_id, to_addr, subject, status, claimed_until, attempts) VALUES ($1, 'got_reply:C:99', 'got_reply', 'C', 'chitra@bb-test.co', 'x', 'sending', now() - interval '1 minute', 1)`,
      [runId],
    );
    fake.sent = [];
    const d = await mods.deliver.deliverRun(s, runId);
    expect(d.unknown).toBe(1);
    expect(fake.sent).toHaveLength(0);
  }, 60_000);

  it("force close sends the final report (byte-identical to the stored report) and seat confirmations", async () => {
    const s = await sql();
    fake.sent = [];
    const t = await mods.tick.tickRun(s, runId, Date.now(), { forceClose: true });
    expect(t.closed).toBe(true);
    const run = await mods.Q.getRun(s, runId);
    expect(run?.status).toBe("CLOSED");
    const final = fake.sent.find((m) => m.subject === "[EV-T1] Final headcount")!;
    expect(final.to).toBe("host@bb-test.co");
    expect(final.text).toBe(run?.final_report);
    expect(final.text).toBe("A | ATTENDING | 2\nB | DECLINED | 0\nC | NO_REPLY | 0\nX | NO_REPLY | 0\n\nTOTAL HEADCOUNT: 2\n\nDIETARY REQUIREMENTS:\nVEGAN: 1");
    expect(fake.sent.find((m) => m.subject.includes("You're confirmed"))?.to).toBe("asha@bb-test.co");
    // Nobody declined or opted out is mailed at close; the example.com guest is simulated.
    expect(fake.sent.map((m) => m.to)).not.toContain("bala@bb-test.co");
    expect(fake.sent.map((m) => m.to)).not.toContain("ex@example.com");
    const t2 = await mods.tick.tickRun(s, runId);
    expect(t2.skipped).toBeDefined();
  }, 60_000);

  it("an unreplied VIP at close gets a separate ESCALATION email", async () => {
    const res = await mods.runs.createRun(
      { bytes: workbook([["V1", "Vip One", "vip1@bb-test.co", "yes"], ["N1", "Norm", "n1@bb-test.co", ""]]), fileName: null, mode: null, replies: null, transport: "binary", error: null },
      { base: "https://t", client: `test-${Date.now()}`, now: Date.now() },
    );
    const id = res.payload.run_id as string;
    created.push(id);
    const s = await sql();
    fake.sent = [];
    await mods.tick.tickRun(s, id, Date.now(), { forceClose: true });
    const subjects = fake.sent.map((m) => m.subject);
    expect(subjects).toContain("[EV-T1] ESCALATION [V1]");
    expect(subjects).toContain("[EV-T1] Final headcount");
    expect(fake.sent.find((m) => m.subject === "[EV-T1] ESCALATION [V1]")?.to).toBe("host@bb-test.co");
  }, 60_000);
});
