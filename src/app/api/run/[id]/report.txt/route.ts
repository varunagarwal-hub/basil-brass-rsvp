// The bare report block, byte-identical to the host's email body.
import { baseUrl, text, withBoundary } from "@/lib/http";
import { loadRunPayload } from "@/lib/runs";
import { invalidText } from "@/lib/payload";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export const GET = withBoundary(async (req: Request, ctx: { params: Promise<{ id: string }> }) => {
  const { id } = await ctx.params;
  const { status, payload } = await loadRunPayload(id, baseUrl(req));
  if (!payload) return text(status === 404 ? `No run with id "${id}".` : "The database is unavailable.", status);
  return text(payload.ok ? payload.report : invalidText(payload), 200);
}, 200);
