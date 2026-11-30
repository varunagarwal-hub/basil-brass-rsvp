// Resend inbound webhook. Phase 0 spike version: verify signature, fetch the body
// (the webhook carries metadata only), log it, and echo it back to SPIKE_TO via Gmail
// so the round trip is visible in an inbox. Always returns 200 so Resend never retries
// forever. Replaced by the real reply pipeline in block D.
import { Resend } from "resend";
import { gmailTransport } from "@/lib/spike-mail";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

export async function POST(req: Request) {
  const raw = await req.text();
  try {
    const secret = process.env.RESEND_WEBHOOK_SECRET;
    const apiKey = process.env.RESEND_API_KEY;
    if (!secret || !apiKey) {
      console.error("[inbound] RESEND_WEBHOOK_SECRET / RESEND_API_KEY missing");
      return Response.json({ ok: true, handled: false, reason: "not configured" });
    }
    const resend = new Resend(apiKey);
    let event;
    try {
      event = resend.webhooks.verify({
        payload: raw,
        headers: {
          id: req.headers.get("svix-id") ?? "",
          timestamp: req.headers.get("svix-timestamp") ?? "",
          signature: req.headers.get("svix-signature") ?? "",
        },
        webhookSecret: secret,
      });
    } catch (e) {
      console.warn("[inbound] signature verification failed", (e as Error).message);
      return Response.json({ ok: true, handled: false, reason: "bad signature" });
    }
    if (event.type !== "email.received") {
      return Response.json({ ok: true, handled: false, reason: `ignored ${event.type}` });
    }
    const emailId = event.data.email_id;
    const { data: full, error } = await resend.emails.receiving.get(emailId);
    if (error || !full) {
      console.error("[inbound] receiving.get failed", error);
      return Response.json({ ok: true, handled: false, reason: "fetch failed" });
    }
    const summary = {
      email_id: emailId,
      from: full.from,
      to: full.to,
      subject: full.subject,
      message_id: full.message_id,
      in_reply_to: full.headers?.["in-reply-to"] ?? null,
      text: (full.text ?? "").slice(0, 2000),
    };
    console.log("[inbound] received", JSON.stringify(summary));

    if (process.env.SPIKE_TO) {
      await gmailTransport().sendMail({
        from: `Basil & Brass RSVP <${process.env.GMAIL_USER}>`,
        to: process.env.SPIKE_TO,
        subject: `[SPIKE] Inbound received from ${full.from}`,
        text: `The Resend webhook on the live deployment received and fetched this reply:\n\n${JSON.stringify(summary, null, 2)}`,
      });
    }
    return Response.json({ ok: true, handled: true, email_id: emailId });
  } catch (e) {
    console.error("[inbound] unexpected", e);
    return Response.json({ ok: true, handled: false, reason: "error" });
  }
}
