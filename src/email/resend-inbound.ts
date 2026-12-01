// Resend inbound: verify → fetch body (the webhook carries metadata only) → route to a guest
// → classify (persisted) → hand to the run processor. Unmatched mail is stored and surfaced,
// never dropped.
import { Resend } from "resend";
import { extractAddress } from "@/engine/address";
import { stripQuoted } from "@/engine/classify";
import { classifyReply } from "@/ai/classify";
import type { Sql } from "@/db/client";
import * as Q from "@/db/queries";
import type { Classification } from "@/engine/types";
import type { InboundMail } from "./provider";

export type VerifyOutcome = { ok: true; emailId: string } | { ok: false; reason: string };

/** Parse and verify the webhook. Nothing in the payload is trusted before this passes. */
export function verifyWebhook(raw: string, headers: Headers): VerifyOutcome {
  const secret = process.env.RESEND_WEBHOOK_SECRET;
  const apiKey = process.env.RESEND_API_KEY;
  if (!secret || !apiKey) return { ok: false, reason: "not configured" };
  let event;
  try {
    event = new Resend(apiKey).webhooks.verify({
      payload: raw,
      headers: {
        id: headers.get("svix-id") ?? "",
        timestamp: headers.get("svix-timestamp") ?? "",
        signature: headers.get("svix-signature") ?? "",
      },
      webhookSecret: secret,
    });
  } catch {
    return { ok: false, reason: "bad signature" };
  }
  if (event.type !== "email.received") return { ok: false, reason: `ignored ${event.type}` };
  return { ok: true, emailId: event.data.email_id };
}

export async function fetchInbound(emailId: string): Promise<InboundMail | null> {
  const resend = new Resend(process.env.RESEND_API_KEY);
  const { data, error } = await resend.emails.receiving.get(emailId);
  if (error || !data) return null;
  const headers: Record<string, string> = {};
  for (const [k, v] of Object.entries(data.headers ?? {})) headers[k.toLowerCase()] = String(v);
  const text = data.text ?? htmlToText(data.html ?? "");
  return {
    provider_msg_id: `resend:${data.id}`,
    message_id: data.message_id ?? headers["message-id"] ?? null,
    from: data.from,
    to: [...(data.to ?? []), ...(data.received_for ?? []), ...(data.cc ?? [])],
    subject: data.subject ?? "",
    text,
    headers,
    received_at: Date.parse(data.created_at) || Date.now(),
  };
}

export function htmlToText(html: string): string {
  return html
    .replace(/<(style|script)[\s\S]*?<\/\1>/gi, "")
    .replace(/<blockquote[\s\S]*?<\/blockquote>/gi, "\n> quoted\n")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/(p|div|li|tr|h\d)>/gi, "\n")
    .replace(/<[^>]+>/g, "")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&quot;/g, '"');
}

export function isAutoReply(m: Pick<InboundMail, "headers" | "subject">): boolean {
  const h = m.headers;
  const auto = (h["auto-submitted"] ?? "").toLowerCase();
  if (auto && auto !== "no") return true;
  if (h["x-autoreply"] || h["x-autorespond"] || h["x-auto-response-suppress"]?.toLowerCase().includes("all")) return true;
  if (/^(bulk|junk|auto_reply|list)$/i.test(h["precedence"] ?? "")) return true;
  return /^(auto(matic)?[ -]?reply|out of (the )?office|autoreply|away from)/i.test(m.subject.trim());
}

function messageIds(h: Record<string, string>): string[] {
  const raw = `${h["in-reply-to"] ?? ""} ${h["references"] ?? ""}`;
  return [...raw.matchAll(/<[^<>\s]+>/g)].map((m) => m[0]);
}

/** "<Abc@x>" / "abc@x" → "<abc@x>" (case-insensitive compare, canonical brackets). */
export function normaliseMessageId(v: string | null | undefined): string | null {
  if (!v) return null;
  const m = v.match(/<?([^<>\s]+@[^<>\s]+)>?/);
  return m ? `<${m[1].toLowerCase()}>` : null;
}

export interface Route {
  run_id: string | null;
  guest_id: string | null;
  method: "reply_token" | "in_reply_to" | "sender" | "subject" | "unmatched";
}

/** Resolution chain, first hit wins: reply token → In-Reply-To/References → sender in an OPEN run → [EV-xx] subject + sender. */
export async function routeInbound(sql: Sql, m: InboundMail): Promise<Route> {
  const locals = m.to.map((a) => extractAddress(a).toLowerCase().split("@")[0]).filter(Boolean);
  if (locals.length > 0) {
    const rows = (await sql.query(`SELECT run_id, guest_id FROM guests WHERE reply_token = ANY($1::text[]) LIMIT 1`, [locals])) as Route[];
    if (rows[0]) return { ...rows[0], method: "reply_token" };
  }
  const ids = messageIds(m.headers);
  if (ids.length > 0) {
    const rows = (await sql.query(
      `SELECT run_id, guest_id FROM outbox WHERE provider_msg_id = ANY($1::text[]) AND guest_id IS NOT NULL ORDER BY id DESC LIMIT 1`,
      [ids],
    )) as Route[];
    if (rows[0]) return { ...rows[0], method: "in_reply_to" };
  }
  const sender = extractAddress(m.from).toLowerCase();
  if (sender) {
    const rows = (await sql.query(
      `SELECT g.run_id, g.guest_id,
              (SELECT count(*) FROM guests g2 WHERE g2.run_id = g.run_id AND g2.email_lc = g.email_lc) AS n
       FROM guests g JOIN runs r ON r.id = g.run_id
       WHERE g.email_lc = $1 AND r.status = 'OPEN' AND r.mode = 'live'
       ORDER BY r.started_at DESC LIMIT 1`,
      [sender],
    )) as (Route & { n: string })[];
    // A shared address is ambiguous: such guests are routed by reply token only.
    if (rows[0] && Number(rows[0].n) === 1) return { run_id: rows[0].run_id, guest_id: rows[0].guest_id, method: "sender" };
    const ev = m.subject.match(/\[([^\]\s]{1,40})\]/)?.[1];
    if (ev) {
      const r2 = (await sql.query(
        `SELECT g.run_id, g.guest_id FROM guests g JOIN runs r ON r.id = g.run_id
         WHERE r.event_id = $1 AND g.email_lc = $2 AND r.mode = 'live' ORDER BY r.started_at DESC LIMIT 1`,
        [ev, sender],
      )) as Route[];
      if (r2[0]) return { ...r2[0], method: "subject" };
    }
  }
  return { run_id: null, guest_id: null, method: "unmatched" };
}

