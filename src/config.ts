// Global, side-effect-free configuration constants.

/**
 * The brief's `G001 | ATTENDING | 2` is ambiguous: the number may be the plus-ones a
 * guest brings, or the total seats their party takes. Default is plus-ones (see README,
 * "Design decisions"). Flipping this changes only the per-line number, never
 * TOTAL HEADCOUNT.
 */
export const HEADCOUNT_FIELD_MODE: "plus_ones" | "total_seats" = "plus_ones";

/** Maximum reminders per guest, ever. */
export const MAX_REMINDERS = 2;

/** Upload size limit in bytes. */
export const MAX_FILE_BYTES = 5 * 1024 * 1024;

/** Brief: the owner expects the window to close within two hours of upload. */
export const EXPECTED_MAX_WINDOW_MINUTES = 120;

/** Hard cap on outbound emails for a single run (guards quota and abuse). */
export const MAX_SENDS_PER_RUN = 600;

/**
 * Send budget. Uploads are never refused: a valid file always gets a run and a 200 with the
 * correct report. What is throttled is real *sending* to guests — emails beyond the budget
 * are recorded as "throttled" (like reserved-domain simulation) instead of being sent.
 * Host emails (final report, escalations, rejections) are never throttled.
 */
export const SEND_BUDGET = {
  perClientPerHour: 60,
  perClientPerDay: 300,
  /** Safety margin under Gmail's ~500/day account limit, across all clients. */
  globalPerDay: 450,
};

/** Hard cap on guest rows accepted from a single file. */
export const MAX_GUESTS = 500;

/** Plus-ones are clamped to this range. */
export const MAX_PLUS_ONES = 20;
