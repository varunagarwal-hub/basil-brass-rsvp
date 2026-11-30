// RawWorkbook → ValidationResult. Tolerant about shape, strict about meaning.
// Collects every problem before returning; never stops at the first one.
import { EXPECTED_MAX_WINDOW_MINUTES, MAX_GUESTS } from "../config";
import { extractAddress, isValidEmail } from "./address";
import type { EventInfo, Guest, Issue, RawSheet, RawWorkbook, ReplyRow, ValidInput, ValidationResult } from "./types";

// ---------------------------------------------------------------------------
// Normalisation

/** "Guest ID" ≡ "guest_id" ≡ "GUEST-ID" ≡ "guestid". */
export function normKey(v: unknown): string {
  return cellText(v).toLowerCase().replace(/[^a-z0-9]/g, "");
}

export function cellText(v: unknown): string {
  if (v === null || v === undefined) return "";
  if (v instanceof Date) return isNaN(v.getTime()) ? "" : v.toISOString();
  if (typeof v === "number") return Number.isFinite(v) ? String(v) : "";
  if (typeof v === "boolean") return v ? "TRUE" : "FALSE";
  return String(v).replace(/ /g, " ").trim();
}

function isBlankRow(row: unknown[] | undefined): boolean {
  return !row || row.every((c) => cellText(c) === "");
}

const VIP_TRUE = new Set(["yes", "y", "true", "1", "✓", "✔", "☑", "vip", "x"]);

export function parseVip(v: unknown): boolean {
  if (v === true) return true;
  if (typeof v === "number") return v === 1;
  return VIP_TRUE.has(cellText(v).toLowerCase());
}

/** "60" → 60, " 60 seats" → 60, "1,000" → 1000, 60 → 60. NaN when not numeric. */
export function coerceNumber(v: unknown): number {
  if (typeof v === "number") return Number.isFinite(v) ? v : NaN;
  if (typeof v === "boolean" || v instanceof Date) return NaN;
  const s = cellText(v).replace(/,/g, "");
  const m = s.match(/^[+-]?\d+(?:\.\d+)?/);
  return m ? Number(m[0]) : NaN;
}

// ---------------------------------------------------------------------------
// Column dictionaries (normalised keys)

type GuestField = "guest_id" | "name" | "email" | "vip";
type EventField = keyof EventInfo;

const GUEST_ALIASES: Record<GuestField, string[]> = {
  guest_id: ["guestid", "id", "guestno", "guestnumber", "guestcode", "guestref", "invitee id", "inviteeid", "attendeeid"],
  name: ["name", "guestname", "fullname", "guest", "inviteename", "attendeename"],
  email: ["email", "emailaddress", "emailid", "mail", "guestemail", "e-mail", "emailaddr"],
  vip: ["vip", "isvip", "vipstatus", "vipguest", "vipflag"],
};

const EVENT_ALIASES: Record<EventField, string[]> = {
  event_id: ["eventid", "eventcode", "eventref", "id"],
  event_name: ["eventname", "name", "eventtitle", "title", "event"],
  venue_capacity: ["venuecapacity", "capacity", "maxcapacity", "seats", "venueseats", "maxguests"],
  host_email: ["hostemail", "host", "hostemailaddress", "hostmail", "reportto", "reportemail", "organiseremail", "organizeremail"],
  reminder_gap_minutes: ["remindergapminutes", "remindergap", "remindergapmins", "reminderminutes", "reminderafterminutes", "reminderintervalminutes", "reminderinterval"],
  rsvp_window_minutes: ["rsvpwindowminutes", "rsvpwindow", "rsvpwindowmins", "windowminutes", "rsvpminutes", "rsvpdeadlineminutes", "windowclosesminutes"],
};

const REPLY_ALIASES = {
  guest_id: ["guestid", "id", "guest"],
  reply_text: ["replytext", "reply", "text", "message", "response", "body", "replybody"],
  delay_minutes: ["delayminutes", "delay", "minutes", "atminutes", "replyafterminutes", "time", "tminutes"],
};

