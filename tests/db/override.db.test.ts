// Host override against Postgres: audit row, eval correction, no email. Runs only with
// TEST_DATABASE_URL (npm run test:db).
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import * as XLSX from "xlsx";
import type { MailProvider, OutgoingMail } from "@/email/provider";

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

d("host override", () => {
  const fake = new FakeMail();
  let runId = "";
  let m: {
    db: typeof import("@/db/client");
    runs: typeof import("@/lib/runs");
    deliver: typeof import("@/email/deliver");
    inbound: typeof import("@/email/resend-inbound");
    tick: typeof import("@/lib/tick");
    override: typeof import("@/lib/override");
  };
  const sql = async () => (await m.db.db())!;

  beforeAll(async () => {
    process.env.DATABASE_URL = URL_;
    m = {
      db: await import("@/db/client"),
      runs: await import("@/lib/runs"),
      deliver: await import("@/email/deliver"),
      inbound: await import("@/email/resend-inbound"),
      tick: await import("@/lib/tick"),
      override: await import("@/lib/override"),
    };
    m.deliver.setMailProvider(fake);
    const wb = XLSX.utils.book_new();
    const p = `ov${Date.now()}`;
    XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet([["guest_id", "name", "email", "vip"], ["A", "Asha", `${p}-a@bb-test.co`, ""], ["B", "Bala", `${p}-b@bb-test.co`, ""]]), "Guests");
    XLSX.utils.book_append_sheet(
      wb,
      XLSX.utils.aoa_to_sheet([["event_id", "event_name", "venue_capacity", "host_email", "reminder_gap_minutes", "rsvp_window_minutes"], ["EV-O1", "Override Test", 10, `${p}-host@bb-test.co`, 15, 45]]),
      "Event",
    );
    const r = await m.runs.createRun(
      { bytes: new Uint8Array(XLSX.write(wb, { type: "buffer", bookType: "xlsx" }) as Buffer), fileName: null, mode: null, replies: null, transport: "binary", error: null },
      { base: "https://t", client: `ov-${Date.now()}`, now: Date.now() },
    );
    runId = r.payload.run_id as string;
    const s = await sql();
    await m.deliver.deliverRun(s, runId);
    const email = (await s.query(`SELECT email FROM guests WHERE run_id = $1 AND guest_id = 'A'`, [runId])) as { email: string }[];
    await m.inbound.ingestInbound(s, { provider_msg_id: `ov:${Date.now()}`, from: email[0].email, to: ["x@y.co"], subject: "Re", text: "I'll try to make it with my wife", headers: {}, received_at: Date.now() });
    await m.tick.tickRun(s, runId);
  }, 90_000);

  afterAll(async () => {
    const s = await sql();
    await s.query(`DELETE FROM corrections WHERE run_id = $1`, [runId]);
    await s.query(`DELETE FROM runs WHERE id = $1`, [runId]);
  }, 60_000);

  it("corrects the unclear reply, audits it, stores an eval correction, sends nothing", async () => {
    const s = await sql();
    const before = ((await s.query(`SELECT count(*)::int AS n FROM outbox WHERE run_id = $1`, [runId])) as { n: number }[])[0].n;
    fake.sent = [];
    const r = await m.override.overrideGuest(s, runId, { guest_id: "a", status: "ATTENDING", plus_ones: 1, note: "called her", actor: "Priya (host)" });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.from).toEqual({ state: "CLARIFY_SENT", plus_ones: 0 });
    expect(r.to).toEqual({ state: "CONFIRMED_YES", plus_ones: 1 });
    expect(r.correction).toBe(true);

    const after = ((await s.query(`SELECT count(*)::int AS n FROM outbox WHERE run_id = $1`, [runId])) as { n: number }[])[0].n;
    expect(after).toBe(before);
    await m.deliver.deliverRun(s, runId);
    expect(fake.sent).toHaveLength(0);

    const audit = await m.override.listOverrides(s, runId);
    expect(audit).toHaveLength(1);
    expect(audit[0]).toMatchObject({ guest_id: "A", actor: "Priya (host)", from_state: "CLARIFY_SENT", to_state: "CONFIRMED_YES", to_plus_ones: 1, note: "called her", correction: true });
    expect(audit[0].classification?.intent).toBe("UNCLEAR");

    const corr = (await s.query(`SELECT reply_text, expected_intent, expected_plus_ones, predicted FROM corrections WHERE run_id = $1`, [runId])) as {
      reply_text: string;
      expected_intent: string;
      expected_plus_ones: number;
      predicted: { intent: string };
    }[];
    expect(corr).toEqual([{ reply_text: "I'll try to make it with my wife", expected_intent: "ATTENDING", expected_plus_ones: 1, predicted: expect.objectContaining({ intent: "UNCLEAR" }) }]);

    const run = (await s.query(`SELECT state FROM runs WHERE id = $1`, [runId])) as { state: { guests: { guest_id: string; state: string; plus_ones: number }[] } }[];
    expect(run[0].state.guests[0]).toMatchObject({ state: "CONFIRMED_YES", plus_ones: 1 });
  }, 90_000);

  it("a guest with no reply can be overridden (audited) but yields no eval correction", async () => {
    const s = await sql();
    const r = await m.override.overrideGuest(s, runId, { guest_id: "B", status: "DECLINED", actor: "host" });
    expect(r.ok && r.correction).toBe(false);
  }, 60_000);

  it("refuses once the window has closed", async () => {
    const s = await sql();
    await m.tick.tickRun(s, runId, Date.now(), { forceClose: true });
    const r = await m.override.overrideGuest(s, runId, { guest_id: "B", status: "ATTENDING", actor: "host" });
    expect(r.ok).toBe(false);
  }, 60_000);
});
