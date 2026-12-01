// Classifier evals. NOT part of the test suite and never gates a deploy (it costs API calls).
//
//   npm run eval                    production path (Gemini → fallback) vs fallback alone
//   npm run eval -- --fallback-only  no API calls
//
// Dataset: evals/dataset.jsonl plus host overrides stored as labelled corrections in the
// database (production disagreement becomes eval data). Writes evals/results.json.
// Exit code 1 when the production path's intent accuracy is below 0.90.
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { classifyFallback } from "../src/engine/classify";
import type { Classification, DietaryCounts, Intent } from "../src/engine/types";

const ROOT = path.resolve(__dirname, "..");
const INTENTS: Intent[] = ["ATTENDING", "DECLINED", "UNCLEAR", "OPT_OUT"];
const THRESHOLD = 0.9;
const fallbackOnly = process.argv.includes("--fallback-only");

interface Case {
  id: string;
  set: string;
  text: string;
  expected: { intent: Intent; plus_ones: number | null; dietary: DietaryCounts | null };
  note?: string;
}

function loadDataset(): Case[] {
  return readFileSync(path.join(ROOT, "evals", "dataset.jsonl"), "utf8")
    .split(/\r?\n/)
    .filter((l) => l.trim())
    .map((l) => JSON.parse(l) as Case);
}

async function loadCorrections(): Promise<Case[]> {
  if (!process.env.DATABASE_URL) return [];
  try {
    const { neon } = await import("@neondatabase/serverless");
    const sql = neon(process.env.DATABASE_URL);
    const rows = (await sql.query(
      `SELECT id, reply_text, expected_intent, expected_plus_ones, expected_dietary, note FROM corrections WHERE reply_text IS NOT NULL AND reply_text <> '' ORDER BY id`,
    )) as { id: string; reply_text: string; expected_intent: Intent; expected_plus_ones: number | null; expected_dietary: DietaryCounts | null; note: string | null }[];
    return rows.map((r) => ({
      id: `c${r.id}`,
      set: "correction",
      text: r.reply_text,
      expected: { intent: r.expected_intent, plus_ones: r.expected_plus_ones, dietary: r.expected_dietary },
      note: r.note ?? "host override",
    }));
  } catch (e) {
    console.warn(`  (could not load host corrections: ${(e as Error).message.slice(0, 80)})`);
    return [];
  }
}

interface Scored {
  id: string;
  set: string;
  text: string;
  expected: Case["expected"];
  got: Pick<Classification, "intent" | "plus_ones" | "dietary" | "confidence" | "source" | "fallback_reason">;
  intent_ok: boolean;
  plus_ok: boolean | null;
  ms: number;
}

function tags(d: DietaryCounts | null | undefined): Set<string> {
  return new Set(Object.entries(d ?? {}).filter(([, n]) => (n ?? 0) > 0).map(([t]) => t));
}

function score(c: Case, got: Classification, ms: number): Scored {
  const intent_ok = got.intent === c.expected.intent;
  const plus_ok = c.expected.intent === "ATTENDING" ? got.intent === "ATTENDING" && (got.plus_ones ?? 0) === (c.expected.plus_ones ?? 0) : null;
  return {
    id: c.id,
    set: c.set,
    text: c.text,
    expected: c.expected,
    got: { intent: got.intent, plus_ones: got.plus_ones, dietary: got.dietary, confidence: got.confidence, source: got.source, fallback_reason: got.fallback_reason },
    intent_ok,
    plus_ok,
    ms,
  };
}

