import { describe, expect, it } from "vitest";
import { parseWorkbook } from "@/engine/parse";
import { validate, normKey, parseVip, coerceNumber } from "@/engine/validate";
import { codes, fixtureBytes, loadFixture, warningCodes } from "./helpers";

describe("parseWorkbook", () => {
  it("NO_FILE_PROVIDED for empty input", () => {
    for (const b of [null, undefined, new Uint8Array()]) {
      const r = parseWorkbook(b);
      expect(r.ok).toBe(false);
      if (!r.ok) expect(r.error.code).toBe("NO_FILE_PROVIDED");
    }
  });
  it("NOT_AN_XLSX for a CSV renamed .xlsx", () => {
    const r = parseWorkbook(fixtureBytes("not-an-xlsx"));
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error.code).toBe("NOT_AN_XLSX");
  });
  it("NOT_AN_XLSX for a zip that is not a workbook", () => {
    const r = parseWorkbook(new Uint8Array([0x50, 0x4b, 0x03, 0x04, 1, 2, 3, 4, 5, 6]));
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error.code).toBe("NOT_AN_XLSX");
  });
  it("FILE_TOO_LARGE over 5 MB", () => {
    const big = new Uint8Array(5 * 1024 * 1024 + 1);
    big.set([0x50, 0x4b, 0x03, 0x04]);
    const r = parseWorkbook(big);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error.code).toBe("FILE_TOO_LARGE");
  });
});

describe("the provided template", () => {
  it("parses and validates cleanly", () => {
    const v = loadFixture("template");
    expect(v.errors).toEqual([]);
    expect(v.ok).toBe(true);
    expect(v.input?.event).toEqual({
      event_id: "EV-01",
      event_name: "Annual Client Dinner",
      venue_capacity: 60,
      host_email: "host@example.com",
      reminder_gap_minutes: 15,
      rsvp_window_minutes: 45,
    });
    expect(v.input?.guests).toEqual([
      { guest_id: "G001", name: "Neha Joshi", email: "neha.joshi@example.com", email_lc: "neha.joshi@example.com", vip: true, row_index: 0 },
    ]);
  });
});

describe("tolerant parsing", () => {
  it("normalises header keys", () => {
    for (const h of ["guest_id", "guestid", "Guest ID", "GUEST-ID", " guest id "]) expect(normKey(h)).toBe("guestid");
  });
  it("reads vip truthy values", () => {
    for (const v of ["yes", "Y", "TRUE", "1", "✓", "vip", " Yes ", true, 1]) expect(parseVip(v)).toBe(true);
    for (const v of ["no", "", null, "false", "0", 0, false, "maybe"]) expect(parseVip(v)).toBe(false);
  });
  it("coerces numeric strings", () => {
    expect(coerceNumber("60")).toBe(60);
    expect(coerceNumber(" 45 minutes")).toBe(45);
    expect(coerceNumber("1,000")).toBe(1000);
    expect(coerceNumber(60)).toBe(60);
    expect(coerceNumber("sixty")).toBeNaN();
    expect(coerceNumber("")).toBeNaN();
  });
  it("weird-headers: casing, spacing, title rows, mailto and display-name emails, string numbers", () => {
    const v = loadFixture("weird-headers");
    expect(v.errors).toEqual([]);
    expect(v.input?.event).toMatchObject({ event_id: "EV-09", venue_capacity: 40, host_email: "host@example.com", reminder_gap_minutes: 15, rsvp_window_minutes: 45 });
    expect(v.input?.guests.map((g) => [g.guest_id, g.email, g.email_lc, g.vip])).toEqual([
      ["G001", "Neha.Joshi@Example.com", "neha.joshi@example.com", true],
      ["G002", "arjun@example.com", "arjun@example.com", false],
      ["G003", "priya@example.com", "priya@example.com", true],
    ]);
  });
  it("extra-sheets: ignores unknown sheets with a warning", () => {
    const v = loadFixture("extra-sheets");
    expect(v.ok).toBe(true);
    expect(v.warnings.filter((w) => w.code === "EXTRA_SHEET_IGNORED").map((w) => w.sheet)).toEqual(["Instructions", "Lookup", "Notes"]);
  });
  it("shape-only: finds sheets by their columns when names don't match", () => {
    const v = loadFixture("shape-only");
    expect(v.ok).toBe(true);
    expect(v.input?.event.event_id).toBe("EV-05");
    expect(v.input?.guests).toHaveLength(4);
  });
  it("event-key-value: accepts event details laid out vertically", () => {
    const v = loadFixture("event-key-value");
    expect(v.ok).toBe(true);
    expect(v.input?.event).toMatchObject({ event_id: "EV-06", venue_capacity: 30, reminder_gap_minutes: 10, rsvp_window_minutes: 30 });
  });
  it("preserves roster order", () => {
    const v = loadFixture("valid-with-replies");
    expect(v.input?.guests.map((g) => g.guest_id)).toEqual(["G001", "G002", "G003", "G004", "G005", "G006", "G007", "G008"]);
    expect(v.input?.guests.map((g) => g.row_index)).toEqual([0, 1, 2, 3, 4, 5, 6, 7]);
  });
  it("reads the Replies sheet", () => {
    const v = loadFixture("valid-with-replies");
    expect(v.replies).toHaveLength(8);
    expect(v.replies[0]).toEqual({ guest_id: "G002", reply_text: "Count me in! Bringing my wife, she's vegetarian.", delay_minutes: 2 });
  });
});

