// Host override: the host corrects a judgement before the window closes. Every override is
// audited (who, when, from what to what, and the classification it disagreed with) and, when
// it corrects a classified reply, stored as a labelled correction that npm run eval folds
// into its dataset. Overrides never send email.
import { applyOverride } from "@/engine/lifecycle";
import { computeSeating, labelFor } from "@/engine/report";
import type { Classification, RunState } from "@/engine/types";
import type { Sql } from "@/db/client";
import * as Q from "@/db/queries";
import { newOwner } from "./http";

export interface OverrideRequest {
  guest_id: string;
  status: "ATTENDING" | "DECLINED";
  plus_ones?: number | null;
  note?: string | null;
  actor: string;
}

export type OverrideOutcome =
  | { ok: true; override_id: number; correction: boolean; from: { state: string; plus_ones: number }; to: { state: string; plus_ones: number } }
  | { ok: false; status: number; message: string };

function labels(state: RunState) {
  const seated = computeSeating(state);
  return new Map(state.guests.map((g) => [g.guest_id, labelFor(g, seated)]));
}

export async function overrideGuest(sql: Sql, runId: string, req: OverrideRequest, now = Date.now()): Promise<OverrideOutcome> {
  const owner = newOwner();
  let claimed = await Q.claimLease(sql, runId, owner, 45);
  const deadline = Date.now() + 8000;
  while (!claimed && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 600));
    claimed = await Q.claimLease(sql, runId, owner, 45);
  }
  if (!claimed) return { ok: false, status: 409, message: "The run is busy; try again in a moment." };
  try {
    const run = await Q.getRun(sql, runId);
    if (!run || !run.state) return { ok: false, status: 404, message: `No run with id "${runId}".` };
    if (run.mode !== "live" || run.status !== "OPEN") return { ok: false, status: 409, message: "Overrides are only possible on a live run whose window is still open." };

    const guest = run.state.guests.find((g) => g.guest_id.toLowerCase() === req.guest_id.toLowerCase());
    if (!guest) return { ok: false, status: 404, message: `No guest ${req.guest_id} in this run.` };

    const r = applyOverride(run.state, guest.guest_id, { to: req.status === "ATTENDING" ? "CONFIRMED_YES" : "CONFIRMED_NO", plus_ones: req.plus_ones }, now);
    if (!r.ok) {
      const msg = r.error === "closed" ? "The RSVP window has closed; overrides are no longer possible." : r.error === "no_change" ? "That is already the guest's status." : "Unknown guest.";
      return { ok: false, status: r.error === "no_change" ? 200 : 409, message: msg };
    }

    const latest = (await sql.query(
      `SELECT cleaned, body, classification FROM inbound WHERE run_id = $1 AND guest_id = $2 AND classification IS NOT NULL ORDER BY received_at DESC, id DESC LIMIT 1`,
      [runId, guest.guest_id],
    )) as { cleaned: string | null; body: string | null; classification: Classification | null }[];
    const reply = latest[0];
    const replyText = (reply?.cleaned || reply?.body || "").trim() || null;
    const expectedIntent = req.status;

    const before = r.before;
    const after = r.after;
    const auditMeta = { from: { state: before.state, plus_ones: before.plus_ones }, to: { state: after.state, plus_ones: after.plus_ones }, actor: req.actor };

    const results = await Q.atomically(sql, [
      Q.qUpdateRunState(sql, runId, run.version, { state: r.state, status: "OPEN", closed_at: null, final_report: null }),
      Q.qUpsertGuests(sql, runId, r.state.guests, labels(r.state)),
      sql.query(
        `WITH o AS (
           INSERT INTO overrides (run_id, guest_id, actor, from_state, to_state, from_plus_ones, to_plus_ones, classification, reply_text, note)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, $9, $10) RETURNING id
         ), c AS (
           INSERT INTO corrections (override_id, run_id, guest_id, reply_text, expected_intent, expected_plus_ones, expected_dietary, predicted, note)
           SELECT o.id, $1, $2, $9, $11, $12, $13::jsonb, $8::jsonb, $10 FROM o WHERE $9::text IS NOT NULL
           RETURNING id
         )
         SELECT (SELECT id FROM o) AS override_id, (SELECT count(*) FROM c) AS corrections`,
        [
          runId,
          guest.guest_id,
          req.actor,
          before.state,
          after.state,
          before.plus_ones,
          after.plus_ones,
          reply?.classification ? JSON.stringify(reply.classification) : null,
          replyText,
          req.note?.slice(0, 500) ?? null,
          expectedIntent,
          expectedIntent === "ATTENDING" ? after.plus_ones : null,
          expectedIntent === "ATTENDING" ? JSON.stringify(after.dietary ?? {}) : null,
        ],
      ),
      Q.qLog(sql, runId, [
        {
          level: "warn",
          message: `Host override ${guest.guest_id}: ${before.state}${before.state === "CONFIRMED_YES" ? ` +${before.plus_ones}` : ""} → ${after.state}${after.state === "CONFIRMED_YES" ? ` +${after.plus_ones}` : ""}${reply?.classification ? ` (classifier said ${reply.classification.intent} via ${reply.classification.source})` : ""}`,
          meta: auditMeta,
        },
      ]),
    ]);
    const row = results[2]?.[0] as { override_id: string; corrections: string } | undefined;
    return { ok: true, override_id: Number(row?.override_id ?? 0), correction: Number(row?.corrections ?? 0) > 0, ...auditMeta };
  } finally {
    await Q.releaseLease(sql, runId, owner).catch(() => undefined);
  }
}

export async function listOverrides(sql: Sql, runId: string) {
  const rows = (await sql.query(
    `SELECT o.id, o.guest_id, o.actor, o.from_state, o.to_state, o.from_plus_ones, o.to_plus_ones, o.classification, o.reply_text, o.note, o.created_at,
            EXISTS (SELECT 1 FROM corrections c WHERE c.override_id = o.id) AS correction
     FROM overrides o WHERE o.run_id = $1 ORDER BY o.id`,
    [runId],
  )) as Record<string, unknown>[];
  return rows.map((r) => ({
    id: Number(r.id),
    guest_id: String(r.guest_id),
    actor: String(r.actor),
    from_state: String(r.from_state),
    to_state: String(r.to_state),
    from_plus_ones: Number(r.from_plus_ones),
    to_plus_ones: Number(r.to_plus_ones),
    classification: (r.classification as Classification | null) ?? null,
    reply_text: (r.reply_text as string | null) ?? null,
    note: (r.note as string | null) ?? null,
    correction: Boolean(r.correction),
    created_at: new Date(r.created_at as string).toISOString(),
  }));
}

export type OverrideRow = Awaited<ReturnType<typeof listOverrides>>[number];
