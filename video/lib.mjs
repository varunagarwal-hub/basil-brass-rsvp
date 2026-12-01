// Shared helpers for the demo recorder: a visible cursor (headless Chromium draws none),
// eased mouse movement, deliberate scrolling, holds, and a terminal page renderer.
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const ROOT = path.resolve(HERE, "..");
export const APP = process.env.DEMO_APP_URL ?? "https://basil-brass-rsvp-five.vercel.app";

// ---------------------------------------------------------------------------
// Cursor overlay (injected into every page before its scripts run)

export const CURSOR_SCRIPT = `
(() => {
  const install = () => {
    if (document.getElementById("__demo_cursor")) return;
    const c = document.createElement("div");
    c.id = "__demo_cursor";
    c.innerHTML = '<svg width="22" height="28" viewBox="0 0 22 28"><path d="M2 2 L2 22 L7.5 17 L11 25.5 L14.5 24 L11 15.8 L18.5 15.8 Z" fill="#1A1D1A" stroke="#FFFFFF" stroke-width="1.6" stroke-linejoin="round"/></svg>';
    Object.assign(c.style, { position: "fixed", left: "0px", top: "0px", zIndex: 2147483647, pointerEvents: "none", transform: "translate(-200px,-200px)", transition: "none", filter: "drop-shadow(0 1px 1px rgba(0,0,0,.25))" });
    const ring = document.createElement("div");
    ring.id = "__demo_ring";
    Object.assign(ring.style, { position: "fixed", left: "0px", top: "0px", width: "34px", height: "34px", marginLeft: "-17px", marginTop: "-17px", borderRadius: "50%", border: "2px solid #2F5D3A", opacity: "0", zIndex: 2147483646, pointerEvents: "none", transform: "translate(-200px,-200px) scale(.4)" });
    document.documentElement.appendChild(ring);
    document.documentElement.appendChild(c);
    let x = -200, y = -200;
    addEventListener("mousemove", (e) => { x = e.clientX; y = e.clientY; c.style.transform = "translate(" + (x - 2) + "px," + (y - 2) + "px)"; }, true);
    addEventListener("mousedown", () => {
      ring.animate(
        [ { transform: "translate(" + x + "px," + y + "px) scale(.4)", opacity: .9 }, { transform: "translate(" + x + "px," + y + "px) scale(1.25)", opacity: 0 } ],
        { duration: 420, easing: "ease-out" },
      );
    }, true);
  };
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", install); else install();
})();
`;

// ---------------------------------------------------------------------------
// Movement

const ease = (t) => (t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2);

export function makeMotion(page) {
  let pos = { x: 640, y: 380 };
  const motion = {
    async hold(ms) {
      await page.waitForTimeout(ms);
    },
    /** Eased, human-speed move. Duration scales with distance unless given. */
    async move(x, y, ms) {
      const dist = Math.hypot(x - pos.x, y - pos.y);
      const duration = ms ?? Math.min(1100, Math.max(350, dist * 1.3));
      const steps = Math.max(8, Math.round(duration / 16));
      const from = { ...pos };
      for (let i = 1; i <= steps; i++) {
        const k = ease(i / steps);
        await page.mouse.move(from.x + (x - from.x) * k, from.y + (y - from.y) * k);
        await page.waitForTimeout(duration / steps);
      }
      pos = { x, y };
    },
    async moveTo(target, opts = {}) {
      const locator = target.first();
      await locator.scrollIntoViewIfNeeded().catch(() => {});
      const b = await locator.boundingBox();
      if (!b) throw new Error("element not visible");
      const x = b.x + (opts.dx ?? b.width / 2);
      const y = b.y + (opts.dy ?? b.height / 2);
      await motion.move(x, y, opts.ms);
      return { x, y };
    },
    async click(locator, opts = {}) {
      await motion.moveTo(locator, opts);
      await page.waitForTimeout(opts.pre ?? 220);
      await page.mouse.down();
      await page.waitForTimeout(90);
      await page.mouse.up();
      await page.waitForTimeout(opts.post ?? 350);
    },
    async type(locator, text, perChar = 55) {
      await motion.click(locator);
      await locator.fill("");
      await locator.pressSequentially(text, { delay: perChar });
    },
    /** Deliberate scroll of the window (or an element) by dy pixels over ms. */
    async scroll(dy, ms = 900, selector) {
      const steps = Math.max(10, Math.round(ms / 16));
      let done = 0;
      for (let i = 1; i <= steps; i++) {
        const target = Math.round(dy * ease(i / steps));
        const delta = target - done;
        done = target;
        await page.evaluate(
          ([d, sel]) => {
            const el = sel ? document.querySelector(sel) : null;
            if (el) el.scrollBy(0, d);
            else window.scrollBy(0, d);
          },
          [delta, selector ?? null],
        );
        await page.waitForTimeout(ms / steps);
      }
    },
    async scrollTo(locator, offset = 120, ms = 900) {
      const y = await locator.evaluate((el, off) => el.getBoundingClientRect().top - off, offset);
      await motion.scroll(Math.round(y), ms);
    },
    get pos() {
      return pos;
    },
  };
  return motion;
}

