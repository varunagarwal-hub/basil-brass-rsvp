# Basil & Brass — RSVP Headcount Agent
## Build specification for Claude Code

You are building a production-quality autonomous RSVP agent for a Mesa School of Business
mid-term assessment. Read this entire document before writing any code. Build it properly —
this is a real system, not a demo. Ask me before deviating from anything marked
**NON-NEGOTIABLE**.

---

## 1. The business problem

Basil & Brass is an events agency in Pune running ~15 client dinners and offsites a month,
40–120 guests each. Today an executive emails the guest list, chases non-repliers, and keeps
a tally in a spreadsheet. The final headcount is wrong one event in three; the caterer
over-orders; it costs ₹40,000–60,000 each time.

The host uploads one Excel file and receives back a reliable headcount and a dietary summary.
Nobody on the team chases a single guest.

**The system emails guests and the host only. It NEVER contacts the caterer.** The case study
mentions the owner wanting the headcount sent straight to the caterer; the constraints section
of the brief overrides this. Do not build caterer email. *(NON-NEGOTIABLE)*

---

## 2. Input format — exact

A single `.xlsx` workbook with two sheets.

**Sheet `Guests`** — one row per guest:

| guest_id | name | email | vip |
|---|---|---|---|
| G001 | Neha Joshi | neha.joshi@example.com | Yes |

**Sheet `Event`** — exactly one data row:

| event_id | event_name | venue_capacity | host_email | reminder_gap_minutes | rsvp_window_minutes |
|---|---|---|---|---|---|
| EV-01 | Annual Client Dinner | 60 | host@example.com | 15 | 45 |

So a full run completes in 45 minutes: invite at t=0, reminder at t=15, reminder at t=30,
window closes at t=45.

### Parse tolerantly *(NON-NEGOTIABLE)*

We get the format in advance but not the exact file. Graders will send new files.

- Match sheet names case-insensitively and trimmed. Accept `Guests`/`guests`/`GUEST LIST`.
- **If sheet names don't match, identify sheets by their columns.** A sheet containing a
  guest-id-like and an email-like column is the guest sheet.
- Match headers case-insensitively, trimmed, ignoring underscores/spaces/hyphens:
  `guest_id` ≡ `guestid` ≡ `Guest ID` ≡ `GUEST-ID`.
- `vip` truthy values: `yes`, `y`, `true`, `1`, `✓`, `vip`. Everything else (including blank)
  is false.
- Numeric fields may arrive as strings. Coerce. `"60"` → 60.
- Ignore unknown extra sheets and extra columns rather than failing on them.
- Trim whitespace from every cell value. Lowercase emails for comparison, preserve for display.

---

## 3. Domain rules — the heart of the system

Implement these as a **pure, deterministic, side-effect-free engine**. No I/O, no email, no DB
calls inside it. Same input → byte-identical output, every time. *(NON-NEGOTIABLE)*

### 3.1 Outreach sequence

- Every guest is emailed **once** at t=0 asking three things: are you coming, are you bringing
  anyone, do you have dietary requirements.
- A guest who has not replied gets a reminder after `reminder_gap_minutes` has elapsed since
  the last outbound email to them.
- **Maximum two reminders in total**, ever.
- A guest who has DECLINED is never emailed again.
- A guest who has asked to be left alone (opt-out) is never emailed again.
- No reminder fires after the RSVP window has closed.

### 3.2 Understanding replies

Guests answer in their own words: *"will bring my wife"*, *"maybe, let me check"*,
*"sure — 2 of us, both veg"*, *"please stop emailing me"*.

- A reply that is unclear or says "maybe" triggers **exactly one** clarifying email.
- If still unclear after that clarification, the guest is **counted as not attending**.
- The clarification counter is **separate** from the reminder counter. A clarification is not
  a reminder.

### 3.3 Capacity and seating

- Anyone a guest brings takes a seat. Capacity applies to **guests + plus-ones together**.
- The venue can never exceed `venue_capacity`.
- When demand exceeds seats: **VIPs first, then everyone else in the order they replied.**
- Everyone who doesn't fit is told clearly they are on the waitlist.

**Allocation algorithm** (run once, at window close):

