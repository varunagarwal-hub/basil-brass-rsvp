// Always answers 200. Reports each subsystem: database, Gemini, Gmail, Resend inbound and
// the sending kill switch, so degradation is never silent.
import { healthReport } from "@/lib/health";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 30;

export async function GET() {
  let body: Record<string, unknown> = { ok: true, service: "basil-brass-rsvp" };
  try {
    const h = await healthReport();
    body = {
      ok: true,
      service: "basil-brass-rsvp",
      status: h.overall,
      commit: process.env.VERCEL_GIT_COMMIT_SHA ?? null,
      time: new Date().toISOString(),
      // Kept for existing callers (smoke test reads database.ok).
      database: { ok: h.subsystems.database.status === "ok", ms: h.subsystems.database.ms ?? null },
      subsystems: h.subsystems,
    };
  } catch {
    // Health must survive anything.
  }
  return new Response(JSON.stringify(body, null, 2), { status: 200, headers: { "content-type": "application/json", "cache-control": "no-store" } });
}
