# Narration — long cut (superseded)

> The submitted video is the 2:30 AI-voiced cut, `video/out/basil-brass-2min-voiced.mp4`; its
> lines and timestamps are in `docs/NARRATION-2MIN.md`. This file is the earlier script for the
> 5:55 silent master. The master has since gained a total-seats real run (EV-TOP, `tw5bna484j`)
> after the dry run, so the timestamps below from 5:05 onwards are about 30 s early.

## Read over `video/out/basil-brass-demo.mp4`

The video is silent, 1280x720, and 5:55 long (recorded 1 Dec 2026 against the live site at
commit `2849f21`). Read each block while its footage plays. Timestamps are `m:ss` from the
start; the times inside a block show roughly when the cursor lands on the thing you are
talking about. About 2.3 words a second fits — if you run long, drop the sentences in
*italics*.

Record your audio in one take while watching (or block by block and join them), then:
`cd video && node assemble.mjs --inbox <your-inbox-clip> --audio <your-voice-file>`.
The inbox clip replaces the 30-second slate at 5:06; nothing after it moves.

---

### 0:00 – 0:04 · Title

> The first time I evaluated my classifier, it passed — and one reply in four had quietly
> skipped the AI. This is the Basil and Brass RSVP agent.

### 0:04 – 0:43 · Tests, then the eval

**0:04 — `npm test` scrolls**
> Two hundred and thirty tests pass. That tells me my code does what I wrote.
> It doesn't tell me whether what I wrote is right.

**0:12 — `npm run eval` scrolls**
> So I built an eval. Sixty-two real replies, each with a human label, run through Gemini
> and through a keyword classifier, side by side.

**0:20 — cursor on Intent accuracy**
> Gemini gets the intent right ninety-six point eight percent of the time. Keywords alone,
> eighty-eight point seven.

**0:26 — cursor on "Fell back to keywords"**
> This is the line I mean. The eval passed its gate, but a quarter of replies had fallen
> back to keywords. Gemini was too slow with a strict JSON schema, so it kept timing out.
> I dropped the schema. Now it's four in sixty-two: one empty reply, three timeouts the
> fallback caught.

**0:36 — cursor on "What the LLM buys"**
> And this is what the model actually buys: six answers the keywords get wrong.
> *A test suite would never have shown me that.*

### 0:43 – 2:12 · Upload and a live run

**0:43 — upload page**
> The host uploads one spreadsheet. Guests on one sheet, the event on the other.

**0:50 — the file is dragged in**
> I drop it in. It's validated, and a live run starts straight away.

**0:58 — the dashboard**
> Headcount. Seats against capacity. A countdown to the window closing.
> *These guests are on example dot com, so their emails are recorded as simulated —
> a reserved test domain is never really emailed.*

**1:12 — test harness, replies typed**
> This panel injects replies through exactly the same path as real email.
> Arjun: "count me in, two of us, both veg." Rohan, a VIP, in Hinglish: "haan, aa raha hoon,
> plus one." Kabir: "coming with my wife."

**1:55 — scroll back up**
> Every reply is read by Gemini, with the keyword classifier behind it.
> Capacity is five. Rohan's two seats go first because he's a VIP, then Arjun's two — so
> Kabir's party of two doesn't fit. He's waitlisted. Parties are never split.

**2:06 — email activity**
> Every email in and out, with what the classifier decided.

### 2:12 – 3:03 · Kill switch

**2:12 — Pause all**
> If anything goes wrong, one switch stops all outbound email.

**2:19 — paused state**
> Anything queued stays queued. Nothing is lost.

**2:25 — a reply while paused**
> But it stops sending, not thinking. A reply still lands and is still read —
> Meera's "maybe" is classified while we're paused.

**2:47 — the health endpoint**
> The health endpoint says it plainly: paused by the kill switch.

**2:57 — Resume**
> Resume, and the queue drains on the next tick.

### 3:03 – 3:42 · An invalid file never reaches a guest

**3:03 — a broken workbook is dropped**
> Now a broken file. A guest with no email, a duplicate ID, no host email, a negative capacity.

**3:12 — the error list**
> Every problem is reported at once, in plain English. Nothing goes to any guest.

**3:27 — the rejected run**
> That's enforced twice. The compiler: only the validator can build the type the email code
> needs. And the database: a trigger refuses to queue a guest email for an invalid run.
> Either one alone would stop it.

### 3:42 – 4:21 · The safety net, firing on real mail

**3:42 — a real run's dashboard**
> This run used my real college inbox.

**3:49 — Mona's decision trail**
> Every guest has a decision trail. Mona replied "maybe".

**3:56 — "gemini timeout: timed out after 8000ms"**
> And here's the safety net firing for real. Gemini timed out after eight seconds, so the
> keyword classifier decided instead — and got the same answer. The trail records exactly
> why.

**4:08 — outcome, then the report**
> She got one clarification, never answered, and ends as no reply. Neel stayed unsure after
> his clarification, so he's counted as declined. Neither is in the headcount.

### 4:21 – 5:06 · Real mail, outside domains

**4:21 — the dry run's report**
> This run went to Gmail and Outlook addresses, and people replied in their own words.
> The receipt is byte-identical to the email the host received.
> *It ran before I switched the third field to total seats, so this one shows plus-ones —
> the label in the corner says so.*

**4:33 — G005's trail**
> This guest replied to the From address instead of the reply-to. The webhook never sees
> that, so the app also reads the Gmail inbox. A reply on both channels counts once.

**4:46 — G007's trail**
> Jaya is a VIP. She replied last — and was seated first.

**4:56 — G003's trail**
> Olivia replied early, but her party of two didn't fit the last seat. Waitlisted, with a
> clear email saying so.

### 5:06 – 5:36 · Your inbox (your 30-second clip)

> Here's my real inbox. The invitation. My reply, in my own words. The clarification it sent
> back. And the final headcount, landing with the host — one exact list, and nothing ever
> sent to the caterer.

### 5:36 – 5:51 · Health

> Every part of the system reports its own health: the database, Gemini, Gmail, the inbound
> webhook, the inbox poll, the kill switch, the send budget, and the cron that drives it.
> Nothing degrades silently.

### 5:51 – 5:55 · Close

> It's live, the code is public, and Vercel deploys it straight from the repo.
> The design decisions are in the README. Thank you.

---

**Numbers used above** (so you can check them on screen): 230 tests passed; eval of 62
replies, Gemini 96.8% vs keywords 88.7%, 4 of 62 fell back (1 empty reply, 3 timeouts), "fixes
6, breaks 1"; first eval before the fix: 14 of 59 fell back (about 1 in 4). Live demo run
`m8hwz82rtf`: capacity 5, headcount 4, Kabir waitlisted. Real runs: clarification
`9ka72jq66n`, dry run `kbvpp7p6wd`.