```
seated = 0
queue = [all guests with status CONFIRMED_YES]
sort queue by: (vip DESC, replied_at ASC, guest_id ASC)
for guest in queue:
    party = 1 + guest.plus_ones
    if seated + party <= venue_capacity:
        guest.final = ATTENDING
        seated += party
    else:
        guest.final = WAITLISTED
```

Two decisions baked in, both documented in the README:
1. **Parties are atomic.** Never seat a guest but not their plus-one.
2. **First-fit, not stop-at-first-overflow.** If a party of 4 doesn't fit in 3 remaining seats,
   waitlist it and keep going — a later party of 2 may still fit. This maximises seat use.

The `guest_id ASC` tiebreaker exists purely for determinism when two replies share a timestamp.

### 3.4 VIP escalation

If a VIP has not replied when the window closes:
- The VIP is **not counted** in the headcount.
- The host is notified **immediately**, in a **separate email**, subject `ESCALATION [G004]`.
- One escalation email per unreplied VIP.

### 3.5 Guest state machine

Internal states (richer than the four output labels):

```
PENDING        → invited, awaiting reply
CLARIFY_SENT   → replied unclearly, clarification sent, awaiting
CONFIRMED_YES  → attending; plus_ones and dietary captured
CONFIRMED_NO   → declined
OPTED_OUT      → asked to be left alone
UNCLEAR_FINAL  → still unclear after clarification
```

Mapping to the four output labels at window close:

| Internal state | Output label |
|---|---|
| CONFIRMED_YES + seated | `ATTENDING` |
| CONFIRMED_YES + not seated | `WAITLISTED` |
| CONFIRMED_NO | `DECLINED` |
| OPTED_OUT | `DECLINED` |
| UNCLEAR_FINAL | `DECLINED` |
| PENDING or CLARIFY_SENT | `NO_REPLY` |

The brief defines only those four labels, so only those four may appear in the host's email.
The richer internal state is shown in the dashboard UI and stored in the DB. Document the
OPTED_OUT → DECLINED and UNCLEAR_FINAL → DECLINED mappings in the README as judgement calls.

---

## 4. Output format — exact *(NON-NEGOTIABLE)*

### 4.1 The host's final email

Subject: `[EV-01] Final headcount`

Body:

```
G001 | ATTENDING | 2
G002 | DECLINED | 0
G003 | WAITLISTED | 0
G004 | NO_REPLY | 0

TOTAL HEADCOUNT: 12

DIETARY REQUIREMENTS:
VEGETARIAN: 4
VEGAN: 1
NUT ALLERGY: 1
```

Rules:
- One line per guest, **in the original roster order from the file**. Not sorted by status.
- Separator is exactly ` | ` — space, pipe, space.
- `TOTAL HEADCOUNT` = sum over ATTENDING guests of `(1 + plus_ones)`. Waitlisted and declined
  contribute zero.
- Dietary counts cover **ATTENDING guests only** — waitlisted people don't eat.
- Dietary tags uppercase, sorted alphabetically for determinism.
- If no dietary requirements at all, print `DIETARY REQUIREMENTS:` followed by `NONE`.

### 4.2 The third field — build it both ways *(NON-NEGOTIABLE)*

The brief is genuinely ambiguous about whether the number in `G001 | ATTENDING | 2` is the
**plus-ones** the guest brings or the **total seats** for their party. Both readings survive
the worked example.

Implement a single config constant:

```ts
// src/config.ts
export const HEADCOUNT_FIELD_MODE: 'plus_ones' | 'total_seats' = 'plus_ones';
```

`plus_ones` is the default. Flipping to `total_seats` must change only the per-line number
(a guest attending alone becomes `| 1`), never the `TOTAL HEADCOUNT`. Cover both modes with
unit tests. Document the ambiguity and the default in the README.

### 4.3 Subject lines

**Every** email the system sends starts with `[<event_id>] `. *(NON-NEGOTIABLE)*

| Email | Subject |
|---|---|
| Invite | `[EV-01] RSVP: Annual Client Dinner` |
| Reminder | `[EV-01] Reminder: RSVP for Annual Client Dinner` |
| Clarification | `[EV-01] Quick clarification: Annual Client Dinner` |
| Confirmation to guest | `[EV-01] You're confirmed: Annual Client Dinner` |
| Waitlist notice | `[EV-01] Waitlist: Annual Client Dinner` |
| Host final report | `[EV-01] Final headcount` |
| VIP escalation | `[EV-01] ESCALATION [G004]` |
| Validation failure | `[EV-01] Upload rejected: errors found` |

