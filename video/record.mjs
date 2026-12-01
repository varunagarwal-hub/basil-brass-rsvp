// Records the silent demo footage against the LIVE site, one 1280x720 clip per segment.
//   cd video && npm run record          (all segments)
//   node record.mjs 05-killswitch       (just one, by id prefix)
// Output: out/segments/<id>.webm + out/manifest.json (trim offsets). Then: npm run assemble.
import { chromium } from "playwright";
import { mkdirSync, readFileSync, renameSync, writeFileSync, existsSync } from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { APP, CURSOR_SCRIPT, ROOT, ansiToHtml, cardHtml, makeMotion, terminalHtml } from "./lib.mjs";

const require = createRequire(import.meta.url);
const XLSX = require(path.join(ROOT, "node_modules", "xlsx"));

const OUT = path.join(ROOT, "video", "out");
const SEG = path.join(OUT, "segments");
mkdirSync(SEG, { recursive: true });

const W = 1280;
const H = 720;

// Real runs shown in the footage (from the live dry runs).
const DRY_RUN = "kbvpp7p6wd"; // outside domains, IMAP reply, VIP priority, waitlist
const CLARIFY_RUN = "9ka72jq66n"; // Gemini timeout -> keyword fallback on real mail
const TOP_RUN = "tw5bna484j"; // real mail, closed in total-seats mode: two reminders, VIP escalation

// ---------------------------------------------------------------------------
// Inputs

function demoWorkbook() {
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(
    wb,
    XLSX.utils.aoa_to_sheet([
      ["guest_id", "name", "email", "vip"],
      ["G001", "Neha Joshi", "neha.joshi@example.com", "Yes"],
      ["G002", "Arjun Mehta", "arjun.mehta@example.com", "No"],
      ["G003", "Priya Nair", "priya.nair@example.com", "No"],
      ["G004", "Rohan Kapoor", "rohan.kapoor@example.com", "Yes"],
      ["G005", "Meera Iyer", "meera.iyer@example.com", "No"],
      ["G006", "Kabir Shah", "kabir.shah@example.com", "No"],
    ]),
    "Guests",
  );
  XLSX.utils.book_append_sheet(
    wb,
    XLSX.utils.aoa_to_sheet([
      ["event_id", "event_name", "venue_capacity", "host_email", "reminder_gap_minutes", "rsvp_window_minutes"],
      ["EV-DEMO", "Founders' Evening", 5, "host@example.com", 15, 45],
    ]),
    "Event",
  );
  return XLSX.write(wb, { type: "buffer", bookType: "xlsx" }).toString("base64");
}
const INVALID_B64 = readFileSync(path.join(ROOT, "tests", "fixtures", "multi-error.xlsx")).toString("base64");

