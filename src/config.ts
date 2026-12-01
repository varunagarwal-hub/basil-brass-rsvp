// Global, side-effect-free configuration constants.

/**
 * The brief's `G001 | ATTENDING | 2` never defines the number. It is read as the seats the
 * guest's party takes (guest + plus-ones): the case study's canonical reply is "will bring my
 * wife" (two seats), the email is a headcount, and "ATTENDING | 0" for a guest coming alone
 * would read as nobody attending. Non-attending lines are 0. TOTAL HEADCOUNT is the same in
 * both modes (the sum of the per-line numbers here). To report plus-ones instead, set
 * "plus_ones" — see README, "Design decisions".
 */
export const HEADCOUNT_FIELD_MODE: "plus_ones" | "total_seats" = "total_seats";

/** Maximum reminders per guest, ever. */
export const MAX_REMINDERS = 2;

/** Upload size limit in bytes. */
export const MAX_FILE_BYTES = 5 * 1024 * 1024;

/** Brief: the owner expects the window to close within two hours of upload. */
export const EXPECTED_MAX_WINDOW_MINUTES = 120;

/** Hard cap on outbound emails for a single run (guards quota and abuse). */
export const MAX_SENDS_PER_RUN = 600;

/**
 * Send-budget defaults. The live values come from env vars (see src/lib/budget.ts) so the
 * engine's config stays free of environment reads. Uploads are never refused; only real
 * guest sending beyond the budget is recorded as "throttled". Host emails never are.
 */
export const SEND_BUDGET_DEFAULTS = {
  perClientPerHour: 200,
  perClientPerDay: 400,
  /** Hard ceiling under Gmail's ~500/day account limit, across all clients. */
  globalPerDay: 450,
};

/** The global cap can never be configured above this (Gmail's limit is ~500/day). */
export const SEND_BUDGET_GLOBAL_CEILING = 480;

/** Hard cap on guest rows accepted from a single file. */
export const MAX_GUESTS = 500;

/** Plus-ones are clamped to this range. */
export const MAX_PLUS_ONES = 20;
