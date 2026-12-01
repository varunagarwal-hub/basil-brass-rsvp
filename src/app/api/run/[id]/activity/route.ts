// Read-only feed for the dashboard (additive; reply tokens are never exposed).
import { baseUrl, json, withBoundary } from "@/lib/http";
import { loadActivity } from "@/lib/activity";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export const GET = withBoundary(async (req: Request, ctx: { params: Promise<{ id: string }> }) => {
  const { id } = await ctx.params;
  const { status, data, message } = await loadActivity(id, baseUrl(req));
  if (!data) return json({ ok: false, message }, status);
  return json(data);
}, 200);