function ansiLines(file, { from, to } = {}) {
  let text = readFileSync(path.join(ROOT, "video", "captures", file), "utf8");
  const plain = text.replace(/\x1b\[[0-9;]*m/g, "");
  if (from) {
    const i = plain.indexOf(from);
    if (i > 0) text = text.slice(mapIndex(text, i));
  }
  let lines = ansiToHtml(text);
  if (to) {
    const k = lines.findIndex((l) => l.replace(/<[^>]+>/g, "").includes(to));
    if (k >= 0) lines = lines.slice(0, k + 1);
  }
  return lines.filter((l, i, a) => !(l.replace(/<[^>]+>/g, "").trim() === "" && (a[i - 1] ?? "").replace(/<[^>]+>/g, "").trim() === ""));
}
// map an index in the ANSI-stripped text back to the raw text
function mapIndex(raw, plainIdx) {
  let p = 0;
  for (let r = 0; r < raw.length; r++) {
    if (raw[r] === "\x1b") {
      const m = raw.slice(r).match(/^\x1b\[[0-9;]*m/);
      if (m) {
        r += m[0].length - 1;
        continue;
      }
    }
    if (p === plainIdx) return r;
    p++;
  }
  return 0;
}

// ---------------------------------------------------------------------------
// Drag a real file onto the drop zone (real dragover/drop events, real upload)

async function dragFileOnto(page, m, zone, { name, b64 }) {
  await page.evaluate((n) => {
    const chip = document.createElement("div");
    chip.id = "__chip";
    chip.innerHTML = `<svg width="18" height="22" viewBox="0 0 18 22"><path d="M2 1h9l5 5v15H2z" fill="#fff" stroke="#2F5D3A" stroke-width="1.4"/><path d="M11 1v5h5" fill="none" stroke="#2F5D3A" stroke-width="1.4"/><rect x="4.5" y="11" width="9" height="1.5" fill="#2F5D3A"/><rect x="4.5" y="14.5" width="9" height="1.5" fill="#2F5D3A"/></svg><span>${n}</span>`;
    Object.assign(chip.style, {
      position: "fixed", left: "0", top: "0", zIndex: 2147483645, pointerEvents: "none", display: "flex", gap: "8px", alignItems: "center",
      background: "#fff", border: "1px solid #D9D2C5", borderRadius: "5px", padding: "7px 11px", font: "500 13px system-ui, sans-serif", color: "#1A1D1A",
      boxShadow: "0 6px 18px rgba(26,29,26,.14)", transform: "translate(-400px,-400px)",
    });
    document.body.appendChild(chip);
    addEventListener("mousemove", (e) => { chip.style.transform = `translate(${e.clientX + 14}px, ${e.clientY + 10}px)`; }, true);
  }, name);
  // Pick the file up from the bottom-left corner, as if from a desktop window.
  await m.move(140, 640, 400);
  await m.hold(500);
  const box = await zone.boundingBox();
  const tx = box.x + box.width / 2;
  const ty = box.y + box.height / 2;
  await m.move(tx - 120, ty + 40, 900);
  await zone.evaluate((el) => {
    const dt = new DataTransfer();
    el.dispatchEvent(new DragEvent("dragover", { dataTransfer: dt, bubbles: true, cancelable: true }));
  });
  await m.move(tx, ty, 500);
  await m.hold(600);
  await zone.evaluate(
    (el, [b64, n]) => {
      const bin = atob(b64);
      const bytes = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
      const file = new File([bytes], n, { type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" });
      const dt = new DataTransfer();
      dt.items.add(file);
      document.getElementById("__chip")?.remove();
      el.dispatchEvent(new DragEvent("drop", { dataTransfer: dt, bubbles: true, cancelable: true }));
    },
    [b64, name],
  );
}

async function simulateReply(page, m, guestLabel, text) {
  const select = page.getByRole("combobox");
  await m.moveTo(select);
  await select.selectOption({ label: guestLabel });
  await m.hold(300);
  const input = page.getByPlaceholder("Reply text, in the guest's words");
  await m.type(input, text, 22);
  await m.hold(250);
  const btn = page.getByRole("button", { name: "Simulate reply" });
  await m.click(btn);
  await page.getByText(/Reply (matched via|stored)/).waitFor({ timeout: 30_000 }).catch(() => {});
}

// ---------------------------------------------------------------------------
// Segments

const segments = [
  {
    id: "01-title",
    run: async (page, m) => {
      await page.setContent(
        cardHtml({
          kicker: "Mesa School of Business · Term 2 build",
          title: "Basil <i>&amp;</i> Brass — RSVP agent",
          sub: "One guest list in. A reliable headcount and dietary summary out. Nobody chases a single guest.",
          foot: "basil-brass-rsvp-five.vercel.app · github.com/varunagarwal-hub/basil-brass-rsvp",
        }),
      );
      return async () => m.hold(5000);
    },
  },
  {
    id: "02-tests-and-eval",
    run: async (page, m) => {
      await page.setContent(terminalHtml({ title: "Tests check the code. <i>Evals check the judgement.</i>", command: "npm test", lines: ansiLines("npm-test.ansi", { from: "RUN" }), highlight: ["Tests  230 passed"] }));
      return async () => {
        await m.move(980, 600, 10);
        await page.evaluate(() => window.__typeCommand(window.__cmdText, 60));
        await m.hold(300);
        await page.evaluate(() => window.__reveal(28));
        await m.hold(4500);
        // Same terminal, next command: the eval.
        const evalLines = ansiLines("npm-eval.ansi", { from: "Classifier eval", to: "PASS" });
        await page.setContent(terminalHtml({ title: "Tests check the code. <i>Evals check the judgement.</i>", command: "npm run eval", lines: evalLines, highlight: ["Intent accuracy", "Fell back to keywords", "What the LLM buys", "PASS:"] }));
        await page.evaluate(() => window.__typeCommand(window.__cmdText, 60));
        await m.hold(300);
        await page.evaluate(() => window.__reveal(55));
        await page.evaluate(() => window.__scrollToText("Classifier eval"));
        await m.hold(1500);
        const acc = page.locator(".ln.hl", { hasText: "Intent accuracy" });
        await m.moveTo(acc, { dx: 300 });
        await m.hold(5500);
        const fb = page.locator(".ln.hl", { hasText: "Fell back to keywords" });
        await m.moveTo(fb, { dx: 300 });
        await m.hold(9000);
        await page.evaluate(() => window.__scrollToText("Production misses"));
        await m.hold(1200);
        const buys = page.locator(".ln.hl", { hasText: "What the LLM buys" });
        await m.moveTo(buys, { dx: 420 });
        await m.hold(7000);
      };
    },
  },
  {
    id: "03-upload-and-live",
    run: async (page, m, ctx) => {
      await page.goto(APP, { waitUntil: "networkidle" });
      return async () => {
        await m.hold(1800);
        await m.moveTo(page.locator("h1"), { dx: 120 });
        await m.hold(1800);
        const zone = page.locator('[role="button"]', { hasText: "Drop the guest list here" });
        await dragFileOnto(page, m, zone, { name: "Founders Evening.xlsx", b64: demoWorkbook() });
        await page.waitForURL(/\/run\//, { timeout: 30_000 });
        ctx.liveRunUrl = page.url();
        await page.waitForLoadState("networkidle");
        await m.hold(2500);
        // The rail: headcount, seat meter, countdown.
        await m.moveTo(page.getByText("Headcount", { exact: true }), { dx: 40 });
        await m.hold(1800);
        await m.moveTo(page.getByText("Seats", { exact: true }), { dx: 160 });
        await m.hold(1500);
        await m.moveTo(page.getByText(/closes in/i), { dx: 60 });
        await m.hold(1800);
        // Status strip and the guest table.
        await m.moveTo(page.getByText("simulated", { exact: false }).first(), { dx: 20 });
        await m.hold(2800);
        await m.moveTo(page.getByRole("heading", { name: "Guests" }), { dx: 80 });
        await m.hold(1500);
        // Replies through the real pipeline (test harness): watch statuses change.
        await m.scrollTo(page.getByText("Test harness", { exact: true }), 380);
        await m.hold(1200);
        await simulateReply(page, m, "G002 · Arjun", "Count me in — 2 of us, both veg");
        await m.hold(1500);
        await simulateReply(page, m, "G004 · Rohan", "haan aa raha hoon, +1");
        await m.hold(1500);
        await simulateReply(page, m, "G006 · Kabir", "Yes! Coming with my wife.");
        await m.hold(1200);
        await m.scroll(-4000, 1300);
        await m.hold(1500);
        await m.moveTo(page.getByText("Headcount", { exact: true }), { dx: 40 });
        await m.hold(3000);
        await m.moveTo(page.locator('tr[data-id="G006"]'), { dx: 300 });
        await m.hold(3500);
        await m.scrollTo(page.getByRole("heading", { name: "Email activity" }), 90, 900);
        await m.moveTo(page.getByRole("heading", { name: "Email activity" }), { dx: 100 });
        await m.hold(4000);
      };
    },
  },
  {
    id: "04-killswitch",
    run: async (page, m, ctx) => {
      await page.goto(ctx.liveRunUrl ?? `${APP}/run/${DRY_RUN}`, { waitUntil: "networkidle" });
      return async () => {
        await m.hold(1800);
        const healthNow = async () => (await (await fetch(`${APP}/api/health`)).json().catch(() => ({})));
        const pause = page.getByRole("button", { name: "Pause all" });
        await m.click(pause);
        await page.getByText(/Kill switch on/).waitFor({ timeout: 20_000 });
        await m.hold(1500);
        await m.moveTo(page.getByText(/Kill switch on/), { dx: 60 });
        await m.hold(4500);
        await m.moveTo(page.getByText("PAUSED").first(), { dx: 20 });
        await m.hold(3500);
        // While paused, a reply still lands and is still read: thinking continues.
        await m.scrollTo(page.getByText("Test harness", { exact: true }), 380);
        const healthP = healthNow(); // fetched while the reply is being typed: no dead air
        await simulateReply(page, m, "G005 · Meera", "maybe, let me check");
        await m.hold(1200);
        await m.scroll(-4000, 1200);
        await m.moveTo(page.locator('tr[data-id="G005"]'), { dx: 300 });
        await m.hold(3000);
        // The health endpoint says so too.
        const health = await healthP;
        const lines = ansiToHtml(JSON.stringify({ status: health.status, sending: health.subsystems?.sending, send_budget: health.subsystems?.send_budget?.detail, cron: health.subsystems?.cron?.detail }, null, 2));
        await page.setContent(terminalHtml({ title: "Kill switch: <i>stop sending, not thinking</i>", command: `curl -s ${APP}/api/health`, lines, highlight: ["PAUSED"] }));
        await page.evaluate(() => window.__typeCommand(window.__cmdText, 22));
        await page.evaluate(() => window.__reveal(40));
        await m.moveTo(page.locator(".ln.hl").first(), { dx: 520 });
        await m.hold(5000);
        await page.goto(ctx.liveRunUrl ?? `${APP}/run/${DRY_RUN}`, { waitUntil: "networkidle" });
        await m.hold(800);
        await m.click(page.getByRole("button", { name: "Resume" }));
        await page.getByRole("button", { name: "Pause all" }).waitFor({ timeout: 20_000 });
        await m.moveTo(page.getByRole("button", { name: "Pause all" }), { dx: -80 });
        await m.hold(3000);
      };
    },
    finally: async () => {
      // Never leave production paused, whatever happened above.
      await fetch(`${APP}/api/admin/resume`, { method: "POST" }).catch(() => {});
    },
  },
  {
    id: "05-invalid",
    run: async (page, m) => {
      await page.goto(APP, { waitUntil: "networkidle" });
      return async () => {
        await m.hold(1200);
        const zone = page.locator('[role="button"]', { hasText: "Drop the guest list here" });
        await dragFileOnto(page, m, zone, { name: "guest-list-broken.xlsx", b64: INVALID_B64 });
        await page.getByRole("alert").waitFor({ timeout: 30_000 });
        await m.hold(1000);
        await m.moveTo(page.getByRole("alert"), { dy: 20 });
        await m.hold(6000);
        const rows = page.getByRole("alert").locator("li");
        for (let i = 0; i < Math.min(6, await rows.count()); i++) {
          await m.moveTo(rows.nth(i), { dx: 90, ms: 380 });
          await m.hold(900);
        }
        await m.hold(2500);
        const link = page.getByText("View this rejected upload");
        if (await link.count()) {
          await m.click(link);
          await page.waitForURL(/\/run\//, { timeout: 20_000 });
          await page.waitForLoadState("networkidle");
          await m.hold(1500);
          await m.moveTo(page.getByText("Upload rejected"), { dx: 60 });
          await m.hold(6000);
        }
      };
    },
  },
  {
    id: "06-fallback-trail",
    run: async (page, m) => {
      await page.goto(`${APP}/run/${CLARIFY_RUN}`, { waitUntil: "networkidle" });
      return async () => {
        await m.hold(2500);
        await m.moveTo(page.getByText("CLASSIFIER", { exact: false }).first(), { dx: 60 });
        await m.hold(3500);
        await m.click(page.locator('tr[data-id="G001"]'), { dx: 200 });
        await page.getByText("Decision trail", { exact: true }).waitFor();
        await m.hold(2000);
        const why = page.getByText(/gemini timeout/i).first();
        await m.scrollTo(why, 260, 900).catch(() => {});
        await why.evaluate((el) => el.scrollIntoView({ block: "center", behavior: "smooth" })).catch(() => {});
        await m.hold(900);
        await m.moveTo(why, { dx: 40 });
        await m.hold(9000);
        await m.moveTo(page.getByText("Outcome").first(), { dx: 140 });
        await m.hold(3500);
        await page.keyboard.press("Escape");
        await m.hold(1200);
        await m.moveTo(page.locator('tr[data-id="G002"]'), { dx: 280 });
        await m.hold(3000);
        await m.moveTo(page.locator("figure.receipt"), { dy: 120 });
        await m.hold(4000);
      };
    },
  },
  {
    id: "07-real-run",
    run: async (page, m) => {
      await page.goto(`${APP}/run/${DRY_RUN}`, { waitUntil: "networkidle" });
      return async () => {
        await m.hold(2500);
        await m.moveTo(page.locator("figure.receipt"), { dy: 150 });
        await m.hold(6000);
        await m.moveTo(page.getByRole("button", { name: "Copy" }));
        await m.hold(1500);
        // G005 replied to the From address: caught by the Gmail IMAP channel.
        await m.click(page.locator('tr[data-id="G005"]'), { dx: 200 });
        await page.getByText("Decision trail", { exact: true }).waitFor();
        await m.hold(1500);
        await m.moveTo(page.getByText(/matched by in reply to/i).first(), { dx: 40 });
        await m.hold(5000);
        await page.keyboard.press("Escape");
        await m.hold(800);
        // G007: VIP, replied last, seated first.
        await m.click(page.locator('tr[data-id="G007"]'), { dx: 200 });
        await page.getByText("Decision trail", { exact: true }).waitFor();
        await m.hold(1500);
        await m.moveTo(page.getByText(/^Seated:/).first(), { dx: 120 });
        await m.hold(5000);
        await page.keyboard.press("Escape");
        await m.hold(800);
        await m.click(page.locator('tr[data-id="G003"]'), { dx: 200 });
        await page.getByText("Decision trail", { exact: true }).waitFor();
        await m.hold(1200);
        await m.moveTo(page.getByText(/^Waitlisted:/).first(), { dx: 120 });
        await m.hold(5000);
        await page.keyboard.press("Escape");
        await m.hold(1500);
      };
    },
  },
  {
    id: "07b-top-run",
    run: async (page, m) => {
      await page.goto(`${APP}/run/${TOP_RUN}`, { waitUntil: "networkidle" });
      return async () => {
        await m.hold(2000);
        // The emailed report, in total seats: Yash and two guests = 3.
        await m.moveTo(page.locator("figure.receipt"), { dy: 40 });
        await m.hold(4500);
        await m.moveTo(page.getByText(/^total seats$/i).first(), { dx: -10 });
        await m.hold(2500);
        // Quiet guests: exactly two reminders each.
        await m.moveTo(page.locator('tr[data-id="G001"]'), { dx: 330 });
        await m.hold(2500);
        await m.moveTo(page.locator('tr[data-id="G002"]'), { dx: 330 });
        await m.hold(2000);
        // The emails: the VIP escalation and the final headcount, both to the host.
        await m.scrollTo(page.getByRole("heading", { name: "Email activity" }), 90, 900);
        await m.moveTo(page.getByText("ESCALATION [G001]").first(), { dx: 40 });
        await m.hold(4500);
        await m.moveTo(page.getByText("Final headcount").first(), { dx: 40 });
        await m.hold(4000);
      };
    },
  },
  {
    id: "08-inbox-slot",
    run: async (page, m) => {
      await page.setContent(
        cardHtml({
          kicker: "Placeholder · 30 seconds",
          title: "Your inbox <i>capture</i> goes here",
          sub: "assemble.mjs --inbox &lt;file&gt; replaces this slate with the real inbox recording (invite, reply, clarification, final headcount). Timestamps after it do not move.",
        }),
      );
      return async () => m.hold(30_000);
    },
  },
  {
    id: "09-health",
    run: async (page, m) => {
      const health = await (await fetch(`${APP}/api/health`)).json().catch(() => ({}));
      const sub = Object.fromEntries(Object.entries(health.subsystems ?? {}).map(([k, v]) => [k, `${v.status} — ${v.detail}`]));
      const lines = ansiToHtml(JSON.stringify({ status: health.status, commit: (health.commit ?? "").slice(0, 7), subsystems: sub }, null, 2).replace(/\\u2014/g, "—"));
      await page.setContent(terminalHtml({ title: "Nothing degrades <i>silently</i>", command: `curl -s ${APP}/api/health`, lines, highlight: ['"status"', '"cron"', '"gemini"'] }));
      return async () => {
        await page.evaluate(() => window.__typeCommand(window.__cmdText, 22));
        await page.evaluate(() => window.__reveal(70));
        await m.move(900, 420, 600);
        await m.hold(11000);
      };
    },
  },
  {
    id: "10-end",
    run: async (page, m) => {
      await page.setContent(
        cardHtml({
          kicker: "Live · public · deployed from main",
          title: "Basil <i>&amp;</i> Brass",
          sub: "basil-brass-rsvp-five.vercel.app<br>github.com/varunagarwal-hub/basil-brass-rsvp<br>README → Design decisions",
        }),
      );
      return async () => m.hold(5000);
    },
  },
];

// ---------------------------------------------------------------------------

async function recordSegment(browser, seg, shared) {
  const dir = path.join(OUT, "raw", seg.id);
  mkdirSync(dir, { recursive: true });
  const ctx = await browser.newContext({
    viewport: { width: W, height: H },
    deviceScaleFactor: 2,
    recordVideo: { dir, size: { width: W, height: H } },
    colorScheme: "light",
    reducedMotion: "no-preference",
  });
  await ctx.addInitScript(CURSOR_SCRIPT);
  const t0 = Date.now();
  const page = await ctx.newPage();
  page.on("dialog", (d) => d.accept().catch(() => {}));
  const m = makeMotion(page);
  // setContent() replaces the document (and the injected cursor): re-inject after it.
  const setContent = page.setContent.bind(page);
  page.setContent = async (html, opts) => {
    await setContent(html, opts);
    await page.evaluate(CURSOR_SCRIPT).catch(() => {});
    await page.mouse.move(m.pos.x + 1, m.pos.y);
  };
  let trimStart = 0;
  let failure = null;
  try {
    const perform = await seg.run(page, m, shared);
    await page.evaluate(CURSOR_SCRIPT).catch(() => {});
    await page.mouse.move(640, 380);
    await page.waitForTimeout(400);
    trimStart = (Date.now() - t0) / 1000;
    await perform();
  } catch (e) {
    failure = e;
  }
  if (seg.finally) await seg.finally().catch(() => {});
  const video = page.video();
  await ctx.close();
  const src = await video.path();
  const dest = path.join(SEG, `${seg.id}.webm`);
  renameSync(src, dest);
  if (failure) throw new Error(`segment ${seg.id} failed: ${failure.message}`);
  return { id: seg.id, file: dest, trimStart: Math.max(0, trimStart - 0.05) };
}

async function main() {
  const only = process.argv[2];
  const manifestPath = path.join(OUT, "manifest.json");
  const manifest = existsSync(manifestPath) ? JSON.parse(readFileSync(manifestPath, "utf8")) : { segments: {} };
  const shared = { liveRunUrl: manifest.liveRunUrl };
  const browser = await chromium.launch();
  try {
    for (const seg of segments) {
      if (only && !seg.id.startsWith(only)) continue;
      const t = Date.now();
      process.stdout.write(`recording ${seg.id} … `);
      const r = await recordSegment(browser, seg, shared);
      manifest.segments[seg.id] = { file: path.relative(OUT, r.file), trimStart: r.trimStart };
      if (shared.liveRunUrl) manifest.liveRunUrl = shared.liveRunUrl;
      writeFileSync(manifestPath, JSON.stringify(manifest, null, 2));
      console.log(`${((Date.now() - t) / 1000).toFixed(1)}s (trim ${r.trimStart.toFixed(2)}s)`);
    }
  } finally {
    await browser.close();
    await fetch(`${APP}/api/admin/resume`, { method: "POST" }).catch(() => {});
  }
  manifest.order = segments.map((s) => s.id);
  writeFileSync(manifestPath, JSON.stringify(manifest, null, 2));
}

main().catch((e) => {
  console.error("\nrecording failed:", e);
  process.exit(1);
});
