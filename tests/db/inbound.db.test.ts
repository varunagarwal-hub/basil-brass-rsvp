// Two inbound channels, one pipeline: a reply that arrives by Resend webhook AND Gmail IMAP
// (same RFC Message-ID) is processed exactly once; an automated responder carrying a real
// answer is processed; a pure out-of-office is set aside. Runs only with TEST_DATABASE_URL.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import * as XLSX from "xlsx";
import type { InboundMail, MailProvider, OutgoingMail } from "@/email/provider";

const URL_ = process.env.TEST_DATABASE_URL;
const d = URL_ ? describe : describe.skip;

class FakeMail implements MailProvider {
  readonly name = "fake";
  sent: OutgoingMail[] = [];
  configured() {
    return true;
  }
  async send(m: OutgoingMail) {
    this.sent.push(m);
    return { messageId: m.messageId, accepted: true };
  }
}

d("inbound channels", () => {
  const fake = new FakeMail();
  const p = `in${Date.now()}`;
  let runId = "";
  let m: {
    db: typeof import("@/db/client");
    runs: typeof import("@/lib/runs");
    deliver: typeof import("@/email/deliver");
    inbound: typeof import("@/email/resend-inbound");
    tick: typeof import("@/lib/tick");
  };
  const sql = async () => (await m.db.db())!;
  const mail = (over: Partial<InboundMail>): InboundMail => ({
    provider_msg_id: `x:${Math.random()}`,
    from: `${p}-a@bb-test.co`,
    to: ["rsvp@gmail.com"],
    subject: "Re: [EV-I1] RSVP: Inbound Test",
    text: "",
    headers: {},
    received_at: Date.now(),
    ...over,
  });

  beforeAll(async () => {
    process.env.DATABASE_URL = URL_;
    m = {
      db: await import("@/db/client"),
      runs: await import("@/lib/runs"),
      deliver: await import("@/email/deliver"),
      inbound: await import("@/email/resend-inbound"),
      tick: await import("@/lib/tick"),
    };
    m.deliver.setMailProvider(fake);
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(
      wb,
      XLSX.utils.aoa_to_sheet([["guest_id", "name", "email", "vip"], ["A", "Asha", `${p}-a@bb-test.co`, ""], ["B", "Bala", `${p}-b@bb-test.co`, ""], ["C", "Chitra", `${p}-c@bb-test.co`, ""]]),
      "Guests",
    );
    XLSX.utils.book_append_sheet(
      wb,
      XLSX.utils.aoa_to_sheet([["event_id", "event_name", "venue_capacity", "host_email", "reminder_gap_minutes", "rsvp_window_minutes"], ["EV-I1", "Inbound Test", 10, `${p}-host@bb-test.co`, 15, 45]]),
      "Event",
    );
    const r = await m.runs.createRun(
      { bytes: new Uint8Array(XLSX.write(wb, { type: "buffer", bookType: "xlsx" }) as Buffer), fileName: null, mode: null, replies: null, transport: "binary", error: null },
      { base: "https://t", client: `in-${Date.now()}`, now: Date.now() },
    );
    runId = r.payload.run_id as string;
    await m.deliver.deliverRun(await sql(), runId);
  }, 90_000);

  afterAll(async () => {
    const s = await sql();
    await s.query(`DELETE FROM runs WHERE id = $1`, [runId]);
  }, 60_000);

  it("the same reply on both channels (same Message-ID) is processed exactly once", async () => {
    const s = await sql();
    const msgId = `<CAB${Date.now()}@mail.gmail.com>`;
    const invite = fake.sent.find((x) => x.to === `${p}-a@bb-test.co`)!;
    // Webhook copy: addressed to the reply token.
    const viaWebhook = await m.inbound.ingestInbound(s, mail({ provider_msg_id: `resend:${Date.now()}`, message_id: msgId, to: [invite.replyTo ?? "x@y.co"], text: "Count me in, +1" }));
    // IMAP copy of the same message (e.g. the guest also cc'd the From address).
    const viaImap = await m.inbound.ingestInbound(s, mail({ provider_msg_id: `imap:1:${Date.now()}`, message_id: msgId.toLowerCase(), headers: { "in-reply-to": invite.messageId }, text: "Count me in, +1" }));
    expect(viaWebhook.duplicate).toBe(false);
    expect(viaImap.duplicate).toBe(true);
    const t = await m.tick.tickRun(s, runId);
    expect(t.replies_applied).toBe(1);
    const rows = (await s.query(`SELECT count(*)::int AS n FROM inbound WHERE run_id = $1 AND guest_id = 'A'`, [runId])) as { n: number }[];
    expect(rows[0].n).toBe(1);
  }, 90_000);

  it("a reply sent to the From address (IMAP channel, no token) routes by In-Reply-To", async () => {
    const s = await sql();
    const invite = fake.sent.find((x) => x.to === `${p}-b@bb-test.co`)!;
    const r = await m.inbound.ingestInbound(
      s,
      mail({ provider_msg_id: `imap:1:${Date.now()}b`, message_id: `<b${Date.now()}@x.co>`, from: "someone-else@forwarded.co", headers: { "in-reply-to": invite.messageId }, text: "Sorry, can't make it" }),
    );
    expect(r.route).toMatchObject({ guest_id: "B", method: "in_reply_to" });
  }, 60_000);

  it("an automated responder (Auto-Submitted) with a clear 'Yes, I'll be there, +1' is processed", async () => {
    const s = await sql();
    const r = await m.inbound.ingestInbound(
      s,
      mail({
        from: `${p}-c@bb-test.co`,
        message_id: `<auto${Date.now()}@bot.co>`,
        subject: "Automatic reply: [EV-I1] RSVP: Inbound Test",
        headers: { "auto-submitted": "auto-replied", "x-autoreply": "yes" },
        text: "Yes, I'll be there, +1",
      }),
    );
    expect(r.outcome).toBe("queued");
    const t = await m.tick.tickRun(s, runId);
    expect(t.replies_applied).toBe(2); // B's decline and C's automated yes
    const run = (await s.query(`SELECT state FROM runs WHERE id = $1`, [runId])) as { state: { guests: { guest_id: string; state: string; plus_ones: number }[] } }[];
    expect(run[0].state.guests.find((g) => g.guest_id === "C")).toMatchObject({ state: "CONFIRMED_YES", plus_ones: 1 });
  }, 90_000);

  it("a pure out-of-office is set aside and changes nothing", async () => {
    const s = await sql();
    const r = await m.inbound.ingestInbound(
      s,
      mail({ from: `${p}-c@bb-test.co`, message_id: `<ooo${Date.now()}@x.co>`, subject: "Out of office", headers: { "auto-submitted": "auto-replied" }, text: "I am out of the office until Monday with limited access to email." }),
    );
    expect(r.outcome).toBe("ignored_auto_reply");
  }, 60_000);
});

