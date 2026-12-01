// The mail boundary. Sending (Gmail SMTP) and receiving (Resend webhook) sit behind
// interfaces so either half can be swapped without touching the engine or the outbox.

export interface OutgoingMail {
  to: string;
  subject: string;
  text: string;
  replyTo?: string | null;
  /** RFC 2369 List-Unsubscribe value, e.g. <mailto:token@inbound?subject=STOP&body=STOP>. */
  listUnsubscribe?: string | null;
  /** Our own RFC 5322 Message-ID, stored so replies can be matched via In-Reply-To. */
  messageId: string;
  inReplyTo?: string | null;
}

export interface SendResult {
  messageId: string;
  accepted: boolean;
  response?: string;
}

export interface MailProvider {
  readonly name: string;
  configured(): boolean;
  send(mail: OutgoingMail): Promise<SendResult>;
  close?(): void;
}

/**
 * A pull-based inbound channel (Gmail IMAP). The push channel (Resend webhook) delivers into
 * the same ingestInbound() pipeline, so both share routing, classification and dedupe.
 */
export interface InboundSource {
  readonly name: string;
  configured(): boolean;
  poll(sql: import("@/db/client").Sql, opts?: { force?: boolean; budgetMs?: number }): Promise<PollResult>;
}

export interface PollResult {
  channel: string;
  polled: boolean;
  fetched: number;
  ingested: number;
  duplicates: number;
  skipped: number;
  /** Runs that received a routed reply in this poll. */
  runs: string[];
  reason?: string;
  error?: string;
}

export interface InboundMail {
  /** The channel's own id (resend:<id>, imap:<validity>:<uid>, sim:<uuid>). */
  provider_msg_id: string;
  /** RFC 5322 Message-ID of the reply, when known. Dedupes across channels. */
  message_id?: string | null;
  from: string;
  to: string[];
  subject: string;
  text: string;
  headers: Record<string, string>;
  received_at: number;
}