function normAliases<T extends string>(table: Record<T, string[]>): Record<T, string[]> {
  const out = {} as Record<T, string[]>;
  for (const k of Object.keys(table) as T[]) out[k] = table[k].map((a) => a.replace(/[^a-z0-9]/g, ""));
  return out;
}
const G = normAliases(GUEST_ALIASES);
const E = normAliases(EVENT_ALIASES);
const R = normAliases(REPLY_ALIASES);

/** Map each field to a column index, preferring the earliest alias in each list. */
function mapColumns<T extends string>(headerRow: unknown[], table: Record<T, string[]>): Partial<Record<T, number>> {
  const keys = headerRow.map(normKey);
  const out: Partial<Record<T, number>> = {};
  const used = new Set<number>();
  // Exact field names first, then aliases in priority order.
  for (const field of Object.keys(table) as T[]) {
    for (const alias of table[field]) {
      const idx = keys.findIndex((k, i) => k === alias && !used.has(i));
      if (idx >= 0) {
        out[field] = idx;
        used.add(idx);
        break;
      }
    }
  }
  return out;
}

interface HeaderHit<T extends string> {
  headerIndex: number;
  columns: Partial<Record<T, number>>;
  score: number;
}

/** Find the header row within the first 10 rows (tolerates title rows above the table). */
function findHeader<T extends string>(sheet: RawSheet, table: Record<T, string[]>, required: NoInfer<T>[]): HeaderHit<T> | null {
  let best: HeaderHit<T> | null = null;
  const limit = Math.min(sheet.rows.length, 10);
  for (let i = 0; i < limit; i++) {
    const row = sheet.rows[i];
    if (isBlankRow(row)) continue;
    const columns = mapColumns(row, table);
    const score = Object.keys(columns).length + required.filter((f) => columns[f] !== undefined).length;
    if (score > 0 && (!best || score > best.score)) best = { headerIndex: i, columns, score };
  }
  return best;
}

// ---------------------------------------------------------------------------
// Sheet identification

function nameScore(name: string, kind: "guests" | "event" | "replies"): number {
  const n = normKey(name);
  if (kind === "guests") {
    if (n === "guests" || n === "guest") return 3;
    if (n.includes("guest") || n.includes("roster") || n.includes("invitee") || n.includes("attendee")) return 2;
    return 0;
  }
  if (kind === "event") {
    if (n === "event" || n === "events") return 3;
    if (n.includes("event") || n === "details" || n === "eventdetails" || n === "settings" || n === "config") return 2;
    return 0;
  }
  if (n === "replies" || n === "reply") return 3;
  if (n.includes("repl") || n.includes("responses")) return 2;
  return 0;
}

function looksLikeGuestSheet(sheet: RawSheet): boolean {
  const h = findHeader(sheet, G, ["guest_id", "email"]);
  return !!h && h.columns.email !== undefined && (h.columns.guest_id !== undefined || h.columns.name !== undefined);
}

function looksLikeEventSheet(sheet: RawSheet): boolean {
  const h = findHeader(sheet, E, ["event_id", "host_email", "venue_capacity"]);
  if (h && (h.columns.host_email !== undefined || h.columns.venue_capacity !== undefined || h.columns.rsvp_window_minutes !== undefined)) {
    return true;
  }
  return keyValueEvent(sheet) !== null;
}

function looksLikeReplySheet(sheet: RawSheet): boolean {
  const h = findHeader(sheet, R, ["guest_id", "reply_text"]);
  return !!h && h.columns.guest_id !== undefined && h.columns.reply_text !== undefined;
}

function pickSheet(
  wb: RawWorkbook,
  kind: "guests" | "event" | "replies",
  taken: Set<string>,
  shapeTest: (s: RawSheet) => boolean,
): RawSheet | null {
  const candidates = wb.sheets.filter((s) => !taken.has(s.name));
  // Best name match whose shape also fits; then best name match; then any shape match.
  const byName = candidates
    .map((s) => ({ s, score: nameScore(s.name, kind) }))
    .filter((x) => x.score > 0)
    .sort((a, b) => b.score - a.score);
  const namedAndShaped = byName.find((x) => shapeTest(x.s));
  if (namedAndShaped) return namedAndShaped.s;
  const shaped = candidates.find(shapeTest);
  if (shaped) return shaped;
  // A sheet named like the target but with the wrong shape is still "the" sheet:
  // we report its missing columns rather than claiming the sheet is absent.
  if (byName.length > 0 && byName[0].score >= 2 && kind !== "replies") return byName[0].s;
  return null;
}

