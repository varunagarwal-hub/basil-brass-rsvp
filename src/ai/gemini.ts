// Gemini classification over REST (no SDK). The deterministic classifier in
// src/engine/classify.ts always sits behind this: any error, timeout, malformed JSON or low
// confidence falls back. Never blocks longer than the timeout, never throws past classify.ts.
//
// Model: gemini-3.8-flash (Google AI docs, checked 1 Dec 2026), overridable via GEMINI_MODEL.
// Google's Gemini 3 migration notes deprecate `temperature`; the spec asks for temperature 0.
// We send it, and if the API rejects the request we retry with progressively plainer bodies
// (cached per cold start). Determinism comes from persisting every classification, not from
// sampling settings.
import { MAX_PLUS_ONES } from "@/config";
import { DIETARY_TAGS, type Classification, type DietaryCounts, type DietaryTag, type Intent } from "@/engine/types";

export const DEFAULT_GEMINI_MODEL = "gemini-3.8-flash";
const ENDPOINT = "https://generativelanguage.googleapis.com/v1beta/models";

export function geminiModel(): string {
  return process.env.GEMINI_MODEL?.trim() || DEFAULT_GEMINI_MODEL;
}

export function geminiConfigured(): boolean {
  return Boolean(process.env.GEMINI_API_KEY);
}

const INSTRUCTIONS = `You classify a guest's email reply to an event invitation (RSVP).
The invitation asked three things: are you coming, are you bringing anyone, any dietary requirements.
Read ONLY the guest's own new words; ignore quoted earlier emails, signatures and forwarded headers.

Return JSON with:
- intent: one of
  "ATTENDING" — the guest (or the seat they hold) will be there. If they cannot come but name a substitute who will take their place, that is ATTENDING with plus_ones 0.
  "DECLINED"  — clearly not coming. If a reply changes its mind, use the final position.
  "OPT_OUT"   — asks not to be emailed again (stop, unsubscribe, remove me, leave me alone). This wins over everything else.
  "UNCLEAR"   — maybe, hedged, conditional ("if I can bring someone"), asks a question, only a signature, only a dietary note with no answer about attending, an auto-reply, or anything you are not sure about.
- plus_ones: how many people the guest brings in addition to themselves (integer 0-${MAX_PLUS_ONES}); null if the reply says nothing about companions. "2 of us" = 1. "me, my husband and our two kids" = 3.
- dietary: list of {tag, count} using ONLY these tags: ${DIETARY_TAGS.join(", ")}. count = number of people in the party with that need ("both veg" = 2). Use OTHER for anything else (e.g. shellfish allergy). Empty list if they say no requirements; null if food is not mentioned.
- dietary_raw: the guest's dietary words, verbatim, or null.
- confidence: 0..1, how sure you are of the intent.
- reason: one short sentence.
Hinglish is common (haan = yes, nahi = no, aa raha hoon = I'm coming, dono = both, shayad = maybe).`;

export const SCHEMA = {
  type: "object",
  properties: {
    intent: { type: "string", enum: ["ATTENDING", "DECLINED", "UNCLEAR", "OPT_OUT"] },
    plus_ones: { type: "integer", nullable: true },
    dietary: {
      type: "array",
      nullable: true,
      items: {
        type: "object",
        properties: { tag: { type: "string", enum: [...DIETARY_TAGS] }, count: { type: "integer" } },
        required: ["tag", "count"],
      },
    },
    dietary_raw: { type: "string", nullable: true },
    confidence: { type: "number" },
    reason: { type: "string" },
  },
  required: ["intent", "plus_ones", "dietary", "confidence", "reason"],
};

export type Variant = "full" | "no_temperature" | "plain";
let workingVariant: Variant | null = null;

/**
 * No responseSchema: measured on 1 Dec 2026, schema-constrained decoding made calls 3–7 s
 * with spikes past 17 s, against a steady 2.5–4 s without it — too slow for an 8 s budget.
 * The prompt specifies the shape, and parseGeminiJson() validates every field strictly
 * (anything off-schema falls back). SCHEMA stays as the documented contract.
 */
export function buildRequestBody(text: string, v: Variant) {
  const generationConfig: Record<string, unknown> = { responseMimeType: "application/json" };
  if (v === "full") generationConfig.temperature = 0;
  if (v !== "plain") generationConfig.thinkingConfig = { thinkingLevel: "low" };
  return {
    systemInstruction: { parts: [{ text: INSTRUCTIONS }] },
    contents: [{ role: "user", parts: [{ text: `Guest reply:\n"""\n${text.slice(0, 4000)}\n"""` }] }],
    generationConfig,
  };
}

export class GeminiError extends Error {
  constructor(
    message: string,
    readonly kind: "not_configured" | "timeout" | "http" | "malformed" | "blocked",
    readonly status?: number,
  ) {
    super(message);
    this.name = "GeminiError";
  }
}

