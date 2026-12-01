# CLAUDE.md — Basil & Brass RSVP Agent

Read `SPEC.md` for the full specification. This file holds the rules that must survive
context compaction. Re-read it if you are ever unsure.

## What this is

An autonomous RSVP agent. A host uploads one Excel file; the system emails every guest,
chases non-repliers, understands free-text replies, enforces venue capacity with VIP
priority, and emails the host a final headcount plus dietary summary when the RSVP window
closes. Mesa School of Business mid-term assessment. Graded by an automated script that
POSTs input files and checks the response.

## Non-negotiables

1. `src/engine/` is **pure** — no I/O, no DB, no email, no network, no `Date.now()` passed
   implicitly. Same input, byte-identical output. It must not import from `src/db/`,
   `src/email/`, or `src/ai/`.
2. Email is an **adapter** around the engine, not the architecture.
3. The system **never emails the caterer**. The case study asks for it; the constraints
   section overrides it.
4. A run in state `INVALID` **cannot send a single guest email**. Enforce structurally, not
   by convention.
5. Every outbound subject starts with `[<event_id>] `.
6. Report format is exact: ` | ` separators (space-pipe-space), original roster order, and
   only these four labels — `ATTENDING`, `DECLINED`, `WAITLISTED`, `NO_REPLY`.
7. `HEADCOUNT_FIELD_MODE` in `src/config.ts` flips the third field between `plus_ones` and
   `total_seats`. Both paths stay tested. Default is `total_seats` (changed 1 Dec; see README).
8. Maximum **two reminders** per guest, ever. Clarification is a separate counter and
   happens **once**.
9. Declined and opted-out guests are never emailed again.
10. Seating: VIPs first, then reply order. Parties are **atomic**. Capacity is never
    exceeded. First-fit — skip a party that doesn't fit and keep going.
11. An unreplied VIP at close triggers an immediate separate `ESCALATION [Gxxx]` email and
    is **not counted** in the headcount.
12. Gemini **always** has the deterministic keyword classifier behind it. Timeout 8s,
    `temperature: 0`. Never block on the LLM, never crash because of it.
13. **No 500s.** Validation problems return 400 with structured errors. `/api/health`
    always answers 200.
14. **No login wall.** The deployed link just opens.
15. Vercel deploys from the public GitHub repo's main branch. Never `vercel --prod` from
    local — the grader checks that the live app runs the repo's code.

## Runtime constraints that bite

- **Vercel Hobby cron runs once per day.** A sub-daily cron expression *fails at deploy
  time*. `/api/tick` is driven by cron-job.org every 60s, plus dashboard polling, plus a
  manual button. Keep it idempotent.
- Vercel blocks outbound **port 25 only**. Gmail SMTP on **465 with `secure: true`** works.
- Use the **Node runtime**, never Edge — Edge has no raw sockets.
- `maxDuration = 300` on `/api/run` and `/api/tick`.
- Resend's inbound webhook carries **metadata only**. Fetch the body with
  `resend.emails.receiving.get()`. Always return 200 or Resend retries forever.
- Resend free: 100 emails/day. Gmail: ~500/day. Resend cannot *send* to arbitrary
  recipients without a verified domain, which is why sending goes through Gmail.
- Neon via `@neondatabase/serverless` (HTTP driver), not a TCP pool.

## Input parsing must be tolerant

Graders send files we have not seen. Match sheet names and headers case-insensitively and
trimmed, ignoring spaces/underscores/hyphens. If sheet names don't match, identify sheets
**by their columns**. Coerce numeric strings. Ignore unknown extra sheets and columns
rather than failing. Collect **all** validation errors and report them together.

## Accept input four ways

`multipart/form-data` (first file part, any field name), raw binary body, base64 in JSON
under `file`/`data`/`content`/`xlsx`/`base64`, and a `url` to fetch. Mount the handler at
`/api/run`, `/api/upload`, `/api/process`, `/api/submit`, and `POST /`.

## Return everything, in every shape

One response carries structured JSON (`guests[]`, `total_headcount`, `dietary{}`), a
`lines[]` array, and a `report` string holding the exact text block. `Accept: text/plain`
returns the bare block. Whatever the grading script asserts on, it is present.

## Documented judgement calls

These are deliberate. Keep them in the README's "Design decisions" section.

- The `| 2` field is ambiguous in the brief; default is total seats (moved from plus-ones on 1 Dec), behind a config flag.
- `OPTED_OUT` and `UNCLEAR_FINAL` both map to `DECLINED` — the brief defines only four labels.
- Parties are atomic; allocation is first-fit.
- The caterer is never emailed, despite the case study.

## Working style

- Write tests alongside the engine, not afterwards. The engine is pure, so test it hard.
- Commit in small, working increments with clear messages.
- Never commit secrets. `.env.example` has every key with no values.
- When something in `SPEC.md` is ambiguous, ask rather than guess. When you must decide,
  decide and add it to the README's design-decisions section.

