# Basil & Brass — RSVP Headcount Agent

A host uploads one Excel guest list. The agent emails every guest, chases the ones who don't
reply (at most twice), reads their free-text answers, seats people within venue capacity — VIPs
first, then in reply order — and, when the RSVP window closes, emails the host one exact
headcount and dietary summary. Nobody on the team chases a single guest, and nothing ever goes
to the caterer.

**Live:** https://basil-brass-rsvp-five.vercel.app · **Health:** [`/api/health`](https://basil-brass-rsvp-five.vercel.app/api/health) · **Template:** [`/api/sample.xlsx`](https://basil-brass-rsvp-five.vercel.app/api/sample.xlsx)

Mesa School of Business, Term 2 mid-term build. Deployed by Vercel from this repository's
`main` branch — never from a laptop — so the live app always runs the code you see here.

---

## Architecture

```
                    ┌─────────────────────────────────────┐
                    │        PURE ENGINE (no I/O)         │
   xlsx ───────────►│  parse → validate → allocate seats  │──────► report
                    │  state machine → render report      │
                    └─────────────────────────────────────┘
                       ▲            ▲                 ▲
                       │   classified replies (persisted)
          ┌────────────┴──────────┐ │  ┌──────────────┴─────────────┐
          │   EMAIL ADAPTER       │ │  │   DIRECT ADAPTER           │
          │   Gmail SMTP out;     │ │  │   replies supplied inline  │
          │   Resend webhook +    │ │  │   (Replies sheet / JSON),  │
          │   Gmail IMAP in;      │ │  │   virtual clock, resolves  │
          │   outbox, tick, lease │ │  │   in-request               │
          └───────────────────────┘ │  └────────────────────────────┘
                     ┌──────────────┴───────────────┐
                     │ CLASSIFICATION STAGE         │
                     │ Gemini (gemini-3.8-flash)    │
                     │ → keyword fallback, always   │
                     └──────────────────────────────┘
```

- **`src/engine/` is pure.** No I/O, no database, no email, no clock, no randomness — enforced
  by an ESLint `no-restricted-imports` / `no-restricted-syntax` rule. Every function takes the
  current state and an explicit time and returns the new state plus the emails that should go
  out. Same input, byte-identical output (a test runs a full scenario twice and compares the
  JSON).
- **Email is an adapter.** The live adapter and the direct (test) adapter call the same engine
  functions and produce the same report; only where replies come from, and how long they take,
  differs.
- **Classification is its own stage**, outside the engine. Gemini decides, the deterministic
  keyword classifier sits permanently behind it, and every classification is persisted with
  the reply — so a run replays exactly even though an LLM was involved.

### Two independent guarantees that an invalid upload never reaches a guest

1. **Compiler-enforced.** `validate()` is the only function that can construct a `ValidInput`
   (a branded type). Starting a run, and therefore every code path that can produce a guest
   email, requires a `ValidInput`. An `INVALID` upload cannot type-check its way to a guest.
2. **Database-enforced.** A Postgres trigger on the outbox (`outbox_guard`) rejects any guest
   email for a run whose status is `INVALID`, and lets an `INVALID` run queue exactly one thing:
   a rejection notice to its own host. Verified against the live database: inserting an invite,
   addressing a rejection to anyone else, and rewriting the rejection into an invite are all
   refused.

Either layer alone would stop it. Both exist so that a bug in one cannot email a guest.

### The live loop

`/api/tick` is the heartbeat, driven by cron-job.org every minute (Vercel Hobby cron is
once a day), by the dashboard every 5 s, and by a "Run tick now" button. It is idempotent:

1. **Ingest** — pull replies from Gmail IMAP (throttled to once per 45 s), apply every stored
   reply through the engine's state machine.
2. **Chase** — invites, then reminders after `reminder_gap_minutes` of silence, never more than
   two, never after the window closes.