/**
 * Event details laid out vertically (field name in column A, value in column B).
 * Returns a header row + one data row equivalent, or null.
 */
function keyValueEvent(sheet: RawSheet): { header: unknown[]; data: unknown[] } | null {
  const header: unknown[] = [];
  const data: unknown[] = [];
  const known = new Set(Object.values(E).flat());
  let hits = 0;
  for (const row of sheet.rows.slice(0, 30)) {
    if (isBlankRow(row)) continue;
    const k = normKey(row[0]);
    if (known.has(k) && row.length >= 2) {
      header.push(row[0]);
      data.push(row[1]);
      hits++;
    }
  }
  return hits >= 3 ? { header, data } : null;
}

// ---------------------------------------------------------------------------
// Main

export function validate(wb: RawWorkbook): ValidationResult {
  const errors: Issue[] = [];
  const warnings: Issue[] = [];
  const err = (i: Omit<Issue, "severity">) => errors.push({ ...i, severity: "error" });
  const warn = (i: Omit<Issue, "severity">) => warnings.push({ ...i, severity: "warning" });

  const taken = new Set<string>();
  const guestSheet = pickSheet(wb, "guests", taken, looksLikeGuestSheet);
  if (guestSheet) taken.add(guestSheet.name);
  const eventSheet = pickSheet(wb, "event", taken, looksLikeEventSheet);
  if (eventSheet) taken.add(eventSheet.name);
  const replySheet = pickSheet(wb, "replies", taken, looksLikeReplySheet);
  if (replySheet) taken.add(replySheet.name);

  if (!guestSheet) {
    err({ code: "MISSING_SHEET_GUESTS", message: "The workbook has no guest list sheet (expected a sheet named \"Guests\" with guest_id, name, email and vip columns)." });
  }
  if (!eventSheet) {
    err({ code: "MISSING_SHEET_EVENT", message: "The workbook has no event sheet (expected a sheet named \"Event\" with event_id, event_name, venue_capacity, host_email, reminder_gap_minutes and rsvp_window_minutes)." });
  }
  for (const s of wb.sheets) {
    if (!taken.has(s.name)) warn({ code: "EXTRA_SHEET_IGNORED", sheet: s.name, message: `Sheet "${s.name}" was not recognised and has been ignored.` });
  }

  // ----- Event -------------------------------------------------------------
  const partial_event: Partial<EventInfo> = {};
  let event: EventInfo | null = null;
  if (eventSheet) event = readEvent(eventSheet, partial_event, err, warn);

  // ----- Guests ------------------------------------------------------------
  const partial_guests: Guest[] = [];
  if (guestSheet) readGuests(guestSheet, partial_guests, err, warn);

  // ----- Replies (optional, direct mode) -----------------------------------
  const replies: ReplyRow[] = replySheet ? readReplies(replySheet, partial_guests, warn) : [];

  // ----- Cross-sheet warnings ------------------------------------------------
  if (event && partial_guests.length > 0 && event.venue_capacity < partial_guests.length) {
    warn({
      code: "CAPACITY_BELOW_GUEST_COUNT",
      message: `Venue capacity (${event.venue_capacity}) is below the number of guests invited (${partial_guests.length}); some guests will be waitlisted if they all accept.`,
    });
  }

  const ok = errors.length === 0 && event !== null && partial_guests.length > 0;
  const input = ok ? brand(event as EventInfo, partial_guests) : null;
  return { ok, input, partial_event, partial_guests, replies, errors, warnings };
}

function brand(event: EventInfo, guests: Guest[]): ValidInput {
  return Object.freeze({ event: Object.freeze({ ...event }), guests: Object.freeze(guests.map((g) => Object.freeze({ ...g }))) }) as unknown as ValidInput;
}

type Push = (i: Omit<Issue, "severity">) => void;

