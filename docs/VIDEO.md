# Demo video — shot list

Target length: 6–8 minutes. One take per beat is fine; cut between them.
Live app: **https://basil-brass-rsvp-five.vercel.app** (abbreviated `$APP` below).

**Before recording**

1. Run `npm run cleanup -- --yes` (removes the `example.com` test runs; runs that emailed real
   people — the dry run `kbvpp7p6wd` and top-up `tw5bna484j` — are kept).
2. Open `$APP/api/health` once so every subsystem has a fresh reading (all `ok`).
3. Have these tabs ready: `$APP`, `$APP/api/health`, the dry-run dashboard
   `$APP/run/kbvpp7p6wd`, the top-up dashboard `$APP/run/tw5bna484j`, your Gmail
   (vbhs2706) and college inboxes, and a terminal in the repo.
4. Close anything personal in the browser; zoom the browser to ~110% for legibility.

---

## 1. The problem (30 s)

- **Say:** one wrong headcount in three; caterer over-orders; ₹40–60k each time. The host
  uploads one sheet and gets back a reliable headcount and dietary summary. Nobody chases
  anyone, and the caterer is never emailed — the brief's constraints overrule the case study.
- **Show:** `$APP` (the upload page), then `$APP/api/sample.xlsx` opened in Excel.

## 2. What the LLM actually buys — and the bug the eval caught (75 s)

Lead with this: it is the most honest story in the build.

- **Say:** a test suite tells you the code does what you wrote; an eval tells you whether what
  you wrote is right. The first real eval passed its gate at 94.9% — and hid a problem: **1 in
  4 replies was silently falling back to keywords**, because schema-constrained decoding made
  Gemini calls take 3–7 s with spikes past 17 s, against an 8 s budget. Dropping the schema
  (our parser already validates every field) took latency to ~3 s and fallbacks to 1 in 59.
- **Run:**
  ```powershell
  npm run eval
  ```
- **Point at:** `Intent accuracy 96.8% vs 88.7%`, `Fell back to keywords 4/62`, the confusion
  matrices, and the line *"What the LLM buys: fixes 6 intents the keywords get wrong; breaks
  1."* (current `evals/results.json`, 62 cases, 1 Dec 11:49 UTC; the 98.3% vs 88.1% figure was
  an earlier 59-case run.) A fresh `npm run eval` calls Gemini live, so it can differ by a
  case or two between runs. Mention the misses list names each case.
- **Then show** the status strip on any dashboard: `CLASSIFIER gemini N · fallback M` — the
  fallback can never again be silent.

## 3. Architecture in one picture (40 s)

- **Show:** README → *Architecture* diagram (GitHub:
  https://github.com/varunagarwal-hub/basil-brass-rsvp).
- **Say:** the engine is pure — no I/O, no clock — and the email system is an adapter around
  it. A direct-mode adapter runs the same engine on a virtual clock, which is how a grading
  script that can't reply to email can still exercise the whole lifecycle.

## 4. An invalid file can never reach a guest — two independent guarantees (60 s)

- **Run** (shows every error at once, HTTP 400, nothing sent):
  ```powershell
  curl.exe -s -H "content-type: application/octet-stream" --data-binary "@tests/fixtures/multi-error.xlsx" "https://basil-brass-rsvp-five.vercel.app/api/run?format=text"
  ```
- **Show:** the same file dropped on `$APP` — the red error table; then the rejected run's
  dashboard (link under the errors).
- **Say:** layer one is the compiler: only `validate()` can construct a `ValidInput`, and every
  path to a guest email needs one. Layer two is the database: a trigger on the outbox refuses
  guest email for an `INVALID` run and lets it queue only one thing, a rejection to its own
  host. Show `src/db/schema.ts` → `outbox_guard` for 5 seconds.

## 5. Real mail, real replies, from outside domains (90 s)

- **Show:** dry-run dashboard `$APP/run/kbvpp7p6wd`.
- **Walk the email log:** invites to gmail.com and outlook.com addresses; free-text replies
  ("coming with my wife and son… all non vegetarian", "both are jain", "I am vegetarian and
  she is non veg") and what Gemini made of each.
- **Click G005** → decision trail: *matched by in_reply_to* via **Gmail IMAP** — that guest
  replied to the From address, not the Reply-To; the second inbound channel caught it.
- **Click G007 (VIP)** → allocator: replied *last*, seated first. Then G003 → *Waitlisted: …
  party of 2 needed 2 seats but only 1 of 6 were left. Parties are never split.*
- **Show the receipt** (the report block) and the actual *Final headcount* email in the
  college inbox, side by side: byte-identical.

## 6. The escalation and clarification paths (45 s)

- **Show:** top-up dashboard `$APP/run/tw5bna484j`.
- **Point at:** G001 (VIP, never replied) → two reminders, then `ESCALATION [G001]`; open that
  email in the college inbox. G002 → "maybe, let me check" → one clarification, no reminders,
  final label `NO_REPLY`.

## 7. Kill switch (40 s)

- **On any dashboard rail:** *Outbound email · all runs* → **Pause all** → confirm. The control
  turns terracotta: *Kill switch on … emails queue but nothing is sent; ticks keep running.*
- **Show:** `$APP/api/health` → `sending: degraded — PAUSED by kill switch`.
- **Say:** we stop sending, not thinking — replies are still read and windows still close.
  Then **Resume**. Mention the per-run *Stop guest email for this run…* control.

## 8. Host override closes the loop (40 s)

- **Set up (needs an open live run):** upload `tests/fixtures/valid-basic.xlsx` on `$APP`
  (its guests are `example.com`, so nothing is really emailed), then in the dashboard's test
  harness simulate `maybe, let me check` for G002, and open G002's decision trail.
- **Override** to ATTENDING +1 with a note → *Override saved and stored as an eval
  correction. No email was sent.*
- **Run** `npm run eval -- --fallback-only` → header shows `1 host corrections`.
- **Say:** production disagreement becomes eval data.

## 9. Robustness for the grader (30 s)

- **Run:**
  ```powershell
  npm run test:smoke
  ```
  → `27 passed, 0 failed` against the live URL.
- **Show:** `$APP/api/health` — database, Gemini, Gmail, Resend, IMAP, kill switch, send
  budget, cron heartbeat (*last full tick Ns ago*).
- **Mention:** four input transports, reserved test domains simulated (never emailed),
  sending throttled but uploads never refused, no 500s.

## 10. Close (20 s)

- **Say:** deployed from the public repo's `main` by Vercel (show the commit on `/api/health`
  matches GitHub). Design decisions are in the README, including the two we changed our minds
  on: the headcount field (now seats per guest) and opt-out semantics (never email; still count
  if they write back).

---

### Things to avoid on camera

- Don't run `npm run test:db` live (it needs `.env.test.local` and takes ~2 minutes).
- Don't force-close a run that real people are still replying to.
- If a beat shows real inboxes, keep personal mail out of frame.