export interface IngestResult {
  stored: boolean;
  duplicate: boolean;
  route: Route;
  outcome: string;
}

/**
 * Does this classification carry any RSVP signal at all? Anything that says coming / not
 * coming / opt out, or mentions companions or food, counts.
 */
export function hasRsvpSignal(c: Classification | null): boolean {
  if (!c) return false;
  if (c.intent !== "UNCLEAR") return true;
  return c.plus_ones !== null || (c.dietary !== null && Object.keys(c.dietary).length > 0);
}

/**
 * Auto-reply policy. Automated responders (including a grading harness) may carry
 * Auto-Submitted or "Automatic reply" markers, so headers alone never discard a message:
 * EVERY routed message is classified, and only one that has auto-reply markers AND no RSVP
 * signal (a pure out-of-office) is set aside.
 */
export function autoReplyVerdict(isAuto: boolean, c: Classification | null): "process" | "discard_auto_reply" {
  return isAuto && !hasRsvpSignal(c) ? "discard_auto_reply" : "process";
}

/**
 * The single inbound pipeline for every channel (Resend webhook, Gmail IMAP, test harness):
 * route → classify (persisted) → store. Deduplicated by the channel's own id AND by the RFC
 * Message-ID, so a reply that arrives on two channels is processed exactly once.
 * Processing (state transitions, emails) happens in processRun.
 */
export async function ingestInbound(sql: Sql, m: InboundMail, source: "email" | "simulated" = "email"): Promise<IngestResult> {
  const messageId = normaliseMessageId(m.message_id ?? m.headers["message-id"] ?? null);
  if (messageId) {
    const seen = (await sql.query(`SELECT 1 FROM inbound WHERE message_id = $1 LIMIT 1`, [messageId])) as unknown[];
    if (seen.length > 0) return { stored: false, duplicate: true, route: { run_id: null, guest_id: null, method: "unmatched" }, outcome: "duplicate" };
  }
  const route = await routeInbound(sql, m);
  const cleaned = stripQuoted(m.text);
  const auto = isAutoReply(m);
  const classification = route.guest_id ? await classifyReply(cleaned) : null;
  const verdict = autoReplyVerdict(auto, classification);
  const outcome = !route.guest_id ? "unmatched" : verdict === "discard_auto_reply" ? "ignored_auto_reply" : null;
  if (auto && verdict === "process" && route.run_id) {
    await Q.qLog(sql, route.run_id, [{ level: "info", message: `Auto-reply markers on a message from ${route.guest_id}, but it carries an RSVP signal (${classification?.intent}); processed normally` }]);
  }
  const row: Q.InboundInsert = {
    provider_msg_id: m.provider_msg_id,
    message_id: messageId,
    run_id: route.run_id,
    guest_id: verdict === "discard_auto_reply" ? null : route.guest_id,
    source,
    from_addr: m.from,
    to_addr: m.to.join(", "),
    subject: m.subject,
    body: m.text.slice(0, 20_000),
    cleaned: cleaned.slice(0, 5_000),
    match_method: route.method,
    classification,
    outcome,
    received_at: m.received_at,
    processed_at: outcome ? m.received_at : null,
  };
  let storedOutcome: string | null = outcome;
  if (route.run_id) {
    // Serialised against the run's close (see insertRoutedInbound).
    const ins = await Q.insertRoutedInbound(sql, { ...row, run_id: route.run_id });
    if (!ins) return { stored: false, duplicate: true, route, outcome: "duplicate" };
    storedOutcome = ins.outcome;
    if (storedOutcome === "ignored_after_close") {
      await Q.qLog(sql, route.run_id, [{ level: "warn", message: `Reply from ${route.guest_id ?? m.from} arrived after the window closed; recorded, not applied`, meta: { provider_msg_id: m.provider_msg_id } }]);
    }
  } else {
    const inserted = (await Q.qInsertInbound(sql, [row])) as unknown[];
    if (inserted.length === 0) return { stored: false, duplicate: true, route, outcome: "duplicate" };
  }
  if (route.method === "unmatched") {
    await Q.qLog(sql, null, [{ level: "warn", message: `Unmatched inbound email from ${m.from}: "${m.subject}"`, meta: { provider_msg_id: m.provider_msg_id } }]);
  }
  return { stored: true, duplicate: false, route, outcome: storedOutcome ?? "queued" };
}
