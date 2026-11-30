// Always answers 200. Reports database and configuration reachability.
import { db } from "@/db/client";
import { ping } from "@/db/queries";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const KEYS = [
  "DATABASE_URL",
  "GMAIL_USER",
  "GMAIL_APP_PASSWORD",
  "RESEND_API_KEY",
  "RESEND_WEBHOOK_SECRET",
  "RESEND_INBOUND_DOMAIN",
  "GEMINI_API_KEY",
  "TICK_SECRET",
  "APP_URL",
] as const;

async function checkDb(): Promise<{ ok: boolean; ms: number; error?: string }> {
  const t = Date.now();
  try {
    const sql = await Promise.race([db(), new Promise<null>((_, rej) => setTimeout(() => rej(new Error("timeout")), 4000))]);
    if (!sql) return { ok: false, ms: Date.now() - t, error: "not configured" };
    const ok = await Promise.race([ping(sql), new Promise<boolean>((_, rej) => setTimeout(() => rej(new Error("timeout")), 4000))]);
    return { ok, ms: Date.now() - t };
  } catch (e) {
    return { ok: false, ms: Date.now() - t, error: (e as Error)?.message?.slice(0, 120) ?? "error" };
  }
}

export async function GET() {
  let body: Record<string, unknown> = { ok: true, service: "basil-brass-rsvp" };
  try {
    const database = await checkDb();
    body = {
      ok: true,
      service: "basil-brass-rsvp",
      commit: process.env.VERCEL_GIT_COMMIT_SHA ?? null,
      time: new Date().toISOString(),
      database,
      config: Object.fromEntries(KEYS.map((k) => [k, Boolean(process.env[k])])),
    };
  } catch {
    // Health must survive anything.
  }
  return new Response(JSON.stringify(body, null, 2), { status: 200, headers: { "content-type": "application/json", "cache-control": "no-store" } });
}