3. **Close** — allocate seats, send one `ESCALATION [Gxxx]` per unreplied VIP, the host's
   `Final headcount`, seat confirmations and waitlist notices. The close never runs on stale
   inbox state and never loses a reply: under the run's lease it polls Gmail (ignoring the
   45 s throttle), applies every pending reply, allocates, then commits state, closing emails
   and `CLOSED` in one transaction. That transaction's first statement locks the run row
   (reply inserts take a shared lock on it, so none can be stored mid-close) and its last
   statement aborts the close if any reply is still unprocessed — the close is then redone
   with it applied. A reply that arrives after the close commits is recorded as late, visibly.
   Inbox replies are timed by Gmail's own receipt time (IMAP `INTERNALDATE`), not the
   sender-controlled `Date:` header.
4. **Deliver** — drain the outbox.

Concurrency without locks (the Neon HTTP driver has no sessions): a **lease column** on each
run, claimed by one atomic `UPDATE … WHERE lease_until < now() RETURNING`, serialises
processing; every email is an **outbox row** keyed `(run_id, kind:guest:seq)` and is claimed by
an atomic `UPDATE` before it is sent. Delivery is at-most-once: a row found stuck in `sending`
after its claim expired is marked `unknown` and never retried, because Gmail may already have
accepted it.

### Inbound: two channels, one pipeline

Outbound mail carries `Reply-To: <token>@<id>.resend.app`. Human mail clients honour it, and
the reply arrives as a **Resend webhook** (signature verified before anything is read; body
fetched with `resend.emails.receiving.get()`). Automated responders often reply to the From
address instead, so the tick also **polls the Gmail inbox over IMAP** (993). Both feed one
pipeline — route → classify → store — deduplicated by the channel's id and by the RFC
Message-ID, so a reply seen on both channels is processed once. Routing: reply token →
In-Reply-To/References → sender in an open run → `[EV-xx]` subject + sender; anything else is
stored as unmatched, never dropped.

---

## Output — exact

Host email subject `[EV-01] Final headcount`; the body is exactly:

```
G001 | ATTENDING | 2
G002 | DECLINED | 0
G003 | WAITLISTED | 0
G004 | NO_REPLY | 0

TOTAL HEADCOUNT: 2

DIETARY REQUIREMENTS:
VEGETARIAN: 2
```

One line per guest in roster order, ` | ` separators, only the four labels; the number is the
seats that guest's party takes (see *Design decisions*). The same block is
returned by the API (`report`), as `lines[]`, as structured JSON (`guests[]`,
`total_headcount`, `dietary{}`), as `text/plain` (send `Accept: text/plain`), at
`/api/run/:id/report.txt`, and rendered byte-identically on the dashboard. Every email the
system sends starts its subject with `[<event_id>] `.

## API

| Endpoint | Purpose |
|---|---|
| `POST /api/run` (also `/api/upload`, `/api/process`, `/api/submit`, `POST /`) | Upload. Accepts multipart (first file part, any field name), a raw body, base64 in JSON (`file`/`data`/`content`/`xlsx`/`base64`, `data:` URLs too) or a `url`. `mode=live` (default) or `mode=direct`; a `Replies` sheet or a JSON `replies[]` switches to direct automatically. |
| `GET /api/run/:id` · `/report.txt` · `/activity` | Current state in the same shape · bare report · dashboard feed |
| `GET/POST /api/tick` | The heartbeat (`?run=<id>` for one run) |
| `POST /api/inbound` | Resend webhook (always 200) |
| `POST /api/simulate-reply` · `POST /api/close/:id` | Test harness: inject a reply through the real pipeline · force the window shut |
| `POST /api/run/:id/override` | Host override (audited) |
| `POST /api/admin/pause` · `/resume` · `POST /api/run/:id/abort` | Kill switch · per-run guest-mail abort |
| `GET /api/health` | Always 200. Database, Gemini, Gmail SMTP, Resend inbound, Gmail IMAP, kill switch, send budget, cron heartbeat |

Valid uploads return **200**. Invalid ones return **400** with every problem at once
(`errors[]` with stable codes such as `MISSING_SHEET_GUESTS`, `GUEST_NO_EMAIL`,
`EVENT_NO_HOST_EMAIL`, `INVALID_CAPACITY`, each naming the sheet, column or guest) and a
plain-English `message` that says whether the host could be notified. No endpoint returns a
500: an unexpected error becomes a structured body.

