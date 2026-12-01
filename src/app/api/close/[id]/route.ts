// Test harness: force the RSVP window shut now, run allocation and send the closing emails.
import { db } from "@/db/client";
import { baseUrl, json, withBoundary } from "@/lib/http";
import { loadRunPayload } from "@/lib/runs";
import { tickRun } from "@/lib/tick";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 300;

export const POST = withBoundary(async (req: Request, ctx: { params: Promise<{ id: string }> }) => {
  const { id } = await ctx.params;
  const sql = await db();
  if (!sql) return json({ ok: false, message: "Database unavailable." }, 200);
  const tick = await tickRun(sql, id, Date.now(), { forceClose: true, waitForLeaseMs: 8000 });
  const { payload, status } = await loadRunPayload(id, baseUrl(req));
  if (!payload) return json({ ok: false, message: `No run with id "${id}".` }, status);
  return json({ ok: true, tick, run: payload });
});
