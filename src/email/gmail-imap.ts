// Second inbound channel: Gmail IMAP (imap.gmail.com:993, implicit TLS).
//
// Why: Reply-To points at <token>@<id>.resend.app, which human mail clients honour. An
// automated responder often replies to the From address instead — our Gmail — and that
// reply never reaches the Resend webhook. Polling the Gmail inbox inside the tick closes the
// gap. Both channels feed ingestInbound(), and the RFC Message-ID dedupes a reply that
// arrives on both, so it is processed exactly once.
//
// Courtesy to the mailbox: we never set \Seen or move anything; we log in only when a live
// run is open; and we poll at most once every IMAP_MIN_INTERVAL_S across all ticks (a DB
// claim), so frequent dashboard ticks do not turn into frequent Gmail logins.
import { ImapFlow } from "imapflow";
import { simpleParser, type AddressObject } from "mailparser";
import type { Sql } from "@/db/client";
import { htmlToText, ingestInbound, normaliseMessageId } from "./resend-inbound";
import type { InboundMail, InboundSource, PollResult } from "./provider";

const IMAP_MIN_INTERVAL_S = 45;
const MAX_PER_POLL = 100;
const OWN_MESSAGE_ID = /@rsvp\.basil-brass>$/i;

function addresses(a: AddressObject | AddressObject[] | undefined): string[] {
  const list = Array.isArray(a) ? a : a ? [a] : [];
  return list.flatMap((x) => x.value.map((v) => v.address ?? "").filter(Boolean));
}

export interface Relevance {
  senders: Set<string>;
  eventIds: Set<string>;
  /** Lowercased event names of open runs. */
  eventNames: Set<string>;
}

async function openRunRelevance(sql: Sql): Promise<Relevance> {
  const rows = (await sql.query(
    `SELECT r.event_id, r.event_name, g.email_lc FROM runs r LEFT JOIN guests g ON g.run_id = r.id WHERE r.status = 'OPEN' AND r.mode = 'live'`,
  )) as { event_id: string | null; event_name: string | null; email_lc: string | null }[];
  return {
    senders: new Set(rows.map((r) => r.email_lc).filter((x): x is string => !!x)),
    eventIds: new Set(rows.map((r) => r.event_id).filter((x): x is string => !!x)),
    eventNames: new Set(rows.map((r) => r.event_name?.trim().toLowerCase()).filter((x): x is string => !!x && x.length >= 4)),
  };
}

/**
 * The polled inbox is the sender's real mailbox, so only mail that is plausibly an RSVP reply
 * is ever stored. Strong evidence on its own: it replies to one of our messages (our
 * Message-ID in In-Reply-To/References), it is addressed to a reply token, or its subject
 * carries an open run's [event_id]. Coming from a guest's address is NOT enough on its own
 * (guests send other mail too): it must also name an open event or say RSVP. Everything else
 * is skipped without being parsed into the database or logged.
 */
export function isRsvpRelated(
  m: Pick<InboundMail, "from" | "to" | "subject" | "headers"> & { text?: string },
  rel: Relevance,
  inboundDomain?: string,
): boolean {
  const refs = `${m.headers["in-reply-to"] ?? ""} ${m.headers["references"] ?? ""}`;
  if (/@rsvp\.basil-brass>/i.test(refs)) return true;
  if (inboundDomain && m.to.some((a) => a.toLowerCase().endsWith(`@${inboundDomain.toLowerCase()}`))) return true;
  const ev = m.subject.match(/\[([^\]\s]{1,40})\]/)?.[1];
  if (ev && rel.eventIds.has(ev)) return true;
  if (!rel.senders.has(m.from.toLowerCase())) return false;
  const hay = `${m.subject}\n${(m.text ?? "").slice(0, 2000)}`.toLowerCase();
  if (/\brsvp\b/.test(hay)) return true;
  for (const id of rel.eventIds) if (hay.includes(id.toLowerCase())) return true;
  for (const name of rel.eventNames) if (hay.includes(name)) return true;
  return false;
}

async function claimPollSlot(sql: Sql): Promise<boolean> {
  const rows = (await sql.query(
    `INSERT INTO system_flags (key, value, updated_at, updated_by) VALUES ('imap_poll', '{}'::jsonb, now(), 'tick')
     ON CONFLICT (key) DO UPDATE SET updated_at = now()
       WHERE system_flags.updated_at < now() - make_interval(secs => $1)
     RETURNING key`,
    [IMAP_MIN_INTERVAL_S],
  )) as unknown[];
  return rows.length === 1;
}

async function readCursor(sql: Sql): Promise<{ validity: string; lastUid: number }> {
  const rows = (await sql.query(`SELECT value FROM system_flags WHERE key = 'imap_cursor'`)) as { value: { validity?: string; lastUid?: number } }[];
  return { validity: rows[0]?.value?.validity ?? "", lastUid: Number(rows[0]?.value?.lastUid ?? 0) };
}

async function writeState(sql: Sql, key: string, value: unknown) {
  await sql.query(
    `INSERT INTO system_flags (key, value, updated_at, updated_by) VALUES ($1, $2::jsonb, now(), 'imap')
     ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`,
    [key, JSON.stringify(value)],
  );
}

export class GmailImapSource implements InboundSource {
  readonly name = "gmail-imap";

  configured(): boolean {
    return Boolean(process.env.GMAIL_USER && process.env.GMAIL_APP_PASSWORD) && process.env.IMAP_DISABLED !== "1";
  }

