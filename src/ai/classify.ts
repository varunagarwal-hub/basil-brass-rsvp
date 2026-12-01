// The classification stage. Gemini first; the deterministic fallback whenever Gemini is not
// configured, errors, times out (8s), returns malformed JSON, or reports confidence < 0.6.
// Its output is persisted with each reply, so the engine (which only ever sees
// Classifications) replays any run exactly.
import { classifyFallback, normalise, stripQuoted } from "@/engine/classify";
import type { Classification } from "@/engine/types";
import { GeminiError, classifyWithGemini, geminiConfigured } from "./gemini";

export const MIN_CONFIDENCE = 0.6;

/** Explicit opt-out phrases are a safety rule: they win whatever the model says. */
function explicitOptOut(text: string): boolean {
  return classifyFallback(text).intent === "OPT_OUT";
}

export async function classifyReply(text: string, opts: { timeoutMs?: number; useGemini?: boolean } = {}): Promise<Classification> {
  const cleaned = stripQuoted(text);
  const fb = classifyFallback(cleaned);
  if (!cleaned.trim()) return { ...fb, fallback_reason: "empty reply (no model call)" };
  if (opts.useGemini === false || !geminiConfigured()) return { ...fb, fallback_reason: geminiConfigured() ? "gemini disabled" : "gemini not configured" };

  try {
    const g = await classifyWithGemini(cleaned, opts.timeoutMs ?? 8000);
    if (fb.intent === "OPT_OUT" && g.intent !== "OPT_OUT" && explicitOptOut(cleaned)) {
      return { ...fb, fallback_reason: `explicit opt-out phrase overrides gemini (${g.intent})`, gemini_intent: g.intent, gemini_confidence: g.confidence };
    }
    if (g.confidence < MIN_CONFIDENCE) {
      return { ...fb, fallback_reason: `gemini confidence ${g.confidence.toFixed(2)} < ${MIN_CONFIDENCE}`, gemini_intent: g.intent, gemini_confidence: g.confidence };
    }
    return g;
  } catch (e) {
    const kind = e instanceof GeminiError ? e.kind : "error";
    return { ...fb, fallback_reason: `gemini ${kind}: ${(e as Error).message.slice(0, 160)}` };
  }
}

export function cleanReply(text: string): string {
  return normalise(text);
}