// ---------------------------------------------------------------------------
// Terminal page (real captured output, rendered legibly at 720p)

const FONT = (file) => `data:font/woff2;base64,${readFileSync(path.join(ROOT, "src", "app", "fonts", file)).toString("base64")}`;

const SGR = { 1: "b", 2: "dim", 31: "red", 32: "green", 33: "yellow", 34: "blue", 35: "magenta", 36: "cyan", 90: "gray" };

export function ansiToHtml(text) {
  const esc = (s) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  return text
    .replace(/\r/g, "")
    .split("\n")
    .map((line) => {
      let out = "";
      let open = 0;
      let last = 0;
      const re = /\x1b\[([0-9;]*)m/g;
      let m;
      while ((m = re.exec(line))) {
        out += esc(line.slice(last, m.index));
        last = re.lastIndex;
        for (const code of (m[1] || "0").split(";").map(Number)) {
          if (code === 0 || code === 39 || code === 22) {
            out += "</span>".repeat(open);
            open = 0;
          } else if (SGR[code]) {
            out += `<span class="${SGR[code]}">`;
            open++;
          }
        }
      }
      out += esc(line.slice(last)) + "</span>".repeat(open);
      return out;
    });
}

export function terminalHtml({ title, command, lines, highlight = [] }) {
  const body = lines
    .map((l, i) => {
      const plain = l.replace(/<[^>]+>/g, "");
      const hl = highlight.some((h) => plain.includes(h));
      return `<div class="ln${hl ? " hl" : ""}" data-i="${i}" style="display:none">${l || "&nbsp;"}</div>`;
    })
    .join("");
  return `<!doctype html><html><head><meta charset="utf-8"><style>
@font-face{font-family:JBM;src:url(${FONT("jetbrains-mono-latin-400-normal.woff2")}) format("woff2");font-weight:400}
@font-face{font-family:JBM;src:url(${FONT("jetbrains-mono-latin-500-normal.woff2")}) format("woff2");font-weight:500}
@font-face{font-family:IS;src:url(${FONT("instrument-serif-latin-400-normal.woff2")}) format("woff2")}
html,body{margin:0;height:100%;background:#FAF8F4}
.wrap{position:absolute;inset:28px 40px 28px 40px;display:flex;flex-direction:column}
.head{display:flex;align-items:baseline;justify-content:space-between;margin-bottom:12px}
.title{font:28px IS,serif;color:#1A1D1A}
.title i{color:#B08A3E}
.tag{font:500 11px JBM,monospace;letter-spacing:.12em;text-transform:uppercase;color:#6E7169}
.term{flex:1;background:#141714;border-radius:8px;box-shadow:0 1px 0 rgba(0,0,0,.04);overflow:hidden;display:flex;flex-direction:column}
.bar{height:30px;display:flex;align-items:center;gap:7px;padding:0 14px;background:#1E221E;border-bottom:1px solid #2A2F2A}
.dot{width:10px;height:10px;border-radius:50%;background:#3A403A}
.bar span{margin-left:10px;font:12px JBM,monospace;color:#8A8F86}
.screen{flex:1;overflow:hidden;padding:14px 18px 18px;font:14.5px/1.42 JBM,monospace;color:#E6E3DA;white-space:pre}
.prompt{color:#9BC59F}.cmd{color:#FFFFFF}
.b{font-weight:500}.dim{opacity:.6}.red{color:#E07A6E}.green{color:#8FCB94}.yellow{color:#E3C27A}.blue{color:#86A9D9}.magenta{color:#C99BD6}.cyan{color:#7FC6C9}.gray{color:#8A8F86}
.ln.hl{background:rgba(176,138,62,.22);box-shadow:inset 3px 0 0 #B08A3E;margin:0 -18px;padding:0 18px}
</style></head><body><div class="wrap">
<div class="head"><div class="title">${title}</div><div class="tag">recorded output · basil-brass-rsvp</div></div>
<div class="term"><div class="bar"><div class="dot"></div><div class="dot"></div><div class="dot"></div><span>~/basil-brass-rsvp</span></div>
<div class="screen" id="screen"><div><span class="prompt">$</span> <span class="cmd" id="cmd"></span></div>${body}</div></div></div>
<script>
window.__typeCommand = async (text, ms) => { const el = document.getElementById("cmd"); for (const ch of text) { el.textContent += ch; await new Promise(r => setTimeout(r, ms)); } };
window.__reveal = async (perLine) => {
  const s = document.getElementById("screen");
  for (const l of document.querySelectorAll(".ln")) { l.style.display = "block"; s.scrollTop = s.scrollHeight; await new Promise(r => setTimeout(r, perLine)); }
};
window.__scrollToText = (t) => { const s = document.getElementById("screen"); const l = [...document.querySelectorAll(".ln")].find(x => x.textContent.includes(t)); if (l) s.scrollTo({ top: Math.max(0, l.offsetTop - 120), behavior: "smooth" }); };
window.__cmdText = ${JSON.stringify(command)};
</script></body></html>`;
}

export function cardHtml({ kicker, title, sub, foot }) {
  return `<!doctype html><html><head><meta charset="utf-8"><style>
@font-face{font-family:JBM;src:url(${FONT("jetbrains-mono-latin-400-normal.woff2")}) format("woff2")}
@font-face{font-family:IS;src:url(${FONT("instrument-serif-latin-400-normal.woff2")}) format("woff2")}
@font-face{font-family:IS;font-style:italic;src:url(${FONT("instrument-serif-latin-400-italic.woff2")}) format("woff2")}
@font-face{font-family:IT;src:url(${FONT("inter-tight-latin-400-normal.woff2")}) format("woff2")}
html,body{margin:0;height:100%;background:#FAF8F4;color:#1A1D1A}
.c{position:absolute;left:96px;right:96px;top:50%;transform:translateY(-55%)}
.k{font:12px JBM,monospace;letter-spacing:.16em;text-transform:uppercase;color:#6E7169;margin-bottom:18px}
h1{font:64px/1.02 IS,serif;margin:0}
h1 i{color:#B08A3E}
p{font:21px/1.4 IT,sans-serif;color:#3a3d39;max-width:820px;margin:20px 0 0}
.f{position:absolute;left:96px;bottom:54px;font:13px JBM,monospace;color:#6E7169}
.rule{height:1px;background:#E8E3DA;margin:26px 0 0;width:120px}
</style></head><body><div class="c"><div class="k">${kicker}</div><h1>${title}</h1><div class="rule"></div><p>${sub}</p></div><div class="f">${foot ?? ""}</div></body></html>`;
}