describe("one test per error code", () => {
  const cases: [string, string, Record<string, unknown>?][] = [
    ["missing-guests-sheet", "MISSING_SHEET_GUESTS"],
    ["missing-event-sheet", "MISSING_SHEET_EVENT"],
    ["empty-guest-list", "EMPTY_GUEST_LIST"],
    ["guest-no-email", "GUEST_NO_EMAIL", { guest_id: "G002" }],
    ["guest-invalid-email", "GUEST_INVALID_EMAIL", { guest_id: "G001", value: "neha.example.com" }],
    ["guest-no-id", "GUEST_NO_ID", { row: 2 }],
    ["duplicate-ids", "DUPLICATE_GUEST_ID", { guest_id: "G001" }],
    ["no-host-email", "EVENT_NO_HOST_EMAIL"],
    ["bad-host-email", "EVENT_INVALID_HOST_EMAIL"],
    ["bad-capacity", "INVALID_CAPACITY"],
    ["zero-capacity", "INVALID_CAPACITY"],
    ["bad-window", "INVALID_RSVP_WINDOW"],
    ["bad-window", "INVALID_REMINDER_GAP"],
    ["no-event-id", "EVENT_NO_ID"],
    ["missing-column", "MISSING_COLUMN", { sheet: "Guests", column: "email" }],
  ];
  for (const [fixture, code, fields] of cases) {
    it(`${fixture} → ${code}`, () => {
      const v = loadFixture(fixture);
      expect(v.ok).toBe(false);
      expect(v.input).toBeNull();
      const hit = v.errors.find((e) => e.code === code && (!fields?.sheet || e.sheet === fields.sheet));
      expect(hit, JSON.stringify(v.errors)).toBeDefined();
      expect(hit?.message.length).toBeGreaterThan(10);
      if (fields) expect(hit).toMatchObject(fields);
    });
  }

  it("missing-column names every absent event column", () => {
    const v = loadFixture("missing-column");
    const ev = v.errors.filter((e) => e.code === "MISSING_COLUMN" && e.sheet === "Event").map((e) => e.column);
    expect(ev).toEqual(["reminder_gap_minutes", "rsvp_window_minutes"]);
  });

  it("multi-error: collects every problem in one pass", () => {
    const v = loadFixture("multi-error");
    expect(codes(v).sort()).toEqual(
      ["DUPLICATE_GUEST_ID", "EVENT_NO_HOST_EMAIL", "GUEST_INVALID_EMAIL", "GUEST_NO_EMAIL", "GUEST_NO_ID", "INVALID_CAPACITY"].sort(),
    );
    // Partial data survives for messages and subject prefixes.
    expect(v.partial_event.event_id).toBe("EV-01");
  });
});