---

## Design decisions

These are judgement calls, made deliberately.

**The `| 2` field is never defined; we read it as the guest's seats (we changed the default).**
`G001 | ATTENDING | 2` could be the people a guest brings or the seats their party takes, and
both readings survive the brief's example. We first defaulted to plus-ones, then moved the
default to **total seats** after re-reading the brief: the case study's canonical reply is
"will bring my wife" — one plus-one, two seats — and the example line is exactly
`G001 | ATTENDING | 2`; the email is titled *Final headcount*, so each line is that guest's
headcount; and `ATTENDING | 0` for a guest coming alone would read as nobody attending. Now a
guest alone is `| 1`, a guest with one plus-one is `| 2`, and `WAITLISTED`, `DECLINED` and
`NO_REPLY` are `| 0` because they occupy no seats. `TOTAL HEADCOUNT` did not change: it is
still the sum of (1 + plus-ones) over attending guests, which is now simply the sum of the
lines (checked against the live dry run: 5 before, 5 after; G001 became 3, G007 became 2).
`HEADCOUNT_FIELD_MODE` in `src/config.ts` keeps the other reading one line away
(`"plus_ones"`), and both modes are tested. Runs that closed before the change keep the report
they actually emailed.

**The chase rhythm is the host's, not ours.** `reminder_gap_minutes` and `rsvp_window_minutes`
come from the uploaded file. The template's 15/45 is a demo-speed setting so a full lifecycle
can be watched in under an hour; a real event would use day-scale values (e.g. 1440/4320) and
the same code would chase once a day. The anti-nuisance guarantees hold whatever the numbers:
never more than two reminders, never after the window closes, never to a declined or opted-out
guest, and `List-Unsubscribe` on every guest email.

**Only four labels exist, so `OPTED_OUT` and `UNCLEAR_FINAL` both report as `DECLINED`.**
Internally there are six states (`PENDING`, `CLARIFY_SENT`, `CONFIRMED_YES`, `CONFIRMED_NO`,
`OPTED_OUT`, `UNCLEAR_FINAL`); the dashboard shows them, the host's email does not.
`CLARIFY_SENT` with no answer at close reports as `NO_REPLY`, and a VIP in that state is
escalated.

**Parties are atomic and allocation is first-fit.** A guest is never seated without their
plus-ones. If a party of 4 doesn't fit in the last 3 seats it is waitlisted and allocation
continues, so a later party of 2 can still be seated. Order: VIPs, then the time the guest's
*current* yes began, then `guest_id` (for determinism only).

**The caterer is never emailed.** The case study says the owner wants the headcount sent to the
caterer; the constraints section says the system talks to guests and the host only. The
constraint wins. The host receives the report and decides.

**The engine is pure and email is an adapter.** The grader is a script that cannot reply to
email, so the whole lifecycle must be exercisable without it (direct mode) — and the real email
path must be the same code, not a parallel implementation. Purity also makes the hard parts
(allocation, the state machine, the report) testable in milliseconds.

**"Never email again" binds what we send, not what we count.** An opted-out guest is never
chased. If they later write back of their own accord saying they are coming, they are counted
and seated (timed by that new yes), and replies to their own message are allowed. A host
override can count an opted-out guest but can never cause them to be emailed.

**Changed minds.** The latest clear answer wins until the window closes. Seating time is when
the guest's current yes began: yes → no → yes restarts it, so nobody holds an early seat
through a decline; yes → yes (adding a companion) keeps it. Unclear replies never overwrite a
clear answer. Replies after close, or dated before the run began, are recorded but never
applied.

**Reply-time email says "Got your reply", not "You're confirmed".** Seats are allocated once, at
close, so a guest who replies early can still be outranked by a VIP who replies later.
Confirmation and waitlist emails go out only at close, and the waitlist email says plainly that
the guest is not confirmed — it makes no promise that a seat will free up.

**Auto-replies are classified, not discarded.** Headers alone never discard a message: an
automated responder with `Auto-Submitted: auto-replied` saying "Yes, I'll be there, +1" is
processed. Only a message with auto-reply markers *and* no RSVP signal at all (a pure
out-of-office) is set aside.