function metrics(rows: Scored[]) {
  const n = rows.length;
  const correct = rows.filter((r) => r.intent_ok).length;
  const perIntent = Object.fromEntries(
    INTENTS.map((i) => {
      const exp = rows.filter((r) => r.expected.intent === i);
      const pred = rows.filter((r) => r.got.intent === i);
      const tp = exp.filter((r) => r.got.intent === i).length;
      return [i, { n: exp.length, recall: exp.length ? tp / exp.length : null, precision: pred.length ? tp / pred.length : null }];
    }),
  );
  const confusion = Object.fromEntries(INTENTS.map((e) => [e, Object.fromEntries(INTENTS.map((p) => [p, rows.filter((r) => r.expected.intent === e && r.got.intent === p).length]))]));
  const plusRows = rows.filter((r) => r.plus_ok !== null);
  let tp = 0;
  let fp = 0;
  let fn = 0;
  for (const r of rows) {
    const e = tags(r.expected.dietary);
    const g = tags(r.got.dietary);
    for (const t of g) {
      if (e.has(t)) tp++;
      else fp++;
    }
    for (const t of e) if (!g.has(t)) fn++;
  }
  return {
    n,
    intent_accuracy: n ? correct / n : 0,
    per_intent: perIntent,
    confusion,
    plus_ones_exact: plusRows.length ? plusRows.filter((r) => r.plus_ok).length / plusRows.length : null,
    plus_ones_n: plusRows.length,
    dietary: { tp, fp, fn, precision: tp + fp ? tp / (tp + fp) : null, recall: tp + fn ? tp / (tp + fn) : null },
    fallback_used: rows.filter((r) => r.got.source === "fallback").length,
    mean_ms: n ? Math.round(rows.reduce((s, r) => s + r.ms, 0) / n) : 0,
  };
}

const pct = (v: number | null | undefined) => (v === null || v === undefined ? "  —  " : `${(v * 100).toFixed(1).padStart(5)}%`);

async function runAll(cases: Case[], fn: (t: string) => Promise<Classification>, concurrency: number): Promise<Scored[]> {
  const out: Scored[] = new Array(cases.length);
  let i = 0;
  await Promise.all(
    Array.from({ length: concurrency }, async () => {
      while (i < cases.length) {
        const k = i++;
        const t = Date.now();
        const got = await fn(cases[k].text);
        out[k] = score(cases[k], got, Date.now() - t);
      }
    }),
  );
  return out;
}

