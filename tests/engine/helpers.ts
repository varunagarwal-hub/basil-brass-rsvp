import { readFileSync } from "node:fs";
import path from "node:path";
import { parseWorkbook } from "@/engine/parse";
import { validate } from "@/engine/validate";
import { classifyFallback } from "@/engine/classify";
import type { Classification, EventInfo, Guest, ValidInput, ValidationResult } from "@/engine/types";

export const FIXTURES = path.resolve(__dirname, "..", "fixtures");

export function fixtureBytes(name: string): Uint8Array {
  return new Uint8Array(readFileSync(path.join(FIXTURES, `${name}.xlsx`)));
}

export function loadFixture(name: string): ValidationResult {
  const parsed = parseWorkbook(fixtureBytes(name));
  if (!parsed.ok) throw new Error(`fixture ${name} failed to parse: ${parsed.error.code}`);
  return validate(parsed.workbook);
}

export function codes(v: ValidationResult): string[] {
  return v.errors.map((e) => e.code);
}

export function warningCodes(v: ValidationResult): string[] {
  return v.warnings.map((e) => e.code);
}

/** Build a ValidInput in-memory, through validate(), so tests use the real brand path. */
export function makeInput(
  guests: { id: string; vip?: boolean; email?: string; name?: string }[],
  ev: Partial<EventInfo> = {},
): ValidInput {
  const v = validate({
    sheets: [
      {
        name: "Guests",
        first_row: 1,
        rows: [["guest_id", "name", "email", "vip"], ...guests.map((g) => [g.id, g.name ?? g.id, g.email ?? `${g.id.toLowerCase()}@guests.co`, g.vip ? "Yes" : "No"])],
      },
      {
        name: "Event",
        first_row: 1,
        rows: [
          ["event_id", "event_name", "venue_capacity", "host_email", "reminder_gap_minutes", "rsvp_window_minutes"],
          [ev.event_id ?? "EV-01", ev.event_name ?? "Annual Client Dinner", ev.venue_capacity ?? 60, ev.host_email ?? "host@agency.co", ev.reminder_gap_minutes ?? 15, ev.rsvp_window_minutes ?? 45],
        ],
      },
    ],
  });
  if (!v.input) throw new Error(`makeInput invalid: ${JSON.stringify(v.errors)}`);
  return v.input;
}

export const yes = (plus = 0, dietary: Classification["dietary"] = {}): Classification => ({
  intent: "ATTENDING",
  plus_ones: plus,
  dietary,
  dietary_raw: null,
  confidence: 1,
  source: "fallback",
});
export const no: Classification = { intent: "DECLINED", plus_ones: null, dietary: null, dietary_raw: null, confidence: 1, source: "fallback" };
export const unclear: Classification = { intent: "UNCLEAR", plus_ones: null, dietary: null, dietary_raw: null, confidence: 1, source: "fallback" };
export const optOut: Classification = { intent: "OPT_OUT", plus_ones: null, dietary: null, dietary_raw: null, confidence: 1, source: "fallback" };

export const T0 = Date.UTC(2026, 10, 30, 12, 0, 0);
export const min = (m: number) => T0 + m * 60_000;

export { classifyFallback };
export type { Guest };
