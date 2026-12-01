// Per-subsystem health. Every check runs in parallel under its own timeout, and live checks
// (Gemini, Gmail, Resend) are cached for 5 minutes per instance so /api/health stays fast and
// cheap. Silent degradation is the failure we are guarding against: every fallback shows.
import nodemailer from "nodemailer";
import { Resend } from "resend";
import { geminiConfigured, geminiHealth, geminiModel } from "@/ai/gemini";
import { db } from "@/db/client";
import { ping } from "@/db/queries";
import { sendBudget } from "./budget";
import { getPauseState } from "./flags";

export type Level = "ok" | "degraded" | "down" | "not_configured";

export interface Subsystem {
  status: Level;
  detail: string;
  ms?: number;
  [k: string]: unknown;
}

const cache = new Map<string, { at: number; v: Subsystem }>();
const TTL = 300_000;

async function timed<T>(p: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([p, new Promise<T>((_, rej) => (timer = setTimeout(() => rej(new Error(`timed out after ${ms}ms`)), ms)))]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function cached(key: string, fn: () => Promise<Subsystem>): Promise<Subsystem> {
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < TTL) return { ...hit.v, cached: true };
  const v = await fn();
  cache.set(key, { at: Date.now(), v });
  return v;
}

async function database(): Promise<Subsystem> {
  const t = Date.now();
  try {
    const sql = await timed(db(), 5000);
    if (!sql) return { status: "not_configured", detail: "DATABASE_URL not set; runs are computed but not saved" };
    await timed(ping(sql), 5000);
    return { status: "ok", detail: "reachable", ms: Date.now() - t };
  } catch (e) {
    return { status: "down", detail: (e as Error).message.slice(0, 140), ms: Date.now() - t };
  }
}

async function gemini(): Promise<Subsystem> {
  if (!geminiConfigured()) return { status: "not_configured", detail: "GEMINI_API_KEY not set; every reply uses the keyword fallback", model: geminiModel() };
  const t = Date.now();
  try {
    const h = await timed(geminiHealth(), 9000);
    return { status: h.ok ? "ok" : "degraded", detail: h.ok ? h.detail : `${h.detail} — replies fall back to keywords`, model: h.model, ms: Date.now() - t };
  } catch (e) {
    return { status: "degraded", detail: `${(e as Error).message} — replies fall back to keywords`, model: geminiModel(), ms: Date.now() - t };
  }
}

async function gmail(): Promise<Subsystem> {
  if (!process.env.GMAIL_USER || !process.env.GMAIL_APP_PASSWORD) return { status: "not_configured", detail: "GMAIL_USER / GMAIL_APP_PASSWORD not set; emails queue but none are sent" };
  return cached("gmail", async () => {
    const t = Date.now();
    const tr = nodemailer.createTransport({ host: "smtp.gmail.com", port: 465, secure: true, auth: { user: process.env.GMAIL_USER, pass: process.env.GMAIL_APP_PASSWORD }, connectionTimeout: 6000, greetingTimeout: 6000 });
    try {
      await timed(tr.verify(), 7000);
      return { status: "ok", detail: "SMTP 465 login ok", ms: Date.now() - t };
    } catch (e) {
      return { status: "down", detail: `SMTP: ${(e as Error).message.slice(0, 140)}`, ms: Date.now() - t };
    } finally {
      tr.close();
    }
  });
}

async function resendInbound(): Promise<Subsystem> {
  const missing = ["RESEND_API_KEY", "RESEND_WEBHOOK_SECRET", "RESEND_INBOUND_DOMAIN"].filter((k) => !process.env[k]);
  if (missing.length) return { status: "not_configured", detail: `${missing.join(", ")} not set; replies cannot be received by email` };
  return cached("resend", async () => {
    const t = Date.now();
    try {
      const { error } = await timed(new Resend(process.env.RESEND_API_KEY).emails.receiving.list({ limit: 1 }), 6000);
      if (error) return { status: "degraded", detail: `API: ${error.message.slice(0, 140)}`, ms: Date.now() - t, domain: process.env.RESEND_INBOUND_DOMAIN };
      return { status: "ok", detail: "API reachable; webhook secret set", ms: Date.now() - t, domain: process.env.RESEND_INBOUND_DOMAIN };
    } catch (e) {
      return { status: "degraded", detail: (e as Error).message.slice(0, 140), ms: Date.now() - t };
    }
  });
}

async function sending(): Promise<Subsystem> {
  try {
    const sql = await timed(db(), 5000);
    if (!sql) return { status: "not_configured", detail: "no database" };
    const p = await timed(getPauseState(sql), 5000);
    return p.paused ? { status: "degraded", detail: "PAUSED by kill switch — emails queue, none are sent", since: p.updated_at } : { status: "ok", detail: "sending" };
  } catch (e) {
    return { status: "degraded", detail: `flag unreadable (${(e as Error).message.slice(0, 80)}); delivery fails safe and does not send` };
  }
}

async function cronState(): Promise<Subsystem> {
  try {
    const sql = await timed(db(), 5000);
    if (!sql) return { status: "not_configured", detail: "no database" };
    const rows = (await timed(sql.query(`SELECT value, updated_at FROM system_flags WHERE key = 'tick_heartbeat'`), 5000)) as { value: { ticks?: string[] }; updated_at: string }[];
    const ticks = (rows[0]?.value?.ticks ?? []).map((t) => new Date(t).getTime()).filter((t) => Number.isFinite(t));
    if (ticks.length === 0) return { status: "degraded", detail: "no full tick recorded yet — is the cron-job.org pinger running?" };
    const last = Math.max(...ticks);
    const ago = Math.round((Date.now() - last) / 1000);
    const n10 = ticks.filter((t) => Date.now() - t < 600_000).length;
    return {
      status: ago <= 180 ? "ok" : "degraded",
      detail: `last full tick ${ago}s ago; ${n10} in the last 10 min${ago > 180 ? " — the external pinger looks stopped" : ""}`,
      last_tick: new Date(last).toISOString(),
      ticks_last_10m: n10,
    };
  } catch (e) {
    return { status: "degraded", detail: (e as Error).message.slice(0, 120) };
  }
}

async function imapState(): Promise<Subsystem> {
  if (!process.env.GMAIL_USER || !process.env.GMAIL_APP_PASSWORD) return { status: "not_configured", detail: "Gmail credentials not set; only the Resend webhook receives replies" };
  try {
    const sql = await timed(db(), 5000);
    if (!sql) return { status: "not_configured", detail: "no database" };
    const rows = (await timed(sql.query("SELECT value FROM system_flags WHERE key = 'imap_last_poll'"), 5000)) as { value: Record<string, unknown> }[];
    const v = rows[0]?.value;
    if (!v) return { status: "ok", detail: "idle: polls the Gmail inbox only while a live run is open" };
    if (v.error) return { status: "degraded", detail: `last poll failed: ${String(v.error)} (Resend webhook still receives replies)`, last_poll: v.at };
    return { status: "ok", detail: `last poll ${String(v.at)}: fetched ${v.fetched ?? 0}, ingested ${v.ingested ?? 0}, duplicates ${v.duplicates ?? 0}`, last_poll: v.at };
  } catch (e) {
    return { status: "degraded", detail: (e as Error).message.slice(0, 120) };
  }
}

async function budgetState(): Promise<Subsystem> {
  const b = sendBudget();
  try {
    const sql = await timed(db(), 5000);
    if (!sql) return { status: "not_configured", detail: "no database", limits: b };
    const rows = (await timed(
      sql.query(
        `SELECT count(*)::int AS day,
                count(*) FILTER (WHERE o.created_at > now() - interval '1 hour')::int AS hour,
                count(*) FILTER (WHERE o.status = 'throttled')::int AS throttled
         FROM outbox o
         WHERE o.created_at > now() - interval '1 day'
           AND o.kind IN ('invite','reminder','clarify','got_reply','seat_confirm','waitlist')
           AND o.status IN ('pending','sending','sent','unknown','throttled')`,
      ),
      5000,
    )) as { day: number; hour: number; throttled: number }[];
    const r = rows[0] ?? { day: 0, hour: 0, throttled: 0 };
    const used = r.day - r.throttled;
    const left = Math.max(0, b.globalPerDay - used);
    return {
      status: left === 0 ? "degraded" : r.throttled > 0 ? "degraded" : "ok",
      detail: `${used}/${b.globalPerDay} guest emails used today across all clients (${r.hour} in the last hour); ${r.throttled} throttled in 24h`,
      limits: b,
      used_today: used,
      used_last_hour: r.hour,
      throttled_24h: r.throttled,
      remaining_today: left,
    };
  } catch (e) {
    return { status: "degraded", detail: `budget unreadable: ${(e as Error).message.slice(0, 80)}`, limits: b };
  }
}

export async function healthReport() {
  const [database_, gemini_, gmail_, resend_, sending_, budget_, imap_, cron_] = await Promise.all([
    database().catch((e): Subsystem => ({ status: "down", detail: String(e) })),
    gemini().catch((e): Subsystem => ({ status: "degraded", detail: String(e) })),
    gmail().catch((e): Subsystem => ({ status: "down", detail: String(e) })),
    resendInbound().catch((e): Subsystem => ({ status: "degraded", detail: String(e) })),
    sending().catch((e): Subsystem => ({ status: "degraded", detail: String(e) })),
    budgetState().catch((e): Subsystem => ({ status: "degraded", detail: String(e) })),
    imapState().catch((e): Subsystem => ({ status: "degraded", detail: String(e) })),
    cronState().catch((e): Subsystem => ({ status: "degraded", detail: String(e) })),
  ]);
  const subsystems = { database: database_, gemini: gemini_, gmail: gmail_, resend_inbound: resend_, gmail_imap: imap_, sending: sending_, send_budget: budget_, cron: cron_ };
  const levels = Object.values(subsystems).map((s) => s.status);
  const overall: Level = database_.status === "down" ? "down" : levels.every((l) => l === "ok") ? "ok" : "degraded";
  return { overall, subsystems };
}