function readEvent(sheet: RawSheet, partial: Partial<EventInfo>, err: Push, warn: Push): EventInfo | null {
  const required: EventField[] = ["event_id", "host_email", "venue_capacity", "reminder_gap_minutes", "rsvp_window_minutes"];
  let header: unknown[];
  let dataRows: { row: unknown[]; excelRow: number }[];

  const hit = findHeader(sheet, E, required);
  const kv = keyValueEvent(sheet);
  if ((!hit || hit.score < 4) && kv) {
    header = kv.header;
    dataRows = [{ row: kv.data, excelRow: sheet.first_row }];
  } else if (hit) {
    header = sheet.rows[hit.headerIndex];
    dataRows = sheet.rows
      .map((row, i) => ({ row, excelRow: sheet.first_row + i }))
      .slice(hit.headerIndex + 1)
      .filter((r) => !isBlankRow(r.row));
  } else {
    for (const c of required) {
      err({ code: "MISSING_COLUMN", sheet: sheet.name, column: c, message: `The "${sheet.name}" sheet is missing the "${c}" column.` });
    }
    return null;
  }

  const cols = mapColumns(header, E);
  let missingRequired = false;
  for (const c of required) {
    if (cols[c] === undefined) {
      missingRequired = true;
      err({ code: "MISSING_COLUMN", sheet: sheet.name, column: c, message: `The "${sheet.name}" sheet is missing the "${c}" column.` });
    }
  }
  if (cols.event_name === undefined) {
    warn({ code: "MISSING_OPTIONAL_COLUMN", sheet: sheet.name, column: "event_name", message: `The "${sheet.name}" sheet has no "event_name" column; the event ID will be used as its name.` });
  }

  if (dataRows.length === 0) {
    err({ code: "EMPTY_EVENT_SHEET", sheet: sheet.name, message: `The "${sheet.name}" sheet has headers but no event row.` });
    return null;
  }
  if (dataRows.length > 1) {
    warn({ code: "EVENT_MULTIPLE_ROWS", sheet: sheet.name, message: `The "${sheet.name}" sheet has ${dataRows.length} rows; only the first (row ${dataRows[0].excelRow}) is used.` });
  }
  const row = dataRows[0].row;
  const get = (f: EventField) => (cols[f] === undefined ? undefined : row[cols[f] as number]);

  let bad = missingRequired;

  const event_id = cellText(get("event_id"));
  if (cols.event_id !== undefined) {
    if (!event_id) {
      bad = true;
      err({ code: "EVENT_NO_ID", sheet: sheet.name, column: "event_id", message: "The event has no event_id." });
    } else partial.event_id = event_id;
  }
  const event_name = cellText(get("event_name")) || event_id;
  if (event_name) partial.event_name = event_name;

  const hostRaw = cellText(get("host_email"));
  if (cols.host_email !== undefined) {
    if (!hostRaw) {
      bad = true;
      err({ code: "EVENT_NO_HOST_EMAIL", sheet: sheet.name, column: "host_email", message: "The event has no host_email, so there is nobody to send the report to." });
    } else {
      const host = extractAddress(hostRaw);
      if (!isValidEmail(host)) {
        bad = true;
        err({ code: "EVENT_INVALID_HOST_EMAIL", sheet: sheet.name, column: "host_email", value: hostRaw, message: `The host_email "${hostRaw}" is not a valid email address.` });
      } else partial.host_email = host;
    }
  }

  // Capacity: positive; decimals rounded down (half a seat does not exist).
  if (cols.venue_capacity !== undefined) {
    const raw = get("venue_capacity");
    const n = coerceNumber(raw);
    if (!Number.isFinite(n) || n <= 0 || Math.floor(n) <= 0) {
      bad = true;
      err({ code: "INVALID_CAPACITY", sheet: sheet.name, column: "venue_capacity", value: cellText(raw), message: `venue_capacity must be a whole number above zero (got "${cellText(raw) || "blank"}").` });
    } else {
      partial.venue_capacity = Math.floor(n);
      if (!Number.isInteger(n)) warn({ code: "VALUE_ROUNDED", column: "venue_capacity", value: cellText(raw), message: `venue_capacity ${n} was rounded down to ${Math.floor(n)}.` });
    }
  }

  // Reminder gap: ≥ 0; 0 treated as 1 minute; decimals rounded up.
  if (cols.reminder_gap_minutes !== undefined) {
    const raw = get("reminder_gap_minutes");
    const n = coerceNumber(raw);
    if (!Number.isFinite(n) || n < 0) {
      bad = true;
      err({ code: "INVALID_REMINDER_GAP", sheet: sheet.name, column: "reminder_gap_minutes", value: cellText(raw), message: `reminder_gap_minutes must be a number of minutes, zero or more (got "${cellText(raw) || "blank"}").` });
    } else {
      let gap = Math.ceil(n);
      if (gap !== n) warn({ code: "VALUE_ROUNDED", column: "reminder_gap_minutes", value: cellText(raw), message: `reminder_gap_minutes ${n} was rounded up to ${gap}.` });
      if (gap === 0) {
        gap = 1;
        warn({ code: "REMINDER_GAP_ADJUSTED", column: "reminder_gap_minutes", message: "reminder_gap_minutes of 0 was treated as 1 minute." });
      }
      partial.reminder_gap_minutes = gap;
    }
  }

  // RSVP window: > 0; decimals rounded up.
  if (cols.rsvp_window_minutes !== undefined) {
    const raw = get("rsvp_window_minutes");
    const n = coerceNumber(raw);
    if (!Number.isFinite(n) || n <= 0) {
      bad = true;
      err({ code: "INVALID_RSVP_WINDOW", sheet: sheet.name, column: "rsvp_window_minutes", value: cellText(raw), message: `rsvp_window_minutes must be a number of minutes above zero (got "${cellText(raw) || "blank"}").` });
    } else {
      const w = Math.ceil(n);
      if (w !== n) warn({ code: "VALUE_ROUNDED", column: "rsvp_window_minutes", value: cellText(raw), message: `rsvp_window_minutes ${n} was rounded up to ${w}.` });
      partial.rsvp_window_minutes = w;
      if (w > EXPECTED_MAX_WINDOW_MINUTES) {
        warn({ code: "WINDOW_EXCEEDS_TWO_HOURS", column: "rsvp_window_minutes", message: `The RSVP window is ${w} minutes; the brief expects the window to close within ${EXPECTED_MAX_WINDOW_MINUTES} minutes of upload.` });
      }
    }
  }

  if (partial.reminder_gap_minutes !== undefined && partial.rsvp_window_minutes !== undefined && partial.reminder_gap_minutes >= partial.rsvp_window_minutes) {
    warn({ code: "REMINDER_GAP_EXCEEDS_WINDOW", message: `The reminder gap (${partial.reminder_gap_minutes} min) is not shorter than the RSVP window (${partial.rsvp_window_minutes} min), so no reminder can ever be sent.` });
  }

  if (bad) return null;
  return {
    event_id: partial.event_id as string,
    event_name: partial.event_name as string,
    venue_capacity: partial.venue_capacity as number,
    host_email: partial.host_email as string,
    reminder_gap_minutes: partial.reminder_gap_minutes as number,
    rsvp_window_minutes: partial.rsvp_window_minutes as number,
  };
}

