// Resend inbound webhook. Order: verify the signature, then fetch, route, store and process.
// Nothing in the payload is acted on before verification. Always 200, or Resend retries
// forever.
import { db } from "@/db/client";
import { fetchInbound, ingestInbound, verifyWebhook } from "@/email/resend-inbound";
import { tickRun } from "@/lib/tick";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

const ok = (body: Record<string, unknown>) =>
  new Response(JSON.stringify({ ok: true, ...body }), { status: 200, headers: { "content-type": "application/json" } });

export async function POST(req: Request) {
  try {
    const raw = await req.text();
    const v = verifyWebhook(raw, req.headers);
    if (!v.ok) {
      if (v.reason === "bad signature") console.warn("[inbound] rejected: bad signature");
      return ok({ handled: false, reason: v.reason });
    }
    const sql = await db();
    if (!sql) return ok({ handled: false, reason: "database unavailable" });
    const mail = await fetchInbound(v.emailId);
    if (!mail) return ok({ handled: false, reason: "could not fetch body" });
    const res = await ingestInbound(sql, mail, "email");
    if (res.duplicate) return ok({ handled: false, reason: "duplicate" });
    if (res.route.run_id && res.route.guest_id) {
      // Apply immediately so the guest gets their acknowledgement or clarification now.
      await tickRun(sql, res.route.run_id, Date.now(), { waitForLeaseMs: 5000 }).catch((e) => console.error("[inbound] tick", e));
    }
    return ok({ handled: true, match: res.route.method, outcome: res.outcome });
  } catch (e) {
    console.error("[inbound] unexpected", e);
    return ok({ handled: false, reason: "error" });
  }
}