If `event_id` cannot be parsed from a malformed file, omit the prefix rather than printing
`[undefined]`.

---

## 5. Validation — fail closed *(NON-NEGOTIABLE)*

If the file is incomplete or doesn't make sense, the host is told clearly what's wrong and
**nothing goes out to guests**. Enforce this with a hard gate: a run in state `INVALID` must
make it structurally impossible to send a guest email.

Enumerate every failure with a stable error code:

| Code | Condition |
|---|---|
| `NO_FILE_PROVIDED` | Request contained no file |
| `NOT_AN_XLSX` | Wrong magic bytes / unparseable |
| `FILE_TOO_LARGE` | Over 5 MB |
| `MISSING_SHEET_GUESTS` | No guest sheet found by name or shape |
| `MISSING_SHEET_EVENT` | No event sheet found by name or shape |
| `EMPTY_GUEST_LIST` | Guest sheet has headers but zero data rows |
| `MISSING_COLUMN` | A required column absent — name which sheet and column |
| `GUEST_NO_ID` | A guest row has a blank `guest_id` |
| `GUEST_NO_EMAIL` | A guest row has a blank `email` — name the guest_id |
| `GUEST_INVALID_EMAIL` | Fails RFC-ish validation — name the guest_id and the value |
| `DUPLICATE_GUEST_ID` | Same `guest_id` twice — name it |
| `EVENT_NO_ID` | Blank `event_id` |
| `EVENT_NO_HOST_EMAIL` | Blank `host_email` |
| `EVENT_INVALID_HOST_EMAIL` | Malformed `host_email` |
| `INVALID_CAPACITY` | Missing, non-numeric, zero or negative |
| `INVALID_REMINDER_GAP` | Missing, non-numeric, or negative |
| `INVALID_RSVP_WINDOW` | Missing, non-numeric, or ≤ 0 |

**Collect all errors and report them together.** Don't bail on the first one — a host fixing
one problem at a time is exactly the frustration we're removing.

Warnings (non-blocking, surfaced but the run proceeds):
- `EVENT_MULTIPLE_ROWS` — more than one event row; use the first.
- `REMINDER_GAP_EXCEEDS_WINDOW` — no reminder can ever fire.
- `CAPACITY_BELOW_GUEST_COUNT` — waitlisting is guaranteed.

**If `host_email` itself is missing or invalid**, we cannot email the host. Surface the errors
in the API response and the UI instead, and say plainly in the response that the host could
not be notified because the file has no usable host email.

---

## 6. Architecture *(NON-NEGOTIABLE)*

```
                    ┌─────────────────────────────────────┐
                    │        PURE ENGINE (no I/O)         │
   xlsx ───────────►│  parse → validate → classify →      │──────► report
                    │  allocate seats → render report     │
                    └─────────────────────────────────────┘
                       ▲                              ▲
          ┌────────────┴──────────┐    ┌──────────────┴─────────────┐
          │   EMAIL ADAPTER       │    │   DIRECT ADAPTER           │
          │   real replies via    │    │   replies supplied inline, │
          │   Gmail + Resend,     │    │   resolves in-request      │
          │   over the real       │    │   (deterministic testing)  │
          │   45-minute window    │    │                            │
          └───────────────────────┘    └────────────────────────────┘
```

The engine is the product. Email is an adapter around it. Both adapters call identical engine
code and produce identical reports — the only difference is where replies come from and how
long they take to arrive.

This matters because the build is graded by an automated script that sends inputs and checks
what comes back. A script cannot reply to emails. The direct adapter lets the whole lifecycle
be exercised deterministically without weakening the real email system in any way.

### Directory layout

