// Kill switch: resume sending. Queued emails stay queued while paused; ticks keep running.
import { db } from "@/db/client";
import { setSendingPaused } from "@/lib/flags";
import { clientHash, json, withBoundary } from "@/lib/http";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export const POST = withBoundary(async (req: Request) => {
  const sql = await db().catch(() => null);
  if (!sql) return json({ ok: false, message: "Database unavailable." }, 200);
  const state = await setSendingPaused(sql, false, `dashboard/${clientHash(req)}`);
  return json({ ok: true, sending: state, message: state.paused ? "Sending paused. Queued emails stay queued; nothing is lost." : "Sending resumed." });
}, 200);
