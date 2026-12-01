// Guest emails go out in paced batches, one at a time, with a List-Unsubscribe header.
// Runs only with TEST_DATABASE_URL.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import * as XLSX from "xlsx";
import type { MailProvider, OutgoingMail } from "@/email/provider";

const URL_ = process.env.TEST_DATABASE_URL;
const d = URL_ ? describe : describe.skip;

class TimedMail implements MailProvider {
  readonly name = "timed";
  sent: { m: OutgoingMail; at: number }[] = [];
  inFlight = 0;
  maxInFlight = 0;
  configured() {
    return true;
  }
  async send(m: OutgoingMail) {
    this.inFlight++;
    this.maxInFlight = Math.max(this.maxInFlight, this.inFlight);
    await new Promise((r) => setTimeout(r, 20));
    this.sent.push({ m, at: Date.now() });
    this.inFlight--;
    return { messageId: m.messageId, accepted: true };
  }
}

d("paced delivery", () => {
  const mail = new TimedMail();
  let runId = "";
  let m: { db: typeof import("@/db/client"); runs: typeof import("@/lib/runs"); deliver: typeof import("@/email/deliver") };

  beforeAll(async () => {
    process.env.DATABASE_URL = URL_;
    process.env.RESEND_INBOUND_DOMAIN = "in.bb-test.co";
    m = { db: await import("@/db/client"), runs: await import("@/lib/runs"), deliver: await import("@/email/deliver") };
    m.deliver.setMailProvider(mail);
    const p = `pc${Date.now()}`;
    const rows: unknown[][] = [["guest_id", "name", "email", "vip"]];
    for (let i = 1; i <= 12; i++) rows.push([`G${i}`, `Guest ${i}`, `${p}-${i}@bb-test.co`, ""]);
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(rows), "Guests");
    XLSX.utils.book_append_sheet(
      wb,
      XLSX.utils.aoa_to_sheet([["event_id", "event_name", "venue_capacity", "host_email", "reminder_gap_minutes", "rsvp_window_minutes"], ["EV-P1", "Pacing Test", 50, `${p}-host@bb-test.co`, 15, 45]]),
      "Event",
    );
    const r = await m.runs.createRun(
      { bytes: new Uint8Array(XLSX.write(wb, { type: "buffer", bookType: "xlsx" }) as Buffer), fileName: null, mode: null, replies: null, transport: "binary", error: null },
      { base: "https://t", client: `pc-${Date.now()}`, now: Date.now() },
    );
    runId = r.payload.run_id as string;
  }, 90_000);

  afterAll(async () => {
    const s = (await m.db.db())!;
    await s.query(`DELETE FROM runs WHERE id = $1`, [runId]);
  }, 60_000);

  it("sends one at a time, in batches of 5 with a pause between batches", async () => {
    const s = (await m.db.db())!;
    const res = await m.deliver.deliverRun(s, runId, { batchSize: 5, pauseMs: 3000 });
    expect(res.sent).toBe(12);
    expect(mail.maxInFlight).toBe(1);
    // Gaps include DB round trips (network-dependent), so detect pauses relative to the median.
    const gaps = mail.sent.slice(1).map((x, i) => x.at - mail.sent[i].at);
    const median = [...gaps].sort((a, b) => a - b)[Math.floor(gaps.length / 2)];
    const pauses = gaps.map((g, i) => (g >= median + 2500 ? i + 1 : null)).filter((x) => x !== null);
    expect(pauses).toEqual([5, 10]); // pauses before the 6th and 11th emails
    expect(mail.sent[0].m.listUnsubscribe).toMatch(/^<mailto:r[0-9a-z]{14}@in\.bb-test\.co\?subject=STOP&body=STOP>$/);
  }, 90_000);

  it("leaves the rest queued when the time budget runs out", async () => {
    const s = (await m.db.db())!;
    await s.query(`UPDATE outbox SET status = 'pending', sent_at = NULL WHERE run_id = $1`, [runId]);
    mail.sent = [];
    // A 1ms budget: the first email always goes, everything after it is deferred.
    const res = await m.deliver.deliverRun(s, runId, { batchSize: 5, pauseMs: 400, budgetMs: 1 });
    expect(res.sent).toBe(1);
    expect(res.deferred).toBe(11);
    const left = (await s.query(`SELECT count(*)::int AS n FROM outbox WHERE run_id = $1 AND status = 'pending'`, [runId])) as { n: number }[];
    expect(left[0].n).toBe(11);
  }, 90_000);
});