  async poll(sql: Sql, opts: { force?: boolean; budgetMs?: number } = {}): Promise<PollResult> {
    const result: PollResult = { channel: this.name, polled: false, fetched: 0, ingested: 0, duplicates: 0, skipped: 0, runs: [] };
    if (!this.configured()) return { ...result, reason: "not configured" };

    const open = (await sql.query(`SELECT min(started_at) AS since FROM runs WHERE status = 'OPEN' AND mode = 'live'`)) as { since: string | null }[];
    if (!open[0]?.since) return { ...result, reason: "no open live run" };
    if (!opts.force && !(await claimPollSlot(sql))) return { ...result, reason: `polled within the last ${IMAP_MIN_INTERVAL_S}s` };

    const started = Date.now();
    const budget = opts.budgetMs ?? 25_000;
    const client = new ImapFlow({
      host: "imap.gmail.com",
      port: 993,
      secure: true,
      auth: { user: process.env.GMAIL_USER as string, pass: process.env.GMAIL_APP_PASSWORD as string },
      logger: false,
      connectionTimeout: 10_000,
      greetingTimeout: 10_000,
      socketTimeout: 30_000,
    });
    const runs = new Set<string>();
    const relevance = await openRunRelevance(sql);
    try {
      await client.connect();
      const lock = await client.getMailboxLock("INBOX");
      try {
        result.polled = true;
        const box = client.mailbox;
        const validity = box && typeof box === "object" ? String(box.uidValidity) : "";
        const cursor = await readCursor(sql);
        const fromUid = cursor.validity === validity ? cursor.lastUid + 1 : 1;
        // Only mail since the oldest open run began (minus a minute of clock skew).
        const since = new Date(new Date(open[0].since).getTime() - 60_000);
        const found = (await client.search({ since, uid: `${fromUid}:*` }, { uid: true })) || [];
        const uids = found.filter((u) => u >= fromUid).sort((a, b) => a - b).slice(-MAX_PER_POLL);
        let maxUid = cursor.validity === validity ? cursor.lastUid : 0;

        for (const uid of uids) {
          if (Date.now() - started > budget) break;
          const msg = await client.fetchOne(String(uid), { uid: true, source: true, internalDate: true }, { uid: true });
          maxUid = Math.max(maxUid, uid);
          if (!msg || !msg.source) continue;
          // IMAP SEARCH SINCE is day-granular: drop anything that arrived before the oldest
          // open run began (it cannot be a reply to it), without parsing or storing it.
          const arrived = msg.internalDate ? new Date(msg.internalDate).getTime() : Date.now();
          if (arrived < since.getTime()) {
            result.skipped++;
            continue;
          }
          result.fetched++;
          const parsed = await simpleParser(msg.source);
          const headers: Record<string, string> = {};
          for (const [k, v] of parsed.headers) headers[k.toLowerCase()] = typeof v === "string" ? v : Array.isArray(v) ? v.join(", ") : typeof v === "object" && v && "text" in v ? String((v as { text: string }).text) : String(v);
          const messageId = normaliseMessageId(parsed.messageId ?? headers["message-id"]);
          const from = addresses(parsed.from)[0] ?? "";

          // Our own outbound copies (e.g. a host or guest on the sending account) and bounces.
          if ((messageId && OWN_MESSAGE_ID.test(messageId)) || headers["x-basil-brass"]) {
            result.skipped++;
            continue;
          }
          if (/^(mailer-daemon|postmaster)@/i.test(from)) {
            result.skipped++;
            await sql.query(`INSERT INTO run_log (run_id, level, message, meta) VALUES (NULL, 'warn', $1, $2::jsonb)`, [
              `Bounce received in Gmail: "${parsed.subject ?? ""}"`,
              JSON.stringify({ uid, from }),
            ]);
            continue;
          }

          const mail: InboundMail = {
            provider_msg_id: `imap:${validity}:${uid}`,
            message_id: messageId,
            from,
            to: [...addresses(parsed.to), ...addresses(parsed.cc)],
            subject: parsed.subject ?? "",
            text: parsed.text ?? htmlToText(typeof parsed.html === "string" ? parsed.html : ""),
            headers: {
              ...headers,
              "in-reply-to": parsed.inReplyTo ?? headers["in-reply-to"] ?? "",
              references: Array.isArray(parsed.references) ? parsed.references.join(" ") : (parsed.references ?? headers.references ?? ""),
            },
            // Gmail's own receipt time (IMAP INTERNALDATE), not the sender-controlled Date: header.
            received_at: arrived,
          };
          if (!isRsvpRelated(mail, relevance, process.env.RESEND_INBOUND_DOMAIN)) {
            result.skipped++;
            continue;
          }
          const r = await ingestInbound(sql, mail, "email");
          if (r.duplicate) result.duplicates++;
          else {
            result.ingested++;
            if (r.route.run_id && r.route.guest_id) runs.add(r.route.run_id);
          }
        }
        if (maxUid > 0) await writeState(sql, "imap_cursor", { validity, lastUid: maxUid });
      } finally {
        lock.release();
      }
      await client.logout();
    } catch (e) {
      result.error = (e as Error)?.message?.slice(0, 200) ?? "IMAP error";
      try {
        client.close();
      } catch {
        // already closed
      }
    }
    result.runs = [...runs];
    await writeState(sql, "imap_last_poll", { at: new Date().toISOString(), ok: !result.error, ...result }).catch(() => undefined);
    return result;
  }
}

export const gmailImap = new GmailImapSource();