**Reserved test domains are simulated, never sent.** Mail to `example.com/.org/.net` or any
`.test`, `.invalid`, `.example`, `.localhost` address is recorded as `simulated` and the full
report is still produced. The matcher (`src/engine/address.ts`) checks exact domains and final
labels only; a test proves real look-alikes (`example.co.in`, `test.com`, `invalid.com`, …) are
never suppressed.

**Throttle the sending, never the upload.** A valid upload always gets a run and a 200 with the
correct report. Guest emails beyond the send budget (env-configurable; defaults 200/hour and
400/day per client, 450/day overall, never above 480 — Gmail allows about 500) are recorded as
`throttled`. Host emails are never throttled.

**Deliverability.** Plain text, one sender, no tracking. Host emails first; guest emails one at
a time over one SMTP connection in batches of 5 with a 2-second pause; a `List-Unsubscribe`
header points at the reply address with `STOP`.

**Explicit opt-out phrases beat the model.** If a reply contains "stop", "unsubscribe", "remove
me" and similar, it is an opt-out whatever Gemini says. Never emailing someone who asked us to
stop matters more than any classification.

**Gemini settings.** `gemini-3.8-flash` (current Flash model per Google's docs at build time),
`temperature: 0`, low thinking, 8-second hard deadline that does not rely on `fetch` honouring
abort. Google's Gemini 3 notes deprecate `temperature`; the API currently accepts it, and the
client steps down to a plainer request if it is ever rejected. No `responseSchema`: measured
against the live API, schema-constrained decoding took 3–7 s with spikes past 17 s, so about a
quarter of replies fell back; without it calls take 2.5–4 s and the parser validates every
field strictly anyway.

**Tolerant input.** Sheets are found by name or, failing that, by their columns; headers match
case-, space-, underscore- and hyphen-insensitively; title rows above the header, vertical
event sheets, `mailto:` and `Name <email>` addresses, numbers stored as text, and extra sheets
or columns are all accepted. A missing `vip` column means nobody is a VIP (warning), a reminder
gap of 0 is treated as 1 minute, decimals are rounded, and a window over 120 minutes is a
warning. Every error is reported at once.

## Evaluation

`npm run eval` runs a labelled dataset (`evals/dataset.jsonl`: 42 replies from the unit tests
with human labels, plus hard cases — a substitute guest, a mind changed mid-message, forwarded
threads, signature-only replies, automated responders) through the production path and through
the keyword fallback alone, side by side. Host overrides are stored as labelled corrections and
folded into the dataset automatically, so production disagreement becomes eval data. It is not
part of `npm test` and never gates a deploy (it costs API calls); it exits non-zero below 0.90
intent accuracy.

| 62 cases (1 Dec 2026, latest run) | gemini-3.8-flash | keywords only |
|---|---|---|
| Intent accuracy | **96.8%** | 88.7% |
| Recall, DECLINED | 90.9% | 72.7% |
| Plus-ones exact | 96.6% | 89.7% |
| Dietary tag recall | 100% | 93.8% |
| Fell back to keywords | 4/62 (1 empty reply by design, 3 timeouts the fallback caught) | — |
| Mean latency | 6.0 s | 1 ms |

The first real run (before the `responseSchema` fix) passed its gate at 94.9% while **14 of 59
replies — about 1 in 4 — had silently fallen back to keywords**; that is the finding that
justified the eval. Gemini's latency varies through the day (3.0 s mean in one run, 6.0 s in
another), which is exactly why the keyword fallback sits permanently behind it.

## Operating it

- **Dashboard** (`/run/:id`): live seat meter and countdown, the guest table, a Resend-style
  email log, the report as a receipt, and a per-guest **decision trail** — the raw reply, which
  classifier decided and why the fallback was used, the parsed fields, every email sent, and
  the allocator's position and verdict.
- **Host override**: correct a guest's status or plus-ones before close, from the decision
  trail. Audited (who, when, from what to what, which classification it disagreed with) and
  stored as an eval correction. Never sends email.
- **Kill switch**: pause all outbound email (queued mail stays queued; replies are still read
  and runs still close), or stop guest email for one run.
