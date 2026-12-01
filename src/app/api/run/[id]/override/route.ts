// Host override of a guest's status or plus-ones, before the window closes. Audited and
// stored as an eval correction. Never sends email.
import { db } from "@/db/client";
import { clientHash, json, withBoundary } from "@/lib/http";
import { overrideGuest } from "@/lib/override";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export const POST = withBoundary(async (req: Request, ctx: { params: Promise<{ id: string }> }) => {
  const { id } = await ctx.params;
  let body: Record<string, unknown> = {};
  try {
    body = await req.json();
  } catch {
    body = {};
  }
  const guestId = String(body.guest_id ?? "").trim();
  const status = String(body.status ?? "").toUpperCase();
  if (!guestId || (status !== "ATTENDING" && status !== "DECLINED")) {
    return json({ ok: false, message: 'guest_id and status ("ATTENDING" or "DECLINED") are required.' }, 400);
  }
  const plus = body.plus_ones === undefined || body.plus_ones === null || body.plus_ones === "" ? null : Number(body.plus_ones);
  if (plus !== null && (!Number.isFinite(plus) || plus < 0 || plus > 20)) return json({ ok: false, message: "plus_ones must be 0–20." }, 400);

  const sql = await db().catch(() => null);
  if (!sql) return json({ ok: false, message: "Database unavailable." }, 200);
  const name = typeof body.actor === "string" && body.actor.trim() ? body.actor.trim().slice(0, 60) : "host";
  const r = await overrideGuest(sql, id, {
    guest_id: guestId,
    status: status as "ATTENDING" | "DECLINED",
    plus_ones: plus,
    note: typeof body.note === "string" ? body.note : null,
    actor: `${name} (dashboard ${clientHash(req).slice(0, 6)})`,
  });
  if (!r.ok) return json({ ok: false, message: r.message }, r.status);
  return json({ ...r, message: `Override saved${r.correction ? " and stored as an eval correction" : ""}. No email was sent.` });
}, 200);
