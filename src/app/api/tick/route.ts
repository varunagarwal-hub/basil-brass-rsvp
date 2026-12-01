// The engine's heartbeat. Driven by cron-job.org every 60s, the dashboard poll, and the
// manual "Run tick now" button. Idempotent, so concurrent or duplicate calls are harmless.
import { db } from "@/db/client";
import { json, withBoundary } from "@/lib/http";
import { pollInbound, tickAll, tickRun } from "@/lib/tick";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 300;

const handler = withBoundary(async (req: Request) => {
  const sql = await db().catch(() => null);
  if (!sql) return json({ ok: false, message: "Database unavailable; nothing to do.", runs: [] }, 200);
  const runId = new URL(req.url).searchParams.get("run");
  if (runId) {
    // The dashboard polls this every 5s; the IMAP poll inside is throttled to once per 45s.
    const imap = await pollInbound(sql);
    const r = await tickRun(sql, runId);
    return json({ ok: true, at: new Date().toISOString(), imap, runs: [r] });
  }
  return json({ ok: true, ...(await tickAll(sql)) });
}, 200);

export const GET = handler;
export const POST = handler;