d("end-of-run purge", () => {
  it("drops non-RSVP messages at close and keeps real replies", async () => {
    process.env.DATABASE_URL = URL_;
    const { db } = await import("@/db/client");
    const { purgeNonRsvpInbound } = await import("@/lib/runs");
    const s = (await db())!;
    const id = `purge${Date.now()}`.slice(0, 20);
    await s.query(`INSERT INTO runs (id, mode, status, validation) VALUES ($1, 'live', 'CLOSED', '{}'::jsonb)`, [id]);
    const ins = (pid: string, outcome: string, cls: unknown) =>
      s.query(`INSERT INTO inbound (provider_msg_id, run_id, guest_id, source, body, outcome, classification) VALUES ($1, $2, 'A', 'email', 'x', $3, $4::jsonb)`, [
        `${id}:${pid}`,
        id,
        outcome,
        cls === null ? null : JSON.stringify(cls),
      ]);
    await ins("before", "ignored_before_start", { intent: "UNCLEAR", plus_ones: null, dietary: null });
    await ins("ooo", "ignored_auto_reply", null);
    await ins("noise", "ignored_unclear_kept_answer", { intent: "UNCLEAR", plus_ones: null, dietary: null });
    await ins("keep-yes", "confirmed", { intent: "ATTENDING", plus_ones: 1, dietary: {} });
    await ins("keep-clarify", "clarify_sent", { intent: "UNCLEAR", plus_ones: null, dietary: null });
    await ins("keep-update", "ignored_unclear_kept_answer", { intent: "UNCLEAR", plus_ones: 2, dietary: null });
    expect(await purgeNonRsvpInbound(s, id)).toBe(3);
    const left = (await s.query(`SELECT provider_msg_id FROM inbound WHERE run_id = $1 ORDER BY id`, [id])) as { provider_msg_id: string }[];
    expect(left.map((r) => r.provider_msg_id.split(":")[1])).toEqual(["keep-yes", "keep-clarify", "keep-update"]);
    await s.query(`DELETE FROM runs WHERE id = $1`, [id]);
  }, 60_000);
});
