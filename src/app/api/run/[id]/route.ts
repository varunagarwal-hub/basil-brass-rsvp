import { baseUrl, json, text, wantsText, withBoundary } from "@/lib/http";
import { loadRunPayload } from "@/lib/runs";
import { invalidText } from "@/lib/payload";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export const GET = withBoundary(async (req: Request, ctx: { params: Promise<{ id: string }> }) => {
  const { id } = await ctx.params;
  const { status, payload } = await loadRunPayload(id, baseUrl(req));
  if (!payload) {
    const message = status === 404 ? `No run with id "${id}".` : "The database is unavailable.";
    return json({ ok: false, status: "NOT_FOUND", run_id: id, message, errors: [{ code: status === 404 ? "RUN_NOT_FOUND" : "DB_UNAVAILABLE", severity: "error", message }], warnings: [] }, status);
  }
  if (wantsText(req)) return text(payload.ok ? payload.report : invalidText(payload), 200);
  return json(payload, 200);
}, 200);