```
src/
  engine/           # PURE. no imports from db/ or email/. heavily unit-tested.
    parse.ts        # xlsx → RawWorkbook
    validate.ts     # RawWorkbook → ValidationResult
    classify.ts     # reply text → Intent (deterministic fallback only)
    allocate.ts     # confirmed guests + capacity → seating
    report.ts       # state → the exact text block
    types.ts
  ai/
    gemini.ts       # LLM classification, wraps engine/classify.ts as fallback
  email/
    provider.ts     # MailProvider interface
    gmail.ts        # SMTP send
    resend-inbound.ts
    templates.ts
  db/
    client.ts
    schema.sql
    queries.ts
  app/
    api/...
    run/[id]/page.tsx
    page.tsx
scripts/
  generate-fixtures.ts
  smoke.ts
tests/
  engine/*.test.ts
  api/*.test.ts
  fixtures/*.xlsx
```

`src/engine/` must not import from `src/db/`, `src/email/`, or `src/ai/`. Enforce with an
ESLint `no-restricted-imports` rule.

---

## 7. Tech stack

| Layer | Choice | Notes |
|---|---|---|
| Framework | Next.js 15, App Router, TypeScript strict | |
| Hosting | Vercel Hobby | |
| Runtime | **Node.js** — `export const runtime = 'nodejs'` | Edge has no raw sockets; SMTP would fail |
| DB | Neon Postgres via `@neondatabase/serverless` | HTTP driver — no TCP pool exhaustion on serverless |
| Excel | `xlsx` (SheetJS) | |
| Send | `nodemailer` → Gmail SMTP, **port 465, `secure: true`** | Vercel blocks port 25 only |
| Receive | Resend inbound webhook | |
| LLM | Gemini Flash (verify the current model id from Google's docs at build time), `temperature: 0` | |
| Scheduling | External pinger → `/api/tick` | |
| Tests | Vitest | |
| Styling | Tailwind | |

Set `export const maxDuration = 300` on `/api/run` and `/api/tick`. Vercel Hobby allows 300s.

### Why this email stack

Resend **cannot send** to arbitrary recipients without a verified domain — `onboarding@resend.dev`
returns 403 for any address but the account owner's, and no free domain can be provisioned
reliably inside the build window. Gmail SMTP sends to anyone, needs no DNS, and allows ~500/day
against Resend's 100.

Resend **can receive** with no domain at all: every account gets `<id>.resend.app` with zero
DNS setup, and delivers mail as an HTTPS webhook. That beats IMAP polling here, because polling
from Vercel means ~1,440 fresh logins a day from rotating serverless IPs, which is what trips
Gmail's security flagging.

Put both behind a `MailProvider` interface so either half can be swapped.

### Scheduling — important

**Vercel Hobby cron runs once per day, and a more frequent cron expression fails at deploy
time.** Do not attempt `*/1 * * * *`. Instead, `/api/tick` is a single idempotent endpoint
driven by three independent triggers:

1. **cron-job.org** (free, 60-second interval) — the primary driver.
2. The dashboard polls it every 5 seconds while open.
3. A manual "Run tick now" button in the UI.

Because the handler is idempotent, concurrent or duplicate ticks are harmless. Guard with a
`SELECT ... FOR UPDATE SKIP LOCKED` advisory lock per event so two ticks can't double-send.

---

## 8. Data model

```sql
CREATE TABLE IF NOT EXISTS runs (
  id              TEXT PRIMARY KEY,          -- nanoid
  event_id        TEXT,
  event_name      TEXT,
  venue_capacity  INTEGER,
  host_email      TEXT,
  reminder_gap_minutes  INTEGER,
  rsvp_window_minutes   INTEGER,
  mode            TEXT NOT NULL,             -- 'live' | 'direct'
  status          TEXT NOT NULL,             -- 'INVALID' | 'OPEN' | 'CLOSED'
  file_hash       TEXT,
  validation      JSONB,                     -- errors[] and warnings[]
  started_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  closes_at       TIMESTAMPTZ,
  closed_at       TIMESTAMPTZ,
  final_report    TEXT
);

CREATE TABLE IF NOT EXISTS guests (
  run_id          TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  guest_id        TEXT NOT NULL,
  row_index       INTEGER NOT NULL,          -- preserves roster order
  name            TEXT,
  email           TEXT,
  vip             BOOLEAN NOT NULL DEFAULT false,
  state           TEXT NOT NULL,             -- the internal state machine
  plus_ones       INTEGER NOT NULL DEFAULT 0,
  dietary         JSONB NOT NULL DEFAULT '[]',
  replied_at      TIMESTAMPTZ,
  reminders_sent  INTEGER NOT NULL DEFAULT 0,
  clarify_sent    BOOLEAN NOT NULL DEFAULT false,
  last_outbound_at TIMESTAMPTZ,
  reply_token     TEXT UNIQUE,               -- routes inbound mail back to this row
  final_label     TEXT,                      -- ATTENDING|DECLINED|WAITLISTED|NO_REPLY
  PRIMARY KEY (run_id, guest_id)
);

CREATE TABLE IF NOT EXISTS emails (
  id              BIGSERIAL PRIMARY KEY,
  run_id          TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  guest_id        TEXT,
  direction       TEXT NOT NULL,             -- 'out' | 'in'
  kind            TEXT NOT NULL,             -- invite|reminder|clarify|confirm|waitlist|final|escalation|reject
  to_addr         TEXT,
  from_addr       TEXT,
  subject         TEXT,
  body            TEXT,
  provider_msg_id TEXT UNIQUE,               -- dedupe guard
  classification  JSONB,                     -- inbound: what the LLM/fallback decided
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS run_log (
  id          BIGSERIAL PRIMARY KEY,
  run_id      TEXT REFERENCES runs(id) ON DELETE CASCADE,
  level       TEXT NOT NULL,                 -- info | warn | error
  message     TEXT NOT NULL,
  meta        JSONB,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
```

`provider_msg_id UNIQUE` is the idempotency guard — the same inbound message can never be
processed twice. Run `schema.sql` with `CREATE TABLE IF NOT EXISTS` on first DB touch.

---

## 9. API surface

### `POST /api/run` — the main entry point

Also mount the identical handler at `/api/upload`, `/api/process`, `/api/submit`, and
`POST /`. We know the file format in advance but not the transport the grading script uses;
aliases are cheap insurance.

**Accept the file four ways:** *(NON-NEGOTIABLE)*
1. `multipart/form-data` — take the **first file part regardless of field name**
2. Raw binary body (`application/octet-stream`, or an xlsx mime type)
3. JSON with base64 under any of `file`, `data`, `content`, `xlsx`, `base64`
4. JSON or query param `url` pointing at a downloadable file

**Modes:**
- `mode=live` (**default**) — real emails go out, the window runs for real. Returns 200
  immediately with the run id, dashboard URL, and a **complete, correctly-formatted report
  reflecting current state** (at t=0 that is every guest `NO_REPLY`, total 0).
- `mode=direct` — no emails sent; replies supplied inline; the full lifecycle resolves
  in-request and the response carries the final report.

**Auto-detect `direct`:** if the uploaded workbook contains a third sheet named `Replies`
(columns `guest_id`, `reply_text`, optional `delay_minutes`), switch to direct mode
automatically and feed those replies through the engine in order. This lets a test file drive
a full scenario end to end with no email at all. Also accept a `replies` array in the JSON body.

**Response shape — return everything, in every form:** *(NON-NEGOTIABLE)*

```jsonc
{
  "ok": true,
  "status": "OPEN",                  // INVALID | OPEN | CLOSED
  "run_id": "V1StGXR8",
  "dashboard_url": "https://.../run/V1StGXR8",
  "event_id": "EV-01",
  "event_name": "Annual Client Dinner",
  "venue_capacity": 60,
  "closes_at": "2026-11-30T12:45:00.000Z",

  "guests": [
    { "guest_id": "G001", "name": "Neha Joshi", "vip": true,
      "status": "ATTENDING", "plus_ones": 1, "total_seats": 2,
      "dietary": ["VEGETARIAN"] }
  ],
  "lines": ["G001 | ATTENDING | 1", "G002 | DECLINED | 0"],
  "total_headcount": 12,
  "dietary": { "VEGETARIAN": 4, "VEGAN": 1 },

  "report": "G001 | ATTENDING | 1\nG002 | DECLINED | 0\n\nTOTAL HEADCOUNT: 12\n\nDIETARY REQUIREMENTS:\nVEGETARIAN: 4\nVEGAN: 1",

  "errors": [],
  "warnings": []
}
```

Whatever the script asserts on — a JSON field, the `lines` array, or the raw `report` string —
it is present. If the request carries `Accept: text/plain`, return the bare `report` block with
`Content-Type: text/plain` and nothing else.

On validation failure: `ok: false`, `status: "INVALID"`, populated `errors[]` each with `code`,
`message`, and where relevant `guest_id` / `sheet` / `column`. Return **HTTP 400** with a
`message` field holding a plain-English summary. Never a 500.

### Other endpoints

- `GET /api/run/:id` — current state, same response shape
- `GET /api/run/:id/report.txt` — bare text block, `text/plain`
- `GET|POST /api/tick` — the engine; idempotent; returns a summary of actions taken
- `POST /api/inbound` — Resend webhook; **verify the signature**; always return 200 or Resend
  retries forever
- `POST /api/simulate-reply` — test harness: `{ run_id, guest_id, reply_text }`, routes through
  the identical classification and state-transition path as a real email
- `POST /api/close/:id` — force window close (test harness)
- `GET /api/health` — always 200, reports DB and config reachability
- `GET /api/sample.xlsx` — download the template

### Error discipline *(NON-NEGOTIABLE)*

Wrap every handler in a global error boundary. Known validation problems → 400 with structured
errors. Unexpected exceptions → log to `run_log`, return a structured 500-shaped **body** but
prefer a 200/400 wherever the request was semantically understood. `/api/health` must survive
anything. One guest failing to send must never abort a tick — wrap each guest in its own
try/catch and record the failure.

---

## 10. Reply handling

### Routing an inbound email to a guest

Generate a unique `reply_token` per guest per run. Set the outbound header:

```
Reply-To: <token>@<your-id>.resend.app
```

Resolution chain, in order — stop at the first hit:
1. `reply_token` extracted from the `To` address
2. `In-Reply-To` / `References` matched against stored outbound Message-IDs
3. Sender address matched against guests in any OPEN run
4. `[EV-xx]` in the subject + sender address

If nothing matches, store the email with `guest_id = NULL`, log a warning, and surface it in
the dashboard as unmatched. Never silently drop it, never crash.

Remember: the Resend webhook delivers **metadata only**. Fetch the body with
`resend.emails.receiving.get()`. Strip quoted history and signature blocks before classifying —
a reply usually contains the entire original email underneath.

### Classification

Gemini Flash, `temperature: 0`, strict JSON out:

```jsonc
{
  "intent": "ATTENDING" | "DECLINED" | "UNCLEAR" | "OPT_OUT",
  "plus_ones": 0,
  "dietary": ["VEGETARIAN"],
  "confidence": 0.95
}
```

**A deterministic keyword classifier sits permanently behind it** *(NON-NEGOTIABLE)*, used
whenever Gemini errors, times out (cap at 8s), returns malformed JSON, or reports
`confidence < 0.6`. The system degrades; it never crashes, and it never blocks on an LLM.

Fallback rules — phrase-level with word boundaries, precedence OPT_OUT > DECLINED > ATTENDING
> UNCLEAR:

- **OPT_OUT**: `unsubscribe`, `stop emailing`, `leave me alone`, `remove me`, `don't contact`
- **DECLINED**: `can't make it`, `cannot attend`, `won't be able`, `not coming`, `have to decline`, `unable to`, `regret`
- **ATTENDING**: `count me in`, `i'll be there`, `yes`, `confirming`, `will attend`, `see you there`
- **UNCLEAR**: `maybe`, `let me check`, `not sure`, `possibly`, `tentative`, `will try`, `get back to you` — and anything matching nothing

Be careful with bare `no` — *"no nuts, but I'm coming"* must classify ATTENDING. Require phrase
patterns, not substring matches.

Plus-one extraction: digits and words near `plus`, `+1`, `bringing`, `with me`, `and my`;
`wife`/`husband`/`partner`/`spouse`/`guest`/`colleague` each count as 1. Clamp to 0–20.

Dietary normalisation to a canonical set: `VEGETARIAN`, `VEGAN`, `JAIN`, `GLUTEN_FREE`,
`NUT_ALLERGY`, `DAIRY_FREE`, `HALAL`, `KOSHER`, `OTHER`. Keep the raw text alongside the tag
for the dashboard.

### Transitions on reply

| Intent | From state | To state | Side effect |
|---|---|---|---|
| ATTENDING | PENDING, CLARIFY_SENT | CONFIRMED_YES | confirmation email; record `replied_at` |
| DECLINED | PENDING, CLARIFY_SENT | CONFIRMED_NO | no further email, ever |
| OPT_OUT | any | OPTED_OUT | no further email, ever |
| UNCLEAR | PENDING | CLARIFY_SENT | send clarification (once only) |
| UNCLEAR | CLARIFY_SENT | UNCLEAR_FINAL | nothing further |

A second reply from a CONFIRMED guest updates their plus-ones and dietary but does not reset
`replied_at` — reply order for seating is fixed by the **first** confirming reply.

---

## 11. The tick engine

`/api/tick` is idempotent and does three things, in order, for every OPEN run:

1. **Ingest** — process any unprocessed inbound emails: match → classify → transition → send
   confirmation or clarification.
2. **Chase** — for each guest where state is PENDING, `now >= last_outbound_at + reminder_gap`,
   `reminders_sent < 2`, and the window is still open: send a reminder, increment the counter.
3. **Close** — for each run where `now >= closes_at`:
   - Run seat allocation.
   - Send a waitlist email to every WAITLISTED guest.
   - Send one `ESCALATION [Gxxx]` email per unreplied VIP.
   - Send the `Final headcount` email to the host.
   - Store `final_report`, set status CLOSED, stamp `closed_at`.

Every step wrapped per-guest in try/catch, every action written to `run_log`. Take a per-event
advisory lock so concurrent ticks cannot double-send. Return a JSON summary of what happened —
useful for debugging and good material for the demo video.

---

## 12. Email templates

Plain text, warm, short, human. No marketing tone. Each one states the event name, date context,
and what we need back. The invite asks all three questions explicitly and tells the guest they
can just reply in their own words.

The waitlist email must be unambiguous and kind — the guest is **not** attending unless a seat
frees up. The brief specifically requires they be told clearly.

Include an unsubscribe line: *"Reply STOP and we won't email you again about this event."*

---

## 13. User interface

No authentication. No login wall. The link must open clean. *(NON-NEGOTIABLE)*

**`/` — upload page**
Drag-and-drop for the xlsx, a download link for the sample template, a short explanation of
what the system does, and a list of recent runs.

**`/run/[id]` — live dashboard**
- Event header: name, id, capacity, host, countdown to window close
- Seat meter: `seated / capacity`, with waitlist count
- Guest table: id, name, VIP badge, internal state, output label, plus-ones, dietary, reminders
  sent, last contacted
- Email timeline: every message in and out, with the classification decision shown for inbound
- **The final report rendered on-screen in a `<pre>` block, byte-identical to the email**
- Validation errors shown prominently in red when the run is INVALID
- Auto-refresh every 5s, which also pokes `/api/tick`

**Test harness panel** — visually distinct, clearly labelled "Test harness — not part of the
production flow": simulate a reply for any guest, force a tick, force window close. Label it
honestly; it is a legitimate testing tool and should look like one.

---

## 14. Testing — build a real suite

The assessment grades against standard automated-testing practice. Use Vitest.

**Unit tests** (`tests/engine/`) — the engine is pure, so test it hard:
- Allocator: exact capacity fit; party straddling the boundary; VIP priority over earlier
  non-VIP replies; first-fit skipping; capacity of 1; all-VIP overflow; zero confirmations
- Classifier fallback: ~25 real-world replies including *"maybe, let me check"*,
  *"sure, +1, both veg"*, *"no nuts but count me in"*, *"please stop emailing me"*, an empty
  body, a reply that is only a quoted signature, Hinglish (*"haan aa raha hoon"*)
- Validator: one test per error code
- Report renderer: both `HEADCOUNT_FIELD_MODE` values; empty dietary; roster ordering preserved

**Integration tests** (`tests/api/`) — POST each fixture file to the route and assert the
response shape, status codes, and report text.

**Fixtures** — `scripts/generate-fixtures.ts` writes ~12 xlsx files to `tests/fixtures/`:
`valid-basic`, `valid-with-replies`, `valid-over-capacity`, `valid-all-vip`,
`missing-guests-sheet`, `missing-event-sheet`, `empty-guest-list`, `guest-no-email`,
`no-host-email`, `bad-capacity`, `duplicate-ids`, `weird-headers` (different casing and
spacing, to prove tolerant parsing), `extra-sheets`.

**Smoke test** — `scripts/smoke.ts` runs against the live Vercel URL: health check, upload a
valid fixture, upload an invalid one, assert both. Run it after every deploy.

Add `npm test`, `npm run test:smoke`, `npm run fixtures` to package.json.

---

## 15. Repository and deliverables

The Vercel deployment must run **exactly** the code in the public GitHub repo — graded
explicitly. Deploy from the repo's main branch, never `vercel --prod` from local.

**README.md** must contain:
- What it does, in three sentences
- The architecture diagram from section 6
- Setup: env vars, Neon, Gmail app password, Resend inbound, the cron-job.org pinger
- How to run the tests
- **A "Design decisions" section** covering, honestly: the `| 2` ambiguity and why the default
  is plus-ones; OPTED_OUT and UNCLEAR_FINAL both mapping to DECLINED; atomic parties and
  first-fit allocation; why the caterer is never emailed despite the case study; why the engine
  is pure and email is an adapter
- Known limits: Gmail ~500 sends/day; Resend inbound counts against 100/day on free

**`.env.example`** with every variable, no real values. Never commit secrets.

---

## 16. Build order — 2 days

**Day 1 morning — Phase 0, the spike. Do this before anything else.**
Deploy a throwaway Vercel route that (a) sends one email via Gmail SMTP on port 465 and
(b) receives one via the Resend webhook. Confirm both work from a real Vercel deployment, not
localhost. If either fails, we need to know now. *Fallback if the Resend webhook disappoints:
Gmail IMAP on port 993 behind the same `MailProvider` interface.*

**Day 1 midday — engine.** Types, tolerant parser, validator, classifier fallback, allocator,
report renderer. Fixtures and unit tests alongside. This is the highest-value block of the two
days; do not rush it.

**Day 1 afternoon — persistence and API.** Neon schema, queries, `/api/run` with all four input
transports and both modes, `/api/health`. Integration tests green.

**Day 1 evening — email adapter.** Templates, Gmail send, Resend inbound webhook, reply routing,
the tick engine.

**Day 2 morning — Gemini layer and the UI.** LLM classification with the fallback wired in.
Upload page, dashboard, test harness panel.

**Day 2 afternoon — harden.** Full test suite green, deploy, cron-job.org pinger configured,
smoke test against the live URL, README written.

**Day 2 evening — dry run and video.** Run a real 45-minute event with 4–5 of your own email
addresses, start to finish. Then record the demo: the problem, the architecture, a live upload,
real emails arriving and being replied to, the capacity and VIP logic firing, an invalid file
being rejected cleanly, and the final headcount email landing. Use the test harness to show the
full lifecycle quickly, then show the real email run as proof it works for real.

---

## 17. Non-negotiables — the checklist

1. The engine is pure and deterministic. Same input, byte-identical output.
2. Email is an adapter, not the architecture.
3. The system never emails the caterer.
4. An INVALID run cannot send a single guest email — enforced structurally.
5. Every subject line starts with `[<event_id>] `.
6. The report format is exact: ` | ` separators, roster order, four labels only.
7. `HEADCOUNT_FIELD_MODE` flips the third field between plus-ones and total seats.
8. Max two reminders, ever. Clarification is separate and happens once.
9. Declined and opted-out guests are never emailed again.
10. VIPs seated first, then reply order. Parties are atomic. Capacity is never exceeded.
11. An unreplied VIP triggers an immediate separate escalation email and is not counted.
12. Gemini always has a deterministic fallback behind it.
13. No 500s. No crashes. `/api/health` always answers.
14. No login wall. The link just opens.
15. Vercel runs exactly what is in the public repo.

---

## 18. Start here

Begin with Phase 0 — the email spike. Tell me the result before moving on. Then scaffold the
repo and build the engine with its tests.

Ask me whenever something here is ambiguous rather than guessing. Where you must make a
judgement call, make it, and add it to the "Design decisions" section of the README.