async function call(text: string, v: Variant, signal: AbortSignal): Promise<string> {
  const res = await fetch(`${ENDPOINT}/${encodeURIComponent(geminiModel())}:generateContent`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-goog-api-key": process.env.GEMINI_API_KEY as string },
    body: JSON.stringify(buildRequestBody(text, v)),
    signal,
  });
  const raw = await res.text();
  if (!res.ok) throw new GeminiError(`HTTP ${res.status}: ${raw.slice(0, 200)}`, "http", res.status);
  let j: { candidates?: { content?: { parts?: { text?: string; thought?: boolean }[] }; finishReason?: string }[]; promptFeedback?: { blockReason?: string } };
  try {
    j = JSON.parse(raw);
  } catch {
    throw new GeminiError("response was not JSON", "malformed");
  }
  if (j.promptFeedback?.blockReason) throw new GeminiError(`blocked: ${j.promptFeedback.blockReason}`, "blocked");
  const parts = j.candidates?.[0]?.content?.parts ?? [];
  const out = parts
    .filter((p) => !p.thought)
    .map((p) => p.text ?? "")
    .join("")
    .trim();
  if (!out) throw new GeminiError(`empty candidate (${j.candidates?.[0]?.finishReason ?? "no candidates"})`, "malformed");
  return out;
}

/** Validate and normalise the model's JSON into a Classification. Throws on anything off-schema. */
export function parseGeminiJson(text: string): Omit<Classification, "source"> {
  const cleaned = text.replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "");
  let o: Record<string, unknown>;
  try {
    o = JSON.parse(cleaned);
  } catch {
    throw new GeminiError("model output was not valid JSON", "malformed");
  }
  const intent = String(o.intent ?? "").toUpperCase() as Intent;
  if (!["ATTENDING", "DECLINED", "UNCLEAR", "OPT_OUT"].includes(intent)) throw new GeminiError(`bad intent ${String(o.intent)}`, "malformed");
  const conf = Number(o.confidence);
  if (!Number.isFinite(conf)) throw new GeminiError("missing confidence", "malformed");

  let plus: number | null = null;
  if (o.plus_ones !== null && o.plus_ones !== undefined) {
    const n = Number(o.plus_ones);
    if (!Number.isFinite(n)) throw new GeminiError("bad plus_ones", "malformed");
    plus = Math.max(0, Math.min(MAX_PLUS_ONES, Math.round(n)));
  }
  const party = 1 + (plus ?? 0);
  let dietary: DietaryCounts | null = null;
  if (Array.isArray(o.dietary)) {
    dietary = {};
    for (const d of o.dietary as { tag?: unknown; count?: unknown }[]) {
      const tag = String(d?.tag ?? "").toUpperCase().replace(/[\s-]+/g, "_") as DietaryTag;
      if (!(DIETARY_TAGS as readonly string[]).includes(tag)) continue;
      const c = Math.max(1, Math.min(party, Math.round(Number(d?.count) || 1)));
      dietary[tag] = Math.min(party, (dietary[tag] ?? 0) + c);
    }
  }
  return {
    intent,
    plus_ones: intent === "ATTENDING" ? plus : null,
    dietary: intent === "ATTENDING" ? dietary : null,
    dietary_raw: typeof o.dietary_raw === "string" && o.dietary_raw.trim() ? o.dietary_raw.trim().slice(0, 300) : null,
    confidence: Math.max(0, Math.min(1, conf)),
    reason: typeof o.reason === "string" ? o.reason.slice(0, 300) : undefined,
  };
}

/** One Gemini classification with a hard timeout. Throws GeminiError on any failure. */
export async function classifyWithGemini(text: string, timeoutMs = 8000): Promise<Classification> {
  if (!geminiConfigured()) throw new GeminiError("GEMINI_API_KEY not set", "not_configured");
  const ctrl = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  // A hard deadline that does not rely on fetch honouring the abort signal.
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      ctrl.abort();
      reject(new GeminiError(`timed out after ${timeoutMs}ms`, "timeout"));
    }, timeoutMs);
  });
  const attempt = async (): Promise<Classification> => {
    const order: Variant[] = workingVariant ? [workingVariant] : ["full", "no_temperature", "plain"];
    let last: unknown = null;
    for (const v of order) {
      try {
        const out = await call(text, v, ctrl.signal);
        workingVariant = v;
        return { ...parseGeminiJson(out), source: "gemini", model: geminiModel(), request_variant: v };
      } catch (e) {
        last = e;
        // Only a 400 (rejected field) is worth retrying with a plainer body.
        if (!(e instanceof GeminiError && e.kind === "http" && e.status === 400) || ctrl.signal.aborted) break;
      }
    }
    throw last;
  };
  try {
    return await Promise.race([attempt(), deadline]);
  } catch (e) {
    if (ctrl.signal.aborted || (e as Error)?.name === "AbortError") throw new GeminiError(`timed out after ${timeoutMs}ms`, "timeout");
    if (e instanceof GeminiError) throw e;
    throw new GeminiError((e as Error)?.message ?? "network error", "http");
  } finally {
    clearTimeout(timer);
  }
}

/** For /api/health: one tiny live call, cached for 5 minutes per instance. */
let healthCache: { at: number; ok: boolean; detail: string } | null = null;
export async function geminiHealth(): Promise<{ ok: boolean; detail: string; model: string }> {
  if (!geminiConfigured()) return { ok: false, detail: "not configured (fallback classifier in use)", model: geminiModel() };
  if (healthCache && Date.now() - healthCache.at < 300_000) return { ok: healthCache.ok, detail: healthCache.detail, model: geminiModel() };
  try {
    const c = await classifyWithGemini("Yes, count me in!", 6000);
    healthCache = { at: Date.now(), ok: c.intent === "ATTENDING", detail: `ok (${c.request_variant})` };
  } catch (e) {
    healthCache = { at: Date.now(), ok: false, detail: (e as Error).message.slice(0, 160) };
  }
  return { ok: healthCache.ok, detail: healthCache.detail, model: geminiModel() };
}
