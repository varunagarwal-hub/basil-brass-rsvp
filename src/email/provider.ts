// The mail boundary. Sending (Gmail SMTP) and receiving (Resend webhook) sit behind
// interfaces so either half can be swapped without touching the engine or the outbox.

export interface OutgoingMail {
  to: string;
  subject: string;
  text: string;
  replyTo?: string | null;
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

export interface InboundMail {
  provider_msg_id: string;
  from: string;
  to: string[];
  subject: string;
  text: string;
  headers: Record<string, string>;
  received_at: number;
}
