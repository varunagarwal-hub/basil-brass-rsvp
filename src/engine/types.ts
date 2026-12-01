// Core domain types for the pure engine. Times are epoch milliseconds, always passed in.

export type HeadcountMode = "plus_ones" | "total_seats";

export type GuestState =
  | "PENDING" //        invited (or about to be), awaiting reply
  | "CLARIFY_SENT" //   replied unclearly, clarification sent, awaiting
  | "CONFIRMED_YES" //  attending; plus_ones and dietary captured
  | "CONFIRMED_NO" //   declined
  | "OPTED_OUT" //      asked to be left alone
  | "UNCLEAR_FINAL"; // still unclear after clarification

export type OutputLabel = "ATTENDING" | "DECLINED" | "WAITLISTED" | "NO_REPLY";

export const DIETARY_TAGS = [
  "VEGETARIAN",
  "VEGAN",
  "JAIN",
  "GLUTEN_FREE",
  "NUT_ALLERGY",
  "DAIRY_FREE",
  "HALAL",
  "KOSHER",
  "OTHER",
] as const;
export type DietaryTag = (typeof DIETARY_TAGS)[number];

/** Canonical tag → number of people in the party with that requirement. */
export type DietaryCounts = Partial<Record<DietaryTag, number>>;

export type Intent = "ATTENDING" | "DECLINED" | "UNCLEAR" | "OPT_OUT";

/** Output of the classification stage. Persisted, then fed to the engine. */
export interface Classification {
  intent: Intent;
  /** null = the reply said nothing about companions. */
  plus_ones: number | null;
  /** null = the reply said nothing about dietary needs; {} = explicitly none. */
  dietary: DietaryCounts | null;
  /** Free-text dietary phrase(s) as written by the guest, for the dashboard. */
  dietary_raw: string | null;
  confidence: number;
  source: "gemini" | "fallback";
  /** Short human-readable reason, for the dashboard timeline. */
  reason?: string;
  /** When source is "fallback" but Gemini was tried: why it was not used. */
  fallback_reason?: string;
  /** Gemini model id, when Gemini decided. */
  model?: string;
  /** Which Gemini request shape the API accepted (see src/ai/gemini.ts). */
  request_variant?: string;
  /** What Gemini said when its answer was discarded (low confidence / safety rule). */
  gemini_intent?: Intent;
  gemini_confidence?: number;
}

// ---------------------------------------------------------------------------
// Input

export type Severity = "error" | "warning";

export interface Issue {
  code: string;
  severity: Severity;
  message: string;
  sheet?: string;
  column?: string;
  guest_id?: string;
  row?: number;
  value?: string;
}

export interface RawSheet {
  name: string;
  /** Rows as read, each cell a primitive. */
  rows: unknown[][];
  /** 1-based Excel row number of rows[0]. */
  first_row: number;
}

export interface RawWorkbook {
  sheets: RawSheet[];
}

export interface Guest {
  guest_id: string;
  name: string;
  /** As written in the file (trimmed). */
  email: string;
  /** Lowercased for comparison/routing. */
  email_lc: string;
  vip: boolean;
  /** 0-based position in the roster; preserves file order. */
  row_index: number;
}

export interface EventInfo {
  event_id: string;
  event_name: string;
  venue_capacity: number;
  host_email: string;
  reminder_gap_minutes: number;
  rsvp_window_minutes: number;
}

export interface ReplyRow {
  guest_id: string;
  reply_text: string;
  delay_minutes: number | null;
}

declare const validBrand: unique symbol;

/**
 * A roster that passed validation. The brand makes it impossible to construct outside
 * validate(), so code that sends guest email (which requires this type) cannot be reached
 * from an INVALID upload.
 */
export interface ValidInput {
  readonly [validBrand]: true;
  readonly event: EventInfo;
  readonly guests: readonly Guest[];
}

export interface ValidationResult {
  ok: boolean;
  /** Present only when ok. */
  input: ValidInput | null;
  /** Best-effort parse even when invalid, for messages and subject prefixes. */
  partial_event: Partial<EventInfo>;
  partial_guests: Guest[];
  replies: ReplyRow[];
  errors: Issue[];
  warnings: Issue[];
}

// ---------------------------------------------------------------------------
// Lifecycle

export interface GuestRun extends Guest {
  state: GuestState;
  plus_ones: number;
  dietary: DietaryCounts;
  dietary_raw: string | null;
  /** When the guest's current CONFIRMED_YES streak began; drives seating order. */
  confirmed_at: number | null;
  /** First reply of any kind. */
  first_reply_at: number | null;
  last_reply_at: number | null;
  /** Replies processed so far (drives got_reply dedupe keys). */
  reply_count: number;
  /** Has ever asked to be left alone. Sticky: never chased again, even after re-consent. */
  opted_out: boolean;
  /**
   * Set when the guest opts out; cleared only when they write back themselves. While set, no
   * email of any kind goes to them — a host override can count them but never contact them.
   */
  mail_suppressed?: boolean;
  reminders_sent: number;
  clarify_sent: boolean;
  invited_at: number | null;
  last_outbound_at: number | null;
}

export interface RunState {
  readonly event: EventInfo;
  readonly started_at: number;
  readonly closes_at: number;
  readonly guests: GuestRun[];
  closed: boolean;
}

export type OutboundKind =
  | "invite"
  | "reminder"
  | "clarify"
  | "got_reply"
  | "seat_confirm"
  | "waitlist"
  | "escalation"
  | "final"
  | "reject";

export const GUEST_KINDS: readonly OutboundKind[] = [
  "invite",
  "reminder",
  "clarify",
  "got_reply",
  "seat_confirm",
  "waitlist",
];

export interface Outbound {
  kind: OutboundKind;
  /** Guest this concerns (escalation: the VIP; final/reject: null). */
  guest_id: string | null;
  to: string;
  subject: string;
  /** Disambiguates repeats of the same kind: reminder number, got_reply counter. */
  seq: number;
  /** Dedupe key for the outbox: unique per run. */
  key: string;
}

export interface SeatDecision {
  guest_id: string;
  party: number;
  seated: boolean;
}

export interface GuestResult {
  guest_id: string;
  name: string;
  email: string;
  vip: boolean;
  state: GuestState;
  status: OutputLabel;
  plus_ones: number;
  total_seats: number;
  dietary: DietaryTag[];
  dietary_counts: DietaryCounts;
  reminders_sent: number;
  clarify_sent: boolean;
  confirmed_at: number | null;
}

export interface ReportResult {
  guests: GuestResult[];
  lines: string[];
  total_headcount: number;
  seated: number;
  waitlisted: number;
  /** Display label (spaces) → count, attending guests only, sorted. */
  dietary: Record<string, number>;
  report: string;
}
