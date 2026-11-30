// Phase 0 spike: prove Gmail SMTP :465 works from a Vercel deployment.
// Only ever sends to SPIKE_TO (the owner's own address) and requires SPIKE_TOKEN,
// so it cannot be used as an open relay.
import { randomBytes } from "node:crypto";
import { gmailTransport } from "@/lib/spike-mail";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

export async function POST(req: Request) {
  if (!process.env.SPIKE_TOKEN || req.headers.get("x-spike-token") !== process.env.SPIKE_TOKEN) {
    return Response.json({ ok: false, error: "forbidden" }, { status: 403 });
  }
  const to = process.env.SPIKE_TO;
  const domain = process.env.RESEND_INBOUND_DOMAIN;
  if (!to || !domain) {
    return Response.json({ ok: false, error: "SPIKE_TO / RESEND_INBOUND_DOMAIN not set" }, { status: 400 });
  }
  const token = `spike-${randomBytes(4).toString("hex")}`;
  const started = Date.now();
  try {
    const info = await gmailTransport().sendMail({
      from: `Basil & Brass RSVP <${process.env.GMAIL_USER}>`,
      to,
      replyTo: `${token}@${domain}`,
      subject: `[SPIKE] Phase 0 send test ${token}`,
      text:
        `This came from the Vercel deployment over Gmail SMTP port 465.\n\n` +
        `Please hit Reply and write anything (e.g. "yes, 2 of us, both veg").\n` +
        `The reply should go to ${token}@${domain} and come back to you as an echo.`,
    });
    return Response.json({
      ok: true,
      token,
      reply_to: `${token}@${domain}`,
      message_id: info.messageId,
      accepted: info.accepted,
      response: info.response,
      ms: Date.now() - started,
    });
  } catch (e) {
    const err = e as { message?: string; code?: string };
    return Response.json(
      { ok: false, error: err.message ?? String(e), code: err.code ?? null, ms: Date.now() - started },
      { status: 502 },
    );
  }
}
