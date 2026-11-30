// Phase 0 spike helpers. Replaced by src/email/* in block D.
import nodemailer from "nodemailer";

export function gmailTransport() {
  const user = process.env.GMAIL_USER;
  const pass = process.env.GMAIL_APP_PASSWORD;
  if (!user || !pass) throw new Error("GMAIL_USER / GMAIL_APP_PASSWORD not set");
  return nodemailer.createTransport({
    host: "smtp.gmail.com",
    port: 465,
    secure: true,
    auth: { user, pass },
    connectionTimeout: 10_000,
    greetingTimeout: 10_000,
    socketTimeout: 20_000,
  });
}

export function envStatus() {
  const keys = [
    "GMAIL_USER",
    "GMAIL_APP_PASSWORD",
    "RESEND_API_KEY",
    "RESEND_WEBHOOK_SECRET",
    "RESEND_INBOUND_DOMAIN",
    "SPIKE_TOKEN",
    "SPIKE_TO",
  ] as const;
  return Object.fromEntries(keys.map((k) => [k, Boolean(process.env[k])]));
}