- **Degradation is visible**: `/api/health` reports each subsystem, and the dashboard's status
  strip shows how many replies used the fallback and how many emails were simulated,
  throttled, cancelled or failed.
- **Privacy**: the IMAP channel reads the sending account's real inbox, so only mail that is
  plausibly an RSVP reply is ever stored; at the end of each run, stored messages that turned
  out to carry no RSVP signal are purged.

## Setup

Requires Node 20+.

```bash
npm install
cp .env.example .env.local     # or: vercel env pull .env.local
npm run dev
```

| Variable | What |
|---|---|
| `DATABASE_URL` | Neon Postgres. Provisioned through Vercel's Neon integration; the schema is applied automatically on first use. |
| `GMAIL_USER`, `GMAIL_APP_PASSWORD` | Sending account and a Google App Password (2-step verification on). Also used for IMAP (enable IMAP for Workspace accounts). |
| `RESEND_API_KEY`, `RESEND_WEBHOOK_SECRET`, `RESEND_INBOUND_DOMAIN` | Resend receiving: the `<id>.resend.app` domain, and a webhook for `email.received` → `https://<app>/api/inbound` with its signing secret. |
| `GEMINI_API_KEY` | Google AI Studio key. Optional — without it every reply uses the keyword classifier. |
| `SEND_BUDGET_PER_CLIENT_HOUR`, `SEND_BUDGET_PER_CLIENT_DAY`, `SEND_BUDGET_GLOBAL_DAY` | Optional; defaults 200 / 400 / 450. |
| `GEMINI_MODEL` | Optional; default `gemini-3.8-flash`. |

**Scheduler.** Create a cron-job.org job: `POST https://<app>/api/tick` every minute. Vercel
Hobby cron runs only once a day (a sub-daily expression fails at deploy). `/api/health` shows
the last tick and ticks in the last 10 minutes.

**Secrets on Vercel.** Add them in the project's *Settings → Environment Variables*. Vercel
marks Production values *Sensitive*, and Sensitive values can never be pulled to a laptop; add
the same key under *Development* too if you want `npm run eval` to use it locally.

## Tests

```bash
npm test             # 230 unit + integration tests (engine, classifier, API routes, templates)
npm run test:db      # 20 database tests on an isolated Neon branch (TEST_DATABASE_URL in .env.test.local)
npm run test:smoke   # 27 checks against the live URL
npm run eval         # classifier eval (calls Gemini)
npm run fixtures     # regenerate the 25 test workbooks
npm run cleanup      # list test runs (example.com events); add -- --yes to delete them
```

`test:db` refuses to run against the production database. It once shared it: the live cron tick
picked up the tests' open runs and emailed their made-up addresses. That is why it now has its
own branch.

## Demo video

`video/` (its own `package.json`, never installed by Vercel) records the demo footage against
the live site with Playwright — 1280×720, one clip per segment, a drawn cursor, real
drag-and-drop uploads — and assembles it with ffmpeg:

```bash
cd video && npm install
npm run record                                       # segments -> out/segments, out/manifest.json
npm run assemble                                     # silent cut -> out/basil-brass-demo.mp4
node assemble.mjs --inbox inbox.mp4 --audio voice.m4a  # splice the inbox capture and voiceover
```

The narration script, timed to the cut, is `docs/NARRATION.md`.

## Known limits

- **Gmail sending**: about 500 messages a day for a consumer account (more for Workspace); the
  global send budget stays under it.
- **Resend free tier**: 100 emails a day, and inbound mail counts against it. Resend is used only
  to receive.
- **Vercel request bodies above 4.5 MB** are rejected by Vercel before the app runs; the upload
  page checks for 4 MB first. Guest lists are a few kilobytes.
- **No login.** The brief requires that the link just opens, so the dashboard, test harness,
  kill switch and overrides are public. Every action is logged with a hashed client id.
  Guest names and emails are visible on run dashboards.
- **IMAP polls the real inbox** of the sending account (filtered and purged as above). A
  dedicated sending account is better.
- **Determinism is about the engine.** Given the same classified replies it is byte-identical;
  Gemini's classifications are persisted, not regenerated.
