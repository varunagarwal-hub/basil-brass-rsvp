// The classification stage. Its output is persisted with each reply, so the engine (which
// only ever sees Classifications) replays any run exactly. Gemini is added in block F;
// the deterministic fallback is always behind it.
import { classifyFallback, normalise } from "@/engine/classify";
import type { Classification } from "@/engine/types";

export async function classifyReply(text: string): Promise<Classification> {
  return classifyFallback(text);
}

export function cleanReply(text: string): string {
  return normalise(text);
}
