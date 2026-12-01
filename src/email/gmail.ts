// Gmail SMTP sender. Port 465 with implicit TLS (Vercel blocks only port 25).
import nodemailer, { type Transporter } from "nodemailer";
import type { MailProvider, OutgoingMail, SendResult } from "./provider";

export class GmailProvider implements MailProvider {
  readonly name = "gmail";
  private transport: Transporter | null = null;

  configured(): boolean {
    return Boolean(process.env.GMAIL_USER && process.env.GMAIL_APP_PASSWORD);
  }

  private get t(): Transporter {
    if (!this.transport) {
      this.transport = nodemailer.createTransport({
        host: "smtp.gmail.com",
        port: 465,
        secure: true,
        pool: true,
        // One connection, one consistent sender: steady, unremarkable traffic.
        maxConnections: 1,
        auth: { user: process.env.GMAIL_USER, pass: process.env.GMAIL_APP_PASSWORD },
        connectionTimeout: 10_000,
        greetingTimeout: 10_000,
        socketTimeout: 20_000,
      });
    }
    return this.transport;
  }

  async send(m: OutgoingMail): Promise<SendResult> {
    const info = await this.t.sendMail({
      from: { name: "Basil & Brass Events", address: process.env.GMAIL_USER as string },
      to: m.to,
      subject: m.subject,
      text: m.text,
      replyTo: m.replyTo ?? undefined,
      messageId: m.messageId,
      inReplyTo: m.inReplyTo ?? undefined,
      references: m.inReplyTo ?? undefined,
      // Plain text only, no tracking pixels or rewritten links.
      headers: { "X-Basil-Brass": "rsvp-agent", ...(m.listUnsubscribe ? { "List-Unsubscribe": m.listUnsubscribe } : {}) },
    });
    return { messageId: m.messageId, accepted: (info.accepted ?? []).length > 0, response: info.response };
  }

  close() {
    this.transport?.close();
    this.transport = null;
  }
}
