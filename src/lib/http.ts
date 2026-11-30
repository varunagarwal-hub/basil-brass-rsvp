// HTTP helpers shared by route handlers.
import { createHash, randomUUID } from "node:crypto";

export function baseUrl(req: Request): string {
  if (process.env.APP_URL) return process.env.APP_URL.replace(/\/+$/, "");
  const h = req.headers;
  const host = h.get("x-forwarded-host") ?? h.get("host");
  const proto = h.get("x-forwarded-proto") ?? (host?.startsWith("localhost") ? "http" : "https");
  if (host) return `${proto}://${host}`;
  try {
    return new URL(req.url).origin;
  } catch {
    return "";
  }
}

export function clientHash(req: Request): string {
  const ip = (req.headers.get("x-forwarded-for") ?? req.headers.get("x-real-ip") ?? "unknown").split(",")[0].trim();
  return createHash("sha256").update(`bb-rsvp:${ip}`).digest("hex").slice(0, 16);
}

export function wantsText(req: Request): boolean {
  const url = new URL(req.url);
  const f = url.searchParams.get("format")?.toLowerCase();
  if (f === "text" || f === "txt" || f === "plain") return true;
  if (f === "json") return false;
  const accept = (req.headers.get("accept") ?? "").toLowerCase();
  return accept.includes("text/plain") && !accept.includes("application/json");
}

export function json(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body, null, 2), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", ...headers },
  });
}

export function text(body: string, status = 200): Response {
  return new Response(body, { status, headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" } });
}

/**
 * Global error boundary. Known problems are returned by handlers themselves; anything
 * unexpected becomes a structured JSON body instead of a framework 500 page. "No 500s" is a
 * hard rule, so the fallback status is 400 (or 200 for read endpoints).
 */
export function withBoundary<A extends unknown[]>(handler: (req: Request, ...rest: A) => Promise<Response>, fallbackStatus = 400) {
  return async (req: Request, ...rest: A): Promise<Response> => {
    try {
      return await handler(req, ...rest);
    } catch (e) {
      const incident = randomUUID().slice(0, 8);
      console.error(`[boundary ${incident}]`, e);
      return json(
        {
          ok: false,
          status: "ERROR",
          error: { code: "INTERNAL_ERROR", message: "Something unexpected went wrong. The request was not processed.", incident },
          message: `Unexpected error (incident ${incident}). Nothing was sent to guests.`,
          errors: [{ code: "INTERNAL_ERROR", severity: "error", message: "Unexpected server error." }],
          warnings: [],
        },
        fallbackStatus,
      );
    }
  };
}

export function newOwner(): string {
  return randomUUID();
}

export function sha256(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}