function readGuests(sheet: RawSheet, out: Guest[], err: Push, warn: Push): void {
  const hit = findHeader(sheet, G, ["guest_id", "email"]);
  if (!hit) {
    err({ code: "MISSING_COLUMN", sheet: sheet.name, column: "guest_id", message: `The "${sheet.name}" sheet is missing the "guest_id" column.` });
    err({ code: "MISSING_COLUMN", sheet: sheet.name, column: "email", message: `The "${sheet.name}" sheet is missing the "email" column.` });
    return;
  }
  const cols = hit.columns;
  let structural = false;
  for (const c of ["guest_id", "email"] as const) {
    if (cols[c] === undefined) {
      structural = true;
      err({ code: "MISSING_COLUMN", sheet: sheet.name, column: c, message: `The "${sheet.name}" sheet is missing the "${c}" column.` });
    }
  }
  if (cols.name === undefined) warn({ code: "MISSING_OPTIONAL_COLUMN", sheet: sheet.name, column: "name", message: `The "${sheet.name}" sheet has no "name" column; guests will be addressed generically.` });
  if (cols.vip === undefined) warn({ code: "MISSING_OPTIONAL_COLUMN", sheet: sheet.name, column: "vip", message: `The "${sheet.name}" sheet has no "vip" column; nobody is treated as a VIP.` });

  const data = sheet.rows
    .map((row, i) => ({ row, excelRow: sheet.first_row + i }))
    .slice(hit.headerIndex + 1)
    .filter((r) => !isBlankRow(r.row));

  if (data.length === 0) {
    err({ code: "EMPTY_GUEST_LIST", sheet: sheet.name, message: `The "${sheet.name}" sheet has headers but no guests.` });
    return;
  }
  if (structural) return;
  if (data.length > MAX_GUESTS) {
    err({ code: "TOO_MANY_GUESTS", sheet: sheet.name, message: `The guest list has ${data.length} guests; the limit is ${MAX_GUESTS}.` });
    return;
  }

  const seenIds = new Map<string, number>();
  const seenEmails = new Map<string, string>();
  const reportedDupes = new Set<string>();
  for (const { row, excelRow } of data) {
    const guest_id = cellText(row[cols.guest_id as number]);
    const name = cols.name === undefined ? "" : cellText(row[cols.name]);
    const emailRaw = cellText(row[cols.email as number]);
    const vip = cols.vip === undefined ? false : parseVip(row[cols.vip]);

    if (!guest_id) {
      err({ code: "GUEST_NO_ID", sheet: sheet.name, row: excelRow, message: `Row ${excelRow} of "${sheet.name}" has no guest_id${name ? ` (guest "${name}")` : ""}.` });
      continue;
    }
    const idKey = guest_id.toLowerCase();
    if (seenIds.has(idKey)) {
      if (!reportedDupes.has(idKey)) {
        reportedDupes.add(idKey);
        err({ code: "DUPLICATE_GUEST_ID", sheet: sheet.name, guest_id, row: excelRow, message: `guest_id ${guest_id} appears more than once (rows ${seenIds.get(idKey)} and ${excelRow}).` });
      }
      continue;
    }
    seenIds.set(idKey, excelRow);

    if (!emailRaw) {
      err({ code: "GUEST_NO_EMAIL", sheet: sheet.name, guest_id, row: excelRow, message: `Guest ${guest_id}${name ? ` (${name})` : ""} has no email address.` });
      continue;
    }
    const email = extractAddress(emailRaw);
    if (!isValidEmail(email)) {
      err({ code: "GUEST_INVALID_EMAIL", sheet: sheet.name, guest_id, row: excelRow, value: emailRaw, message: `Guest ${guest_id} has an invalid email address: "${emailRaw}".` });
      continue;
    }
    const email_lc = email.toLowerCase();
    if (seenEmails.has(email_lc)) {
      warn({ code: "DUPLICATE_GUEST_EMAIL", guest_id, message: `Guest ${guest_id} shares the email ${email} with ${seenEmails.get(email_lc)}; replies from it are matched by reply link only.` });
    } else seenEmails.set(email_lc, guest_id);

    out.push({ guest_id, name, email, email_lc, vip, row_index: out.length });
  }
}

