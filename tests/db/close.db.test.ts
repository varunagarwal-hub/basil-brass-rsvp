// The close is airtight: a reply received before the window closed is always counted, even
// when it reaches us only on the closing tick (IMAP) or lands mid-close. Runs only with
// TEST_DATABASE_URL (npm run test:db), against an isolated branch.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import * as XLSX from "xlsx";
import type { InboundMail, MailProvider, OutgoingMail } from "@/email/provider";
import type { RunState } from "@/engine/types";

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

d("airtight close", () => {
  const fake = new FakeMail();
  const created: string[] = [];
  let m: {
    db: typeof import("@/db/client");
    runs: typeof import("@/lib/runs");
    deliver: typeof import("@/email/deliver");
    inbound: typeof import("@/email/resend-inbound");
    http: typeof import("@/lib/http");
  };
  const sql = async () => (await m.db.db())!;

  async function makeRun(tag: string) {
    const p = `${tag}${Date.now()}`;
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet([["guest_id", "name", "email", "vip"], ["A", "Asha", `${p}-a@bb-test.co`, ""], ["B", "Bala", `${p}-b@bb-test.co`, ""]]), "Guests");
    XLSX.utils.book_append_sheet(
      wb,
      XLSX.utils.aoa_to_sheet([["event_id", "event_name", "venue_capacity", "host_email", "reminder_gap_minutes", "rsvp_window_minutes"], ["EV-C1", "Close Test", 10, `${p}-host@bb-test.co`, 3, 6]]),
      "Event",
    );
    const r = await m.runs.createRun(
      { bytes: new Uint8Array(XLSX.write(wb, { type: "buffer", bookType: "xlsx" }) as Buffer), fileName: null, mode: null, replies: null, transport: "binary", error: null },
      { base: "https://t", client: `close-${Date.now()}`, now: Date.now() },
    );
    const id = r.payload.run_id as string;
    created.push(id);
    const s = await sql();
    await m.deliver.deliverRun(s, id);
    const run = (await s.query(`SELECT state FROM runs WHERE id = $1`, [id])) as { state: RunState }[];
    return { id, p, closesAt: run[0].state.closes_at };
  }

  const reply = (p: string, guest: "a" | "b", text: string, receivedAt: number, channel = "imap"): InboundMail => ({
    provider_msg_id: `${channel}:${p}:${guest}:${receivedAt}`,
    message_id: `<${p}-${guest}-${receivedAt}@guest.mail>`,
    from: `${p}-${guest}@bb-test.co`,
    to: ["rsvp@gmail.com"],
    subject: "Re: [EV-C1] RSVP: Close Test",
    text,
    headers: {},
    received_at: receivedAt,
  });

  const guests = async (id: string) =>
    ((await (await sql()).query(`SELECT state, status FROM runs WHERE id = $1`, [id])) as { state: RunState; status: string }[])[0];

  beforeAll(async () => {
    process.env.DATABASE_URL = URL_;
    m = {
      db: await import("@/db/client"),
      runs: await import("@/lib/runs"),
      deliver: await import("@/email/deliver"),
      inbound: await import("@/email/resend-inbound"),
      http: await import("@/lib/http"),
    };
    m.deliver.setMailProvider(fake);
  }, 60_000);

  afterAll(async () => {
    const s = await sql();
    if (created.length) await s.query(`DELETE FROM runs WHERE id = ANY($1::text[])`, [created]);
  }, 60_000);

  it("an IMAP reply received 5 s before close, visible only on the closing tick, is counted", async () => {
    const s = await sql();
    const { id, p, closesAt } = await makeRun("imap");
    const calls: boolean[] = [];
    // A fake inbox: the reply is in Gmail (received 5 s before close) but the normal poll is
    // throttled, so only a forced poll sees it.
    m.runs.setInboxPoller(async (db, opts) => {
      calls.push(Boolean(opts.force));
      if (opts.force) await m.inbound.ingestInbound(db, reply(p, "a", "Yes, I'll be there, +1", closesAt - 5_000));
      return { polled: true };
    });

    // A tick shortly before close: nothing pulled (throttled), A still pending.
    const before = await m.runs.processRun(s, id, closesAt - 2_000, m.http.newOwner());
    expect(before.closed).toBe(false);
    expect((await guests(id)).state.guests[0].state).toBe("PENDING");

    // The closing tick: forced poll -> ingest -> apply -> allocate -> close.
    const close = await m.runs.processRun(s, id, closesAt + 1_000, m.http.newOwner());
    expect(calls).toEqual([true]); // only the closing tick polled, and it forced the poll
    expect(close.closed).toBe(true);
    expect(close.replies_applied).toBe(1);
    const g = await guests(id);
    expect(g.status).toBe("CLOSED");
    expect(g.state.guests[0]).toMatchObject({ guest_id: "A", state: "CONFIRMED_YES", plus_ones: 1 });
    const fin = (await s.query(`SELECT final_report FROM runs WHERE id = $1`, [id])) as { final_report: string }[];
    expect(fin[0].final_report.split("\n")[0]).toBe("A | ATTENDING | 2");
    expect(fin[0].final_report).toContain("TOTAL HEADCOUNT: 2");
  }, 120_000);

  it("a reply that lands mid-close (after the pending list, before commit) aborts the close; the redo counts it", async () => {
    const s = await sql();
    const { id, p, closesAt } = await makeRun("race");
    m.runs.setInboxPoller(async () => ({ polled: true }));
    let injected = false;
    const close = await m.runs.processRun(s, id, closesAt + 1_000, m.http.newOwner(), {
      __beforeCommit: async () => {
        if (injected) return;
        injected = true;
        await m.inbound.ingestInbound(s, reply(p, "b", "Count me in", closesAt - 2_000, "resend"));
      },
    });
    expect(close.closed).toBe(true);
    expect(close.close_retries).toBe(1);
    const g = await guests(id);
    expect(g.state.guests[1]).toMatchObject({ guest_id: "B", state: "CONFIRMED_YES" });
    const pending = (await s.query(`SELECT count(*)::int AS n FROM inbound WHERE run_id = $1 AND processed_at IS NULL`, [id])) as { n: number }[];
    expect(pending[0].n).toBe(0);
  }, 120_000);

  it("a reply arriving after the close committed is recorded as late, visibly, and not applied", async () => {
    const s = await sql();
    const { id, p, closesAt } = await makeRun("late");
    m.runs.setInboxPoller(async () => ({ polled: true }));
    await m.runs.processRun(s, id, closesAt + 1_000, m.http.newOwner());
    const r = await m.inbound.ingestInbound(s, reply(p, "a", "Yes please", closesAt + 30_000, "resend"));
    expect(r.outcome).toBe("ignored_after_close");
    expect((await guests(id)).state.guests[0].state).toBe("PENDING");
    const row = (await s.query(`SELECT outcome, processed_at FROM inbound WHERE run_id = $1`, [id])) as { outcome: string; processed_at: string | null }[];
    expect(row).toEqual([expect.objectContaining({ outcome: "ignored_after_close" })]);
    expect(row[0].processed_at).not.toBeNull();
  }, 120_000);
});