describe("warnings (non-blocking)", () => {
  const sheet = (rows: unknown[][], name: string) => ({ name, rows, first_row: 1 });
  const guests = sheet(
    [
      ["guest_id", "name", "email", "vip"],
      ["G1", "A", "a@x.co", "y"],
      ["G2", "B", "a@x.co", ""],
      ["G3", "C", "c@x.co", ""],
    ],
    "Guests",
  );
  const ev = (cap: unknown, gap: unknown, win: unknown, extraRow = false) =>
    sheet(
      [
        ["event_id", "event_name", "venue_capacity", "host_email", "reminder_gap_minutes", "rsvp_window_minutes"],
        ["EV-1", "Dinner", cap, "h@x.co", gap, win],
        ...(extraRow ? [["EV-2", "Other", 5, "h@x.co", 5, 5]] : []),
      ],
      "Event",
    );

  it("EVENT_MULTIPLE_ROWS uses the first row", () => {
    const v = validate({ sheets: [guests, ev(60, 15, 45, true)] });
    expect(v.ok).toBe(true);
    expect(warningCodes(v)).toContain("EVENT_MULTIPLE_ROWS");
    expect(v.input?.event.event_id).toBe("EV-1");
  });
  it("REMINDER_GAP_EXCEEDS_WINDOW", () => {
    expect(warningCodes(validate({ sheets: [guests, ev(60, 60, 45)] }))).toContain("REMINDER_GAP_EXCEEDS_WINDOW");
  });
  it("CAPACITY_BELOW_GUEST_COUNT", () => {
    expect(warningCodes(validate({ sheets: [guests, ev(2, 15, 45)] }))).toContain("CAPACITY_BELOW_GUEST_COUNT");
  });
  it("DUPLICATE_GUEST_EMAIL", () => {
    expect(warningCodes(validate({ sheets: [guests, ev(60, 15, 45)] }))).toContain("DUPLICATE_GUEST_EMAIL");
  });
  it("gap 0 becomes 1 minute; decimals round up; capacity rounds down", () => {
    const v = validate({ sheets: [guests, ev(10.7, 0, 44.2)] });
    expect(v.input?.event).toMatchObject({ venue_capacity: 10, reminder_gap_minutes: 1, rsvp_window_minutes: 45 });
    expect(warningCodes(v)).toEqual(expect.arrayContaining(["REMINDER_GAP_ADJUSTED", "VALUE_ROUNDED"]));
  });
  it("WINDOW_EXCEEDS_TWO_HOURS", () => {
    expect(warningCodes(validate({ sheets: [guests, ev(60, 15, 180)] }))).toContain("WINDOW_EXCEEDS_TWO_HOURS");
  });
  it("missing vip column → everyone non-VIP with a warning", () => {
    const v = validate({ sheets: [sheet([["guest_id", "name", "email"], ["G1", "A", "a@x.co"]], "Guests"), ev(60, 15, 45)] });
    expect(v.ok).toBe(true);
    expect(v.input?.guests[0].vip).toBe(false);
    expect(v.warnings.find((w) => w.code === "MISSING_OPTIONAL_COLUMN")?.column).toBe("vip");
  });
  it("blank rows are skipped", () => {
    const v = validate({ sheets: [sheet([["guest_id", "email"], [], ["G1", "a@x.co"], [null, null], ["G2", "b@x.co"]], "Guests"), ev(60, 15, 45)] });
    expect(v.input?.guests.map((g) => g.guest_id)).toEqual(["G1", "G2"]);
  });
});