async function main() {
  const base = loadDataset();
  const corrections = await loadCorrections();
  const cases = [...base, ...corrections];
  console.log(`\nClassifier eval — ${cases.length} cases (${base.length} labelled, ${corrections.length} host corrections)\n`);

  const fallback = await runAll(cases, async (t) => classifyFallback(t), 8);

  let production: Scored[] | null = null;
  let model = "—";
  if (!fallbackOnly) {
    if (!process.env.GEMINI_API_KEY) {
      console.error("GEMINI_API_KEY is not set. Run `vercel env pull .env.local`, or use --fallback-only.\n");
      process.exit(2);
    }
    const { classifyReply } = await import("../src/ai/classify");
    const { geminiModel } = await import("../src/ai/gemini");
    model = geminiModel();
    production = await runAll(cases, (t) => classifyReply(t, { timeoutMs: 15000 }), 4);
  }

  const fm = metrics(fallback);
  const pm = production ? metrics(production) : null;

  const row = (label: string, p: string, f: string) => console.log(`  ${label.padEnd(28)} ${p.padStart(14)}   ${f.padStart(14)}`);
  console.log(`  ${"".padEnd(28)} ${("production").padStart(14)}   ${"fallback only".padStart(14)}`);
  console.log(`  ${"".padEnd(28)} ${model.padStart(14)}   ${"keywords".padStart(14)}`);
  console.log(`  ${"-".repeat(60)}`);
  row("Intent accuracy", pm ? pct(pm.intent_accuracy) : "—", pct(fm.intent_accuracy));
  for (const i of INTENTS) row(`  recall ${i} (n=${fm.per_intent[i].n})`, pm ? pct(pm.per_intent[i].recall) : "—", pct(fm.per_intent[i].recall));
  for (const i of INTENTS) row(`  precision ${i}`, pm ? pct(pm.per_intent[i].precision) : "—", pct(fm.per_intent[i].precision));
  row(`Plus-ones exact (n=${fm.plus_ones_n})`, pm ? pct(pm.plus_ones_exact) : "—", pct(fm.plus_ones_exact));
  row("Dietary tag precision", pm ? pct(pm.dietary.precision) : "—", pct(fm.dietary.precision));
  row("Dietary tag recall", pm ? pct(pm.dietary.recall) : "—", pct(fm.dietary.recall));
  row("Fell back to keywords", pm ? `${pm.fallback_used}/${pm.n}` : "—", `${fm.n}/${fm.n}`);
  row("Mean latency", pm ? `${pm.mean_ms} ms` : "—", `${fm.mean_ms} ms`);

  const printConfusion = (title: string, m: ReturnType<typeof metrics>) => {
    console.log(`\n  Confusion — ${title} (rows: expected, cols: predicted)`);
    console.log(`  ${"".padEnd(12)}${INTENTS.map((i) => i.padStart(11)).join("")}`);
    for (const e of INTENTS) console.log(`  ${e.padEnd(12)}${INTENTS.map((p) => String(m.confusion[e][p]).padStart(11)).join("")}`);
  };
  if (pm) printConfusion("production", pm);
  printConfusion("fallback", fm);

  const show = production ?? fallback;
  const misses = show.filter((r) => !r.intent_ok || r.plus_ok === false);
  console.log(`\n  ${production ? "Production" : "Fallback"} misses (${misses.length}):`);
  for (const r of misses) {
    const fb = fallback.find((x) => x.id === r.id)!;
    console.log(
      `   ${r.id.padEnd(5)} expected ${r.expected.intent}${r.expected.intent === "ATTENDING" ? `+${r.expected.plus_ones ?? 0}` : ""} · got ${r.got.intent}${r.got.intent === "ATTENDING" ? `+${r.got.plus_ones ?? 0}` : ""} (${r.got.source}${r.got.fallback_reason ? `: ${r.got.fallback_reason}` : ""}) · fallback ${fb.got.intent}  “${r.text.replace(/\s+/g, " ").slice(0, 70)}”`,
    );
  }
  if (production) {
    const wins = production.filter((r, k) => r.intent_ok && !fallback[k].intent_ok).length;
    const losses = production.filter((r, k) => !r.intent_ok && fallback[k].intent_ok).length;
    console.log(`\n  What the LLM buys: fixes ${wins} intent(s) the keywords get wrong; breaks ${losses} the keywords get right.`);
  }

  const results = {
    at: new Date().toISOString(),
    model: production ? model : null,
    threshold: THRESHOLD,
    counts: { total: cases.length, labelled: base.length, corrections: corrections.length },
    production: pm,
    fallback: fm,
    cases: cases.map((c, k) => ({ id: c.id, set: c.set, text: c.text, expected: c.expected, production: production?.[k]?.got ?? null, fallback: fallback[k].got })),
  };
  writeFileSync(path.join(ROOT, "evals", "results.json"), JSON.stringify(results, null, 2) + "\n");
  console.log(`\n  Wrote evals/results.json`);

  if (!pm) {
    console.log(`\n  Fallback-only run: the ${THRESHOLD * 100}% gate applies to the production path; not enforced here.\n`);
    return;
  }
  if (pm.intent_accuracy < THRESHOLD) {
    console.log(`\n  FAIL: production intent accuracy ${(pm.intent_accuracy * 100).toFixed(1)}% < ${THRESHOLD * 100}%\n`);
    process.exit(1);
  }
  console.log(`\n  PASS: production intent accuracy ${(pm.intent_accuracy * 100).toFixed(1)}% ≥ ${THRESHOLD * 100}%\n`);
}

main().catch((e) => {
  console.error("eval crashed:", e);
  process.exit(3);
});
