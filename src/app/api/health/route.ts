import { envStatus } from "@/lib/spike-mail";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET() {
  try {
    return Response.json({
      ok: true,
      service: "basil-brass-rsvp",
      commit: process.env.VERCEL_GIT_COMMIT_SHA ?? null,
      config: envStatus(),
      time: new Date().toISOString(),
    });
  } catch {
    return Response.json({ ok: true, service: "basil-brass-rsvp" });
  }
}
