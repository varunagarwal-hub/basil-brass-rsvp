// Per-run abort: cancel this run's queued guest emails and stop any new ones.
import { db } from "@/db/client";
import { abortRunGuestMail } from "@/lib/abort";
import { clientHash, json, withBoundary } from "@/lib/http";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export const POST = withBoundary(async (req: Request, ctx: { params: Promise<{ id: string }> }) => {
  const { id } = await ctx.params;
  const sql = await db().catch(() => null);
  if (!sql) return json({ ok: false, message: "Database unavailable." }, 200);
  const r = await abortRunGuestMail(sql, id, `dashboard/${clientHash(req)}`);
  if (!r.ok) return json({ ok: false, message: `No run with id "${id}".` }, 404);
  return json({ ok: true, cancelled: r.cancelled, message: `Guest email stopped for this run; ${r.cancelled} queued email(s) cancelled.` });
}, 200);
