// Test harness: inject a reply as if the guest had emailed it. It goes through the identical
// classify → store → processRun path as a real inbound email (only the transport differs).
import { randomUUID } from "node:crypto";
import { db } from "@/db/client";
import * as Q from "@/db/queries";
import { ingestInbound } from "@/email/resend-inbound";
import { baseUrl, json, withBoundary } from "@/lib/http";
import { loadRunPayload } from "@/lib/runs";
import { tickRun } from "@/lib/tick";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

export const POST = withBoundary(async (req: Request) => {
  let body: Record<string, unknown> = {};
  try {
    const ct = req.headers.get("content-type") ?? "";
    body = ct.includes("json") ? await req.json() : Object.fromEntries((await req.formData()).entries());
  } catch {
    body = {};
  }
  const runId = String(body.run_id ?? "").trim();
  const guestId = String(body.guest_id ?? "").trim();
  const text = String(body.reply_text ?? body.text ?? "");
  if (!runId || !guestId) return json({ ok: false, message: "run_id and guest_id are required.", errors: [{ code: "BAD_REQUEST", severity: "error", message: "run_id and guest_id are required." }] }, 400);

  const sql = await db();
  if (!sql) return json({ ok: false, message: "Database unavailable." }, 200);
  const run = await Q.getRun(sql, runId);
  const guest = run?.state?.guests.find((g) => g.guest_id.toLowerCase() === guestId.toLowerCase());
  if (!run || !guest) return json({ ok: false, message: `No guest ${guestId} in run ${runId}.`, errors: [{ code: "NOT_FOUND", severity: "error", message: "Unknown run or guest." }] }, 404);
  if (run.mode !== "live") return json({ ok: false, message: "Direct-mode runs are already final; simulate replies on a live run." }, 400);

  const tokens = await Q.getGuestTokens(sql, runId);
  const token = tokens.get(guest.guest_id);
  const res = await ingestInbound(
    sql,
    {
      provider_msg_id: `sim:${randomUUID()}`,
      from: guest.email,
      to: [token ? `${token}@${process.env.RESEND_INBOUND_DOMAIN ?? "simulated.invalid"}` : "simulated@simulated.invalid"],
      subject: `Re: [${run.event_id}] RSVP: ${run.event_name}`,
      text,
      headers: {},
      received_at: Date.now(),
    },
    "simulated",
  );
  // Wait briefly if a concurrent tick holds the run, so the harness shows the reply applied.
  const tick = await tickRun(sql, runId, Date.now(), { waitForLeaseMs: 8000 });
  const { payload } = await loadRunPayload(runId, baseUrl(req));
  return json({ ok: true, simulated: true, match: res.route.method, tick, run: payload });
});