## Amendments agreed 30 Nov 2026 — these OVERRIDE SPEC.md where they conflict

Deadline: 1 Dec 2026 EOD. Full scope. Work in blocks A–H; stop at GATE 1 (after A), GATE 2
(after C), GATE 3 (after F) and wait for the user. Commit + deploy at the end of every block.

- **Engine input is already-classified replies.** Classification (Gemini → fallback) is a
  separate stage; its output is persisted, so any run replays byte-identically. The engine
  never calls an LLM.
- **Locking:** no `FOR UPDATE SKIP LOCKED` / advisory locks (impossible over the Neon HTTP
  driver). Use a lease column on `runs` claimed by one atomic `UPDATE ... WHERE lease_until <
  now() RETURNING`, plus an **outbox** row (unique per run/guest/kind/seq) written and
  claimed before each send, so a crash mid-tick cannot double-send.
- **Reserved-domain suppression (non-negotiable):** never send to example.com/.org/.net, or
  any `.test`, `.invalid`, `.example`, `.localhost` address. Record as `simulated` (clear
  marker in dashboard + run_log); the full report is still generated. Per-run send cap +
  rate limit on the upload endpoint.
- **Reply-time email is "Got your reply"**, not "You're confirmed". Real seat confirmation
  or waitlist email goes out only at close. Waitlist wording is honest: seats are allocated
  once; no promise that a seat may free up.
- **Seating order** = timestamp of the FIRST reply that moved the guest into CONFIRMED_YES
  (not first reply overall). Latest clear answer wins until close; later YES→YES updates keep
  the original confirm timestamp. Replies after close are logged, never applied.
- **Dietary:** canonical internal tag uses underscores (`NUT_ALLERGY`, `GLUTEN_FREE`); the
  report renders spaces (`NUT ALLERGY`). Count per person when the reply says so ("both
  veg"), else per guest.
- **Classifier fallback:** `stop` (bare) is OPT_OUT; a hedge (maybe/let me check/...) beats a
  bare "yes"; party-size patterns ("2 of us", "we'll be 3") and basic Hinglish
  (haan/aa raha/nahi/...) supported.
- `POST /` reaches the run handler via middleware rewrite (page and route can't share `/`).
- CLARIFY_SENT with no answer at close → `NO_REPLY`; a VIP in that state is escalated.
- Total-seats mode: non-attending lines still print `0`.
- Missing `vip` column → everyone non-VIP + warning. Missing `name` → warning. Blank rows
  skipped. Duplicate guest emails → warning (route by reply token only).
  Reminder gap 0 → treated as 1 min; decimals rounded up. Window > 120 min → warning.
- Invalid upload → HTTP 400 with full JSON body.
- `docs/private/` (the course brief) is gitignored; do not commit it.
- **Opt-out (amended):** "never email again" binds OUTBOUND behaviour, not the count. An
  opted-out guest who later writes "I'm coming" → CONFIRMED_YES, counted and seated, timed
  by that new yes (outcome `reconsented`). Replies to their own message (got_reply, seat
  confirmation, waitlist) are allowed; reminders/clarifications never. `opted_out` is a
  sticky flag. Decline/unclear from an opted-out guest changes nothing.
- **Yes → no → yes** restarts seating time at the new yes (accepted).
- README architecture section must call out the `ValidInput` brand: only `validate()`
  can construct it, and guest-send paths require it — invalid uploads can't reach a guest
  send, enforced by the compiler.

## Block F decisions (1 Dec 2026)

- **Gemini:** `gemini-3.8-flash` (Google AI docs, 1 Dec) over REST with `x-goog-api-key`,
  hard 8s deadline that does not rely on fetch honouring abort. Google deprecates
  `temperature` for Gemini 3+: we send `temperature: 0` and step down to plainer bodies on
  a 400. Determinism comes from persisting classifications, not sampling. Explicit opt-out
  phrases override the model (safety). Every fallback records `fallback_reason`.
- **Evals:** `npm run eval` (never in `npm test`, never gates deploys). Dataset
  `evals/dataset.jsonl` + DB `corrections`. Gate: production intent accuracy ≥ 0.90.
- **Kill switch:** `system_flags.sending_paused`, checked before every outbox claim;
  unreadable flag = paused. Per-run abort sets `runs.guest_mail_aborted` and cancels queued
  guest mail; host mail still goes.
- **Overrides:** host-only, before close, audited in `overrides`, labelled in
  `corrections`; never send email. `mail_suppressed` (set on opt-out, cleared only when the
  guest writes back) means an override can count an opted-out guest but never email them.
- DB tests (`npm run test:db`) run files sequentially; they share global flags.
- Cleanup (`npm run cleanup -- --yes`) only when the user says, immediately before recording.
