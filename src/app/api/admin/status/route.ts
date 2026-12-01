// Current kill-switch state.
import { db } from "@/db/client";
import { getPauseState } from "@/lib/flags";
import { json, withBoundary } from "@/lib/http";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export const GET = withBoundary(async () => {
  const sql = await db().catch(() => null);
  if (!sql) return json({ ok: false, message: "Database unavailable." });
  return json({ ok: true, sending: await getPauseState(sql) });
}, 200);
