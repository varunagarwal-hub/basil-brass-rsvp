// Kill switch and per-run abort against real Postgres (fake mail provider). Runs only with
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

function workbook(prefix: string): Uint8Array {
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(
    wb,
    XLSX.utils.aoa_to_sheet([["guest_id", "name", "email", "vip"], ["A", "Asha", `${prefix}-a@bb-test.co`, ""], ["B", "Bala", `${prefix}-b@bb-test.co`, "yes"]]),
    "Guests",
  );
  XLSX.utils.book_append_sheet(
    wb,
    XLSX.utils.aoa_to_sheet([["event_id", "event_name", "venue_capacity", "host_email", "reminder_gap_minutes", "rsvp_window_minutes"], ["EV-K1", "Kill Switch Test", 10, `${prefix}-host@bb-test.co`, 15, 45]]),
    "Event",
  );
  return new Uint8Array(XLSX.write(wb, { type: "buffer", bookType: "xlsx" }) as Buffer);
}

d("kill switch and abort", () => {
  const fake = new FakeMail();
  const created: string[] = [];
  let m: {
    db: typeof import("@/db/client");
    runs: typeof import("@/lib/runs");
    deliver: typeof import("@/email/deliver");
    inbound: typeof import("@/email/resend-inbound");
    tick: typeof import("@/lib/tick");
    flags: typeof import("@/lib/flags");
    abort: typeof import("@/lib/abort");
  };
  const sql = async () => (await m.db.db())!;
  const make = async (p: string) => {
    const r = await m.runs.createRun(
      { bytes: workbook(p), fileName: null, mode: null, replies: null, transport: "binary", error: null },
      { base: "https://t", client: `ks-${Date.now()}-${p}`, now: Date.now() },
    );
    created.push(r.payload.run_id as string);
    return r.payload.run_id as string;
  };
  const statuses = async (runId: string) =>
    ((await (await sql()).query(`SELECT kind, status FROM outbox WHERE run_id = $1 ORDER BY id`, [runId])) as { kind: string; status: string }[]).map((r) => `${r.kind}:${r.status}`);

  beforeAll(async () => {
    process.env.DATABASE_URL = URL_;
    m = {
      db: await import("@/db/client"),
      runs: await import("@/lib/runs"),
      deliver: await import("@/email/deliver"),
      inbound: await import("@/email/resend-inbound"),
      tick: await import("@/lib/tick"),
      flags: await import("@/lib/flags"),
      abort: await import("@/lib/abort"),
    };
    m.deliver.setMailProvider(fake);
  }, 60_000);

  afterAll(async () => {
    const s = await sql();
    await m.flags.setSendingPaused(s, false, "test-cleanup");
    if (created.length) await s.query(`DELETE FROM runs WHERE id = ANY($1::text[])`, [created]);
  }, 60_000);

  it("paused: nothing is sent, rows stay queued, replies are still processed; resume sends", async () => {
    const s = await sql();
    await m.flags.setSendingPaused(s, true, "test");
    const id = await make(`p${Date.now()}`);
    fake.sent = [];
    const d1 = await m.deliver.deliverRun(s, id);
    expect(d1.skipped).toBe("sending paused");
    expect(fake.sent).toHaveLength(0);
    expect(await statuses(id)).toEqual(["invite:pending", "invite:pending"]);

    // We stop sending, not thinking.
    await m.inbound.ingestInbound(s, { provider_msg_id: `ks:${Date.now()}`, from: "x@y.co", to: ["nobody@x.co"], subject: "Re", text: "Count me in", headers: {}, received_at: Date.now() }).catch(() => undefined);
    const run = (await s.query(`SELECT g.email FROM guests g WHERE g.run_id = $1 AND g.guest_id = 'A'`, [id])) as { email: string }[];
    await m.inbound.ingestInbound(s, { provider_msg_id: `ks2:${Date.now()}`, from: run[0].email, to: ["nobody@x.co"], subject: "Re", text: "Count me in", headers: {}, received_at: Date.now() });
    const t = await m.tick.tickRun(s, id);
    expect(t.replies_applied).toBe(1);
    expect(t.delivery?.skipped).toBe("sending paused");
    expect(fake.sent).toHaveLength(0);

    await m.flags.setSendingPaused(s, false, "test");
    const d2 = await m.deliver.deliverRun(s, id);
    expect(d2.sent).toBe(3); // two invites + the acknowledgement
    expect(fake.sent).toHaveLength(3);
  }, 90_000);

  it("abort: queued guest emails are cancelled, new ones too; the host still gets the final report", async () => {
    const s = await sql();
    await m.flags.setSendingPaused(s, false, "test");
    const id = await make(`a${Date.now()}`);
    const r = await m.abort.abortRunGuestMail(s, id, "test");
    expect(r.cancelled).toBe(2);
    fake.sent = [];
    await m.deliver.deliverRun(s, id);
    expect(fake.sent).toHaveLength(0);
    await m.tick.tickRun(s, id, Date.now(), { forceClose: true });
    expect(fake.sent.map((x) => x.subject).sort()).toEqual(["[EV-K1] ESCALATION [B]", "[EV-K1] Final headcount"]);
    expect((await statuses(id)).filter((x) => x.startsWith("invite") || x.startsWith("seat") || x.startsWith("waitlist"))).toEqual(["invite:cancelled", "invite:cancelled"]);
  }, 90_000);
});