function readReplies(sheet: RawSheet, guests: Guest[], warn: Push): ReplyRow[] {
  const hit = findHeader(sheet, R, ["guest_id", "reply_text"]);
  if (!hit || hit.columns.guest_id === undefined || hit.columns.reply_text === undefined) return [];
  const ids = new Map(guests.map((g) => [g.guest_id.toLowerCase(), g.guest_id]));
  const out: ReplyRow[] = [];
  sheet.rows.slice(hit.headerIndex + 1).forEach((row, i) => {
    if (isBlankRow(row)) return;
    const rawId = cellText(row[hit.columns.guest_id as number]);
    const canonical = ids.get(rawId.toLowerCase());
    if (!canonical) {
      warn({ code: "REPLY_UNKNOWN_GUEST", sheet: sheet.name, row: sheet.first_row + hit.headerIndex + 1 + i, value: rawId, message: `A reply references unknown guest "${rawId}" and was ignored.` });
      return;
    }
    const delayCol = hit.columns.delay_minutes;
    const d = delayCol === undefined ? NaN : coerceNumber(row[delayCol]);
    out.push({
      guest_id: canonical,
      reply_text: cellText(row[hit.columns.reply_text as number]),
      delay_minutes: Number.isFinite(d) && d >= 0 ? d : null,
    });
  });
  return out;
}
