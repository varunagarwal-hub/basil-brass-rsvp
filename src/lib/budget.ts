// Send budget: decides, at queue time, which real guest emails exceed the budget and are
// recorded as "throttled" instead of sent. Limits come from env vars:
//   SEND_BUDGET_PER_CLIENT_HOUR (default 200)
//   SEND_BUDGET_PER_CLIENT_DAY  (default 400)
//   SEND_BUDGET_GLOBAL_DAY      (default 450, never above 480 — Gmail allows ~500/day)
import { SEND_BUDGET_DEFAULTS, SEND_BUDGET_GLOBAL_CEILING } from "@/config";
import type { OutboxInsert } from "@/db/queries";

const GUEST_KINDS = new Set(["invite", "reminder", "clarify", "got_reply", "seat_confirm", "waitlist"]);

export interface Budget {
  perClientPerHour: number;
  perClientPerDay: number;
  globalPerDay: number;
}

function envInt(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw.trim() === "") return fallback;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : fallback;
}

export function sendBudget(): Budget {
  return {
    perClientPerHour: envInt("SEND_BUDGET_PER_CLIENT_HOUR", SEND_BUDGET_DEFAULTS.perClientPerHour),
    perClientPerDay: envInt("SEND_BUDGET_PER_CLIENT_DAY", SEND_BUDGET_DEFAULTS.perClientPerDay),
    globalPerDay: Math.min(SEND_BUDGET_GLOBAL_CEILING, envInt("SEND_BUDGET_GLOBAL_DAY", SEND_BUDGET_DEFAULTS.globalPerDay)),
  };
}

export interface BudgetUse {
  clientHour: number;
  clientDay: number;
  globalDay: number;
}

export function remaining(used: BudgetUse, budget: Budget = sendBudget()): number {
  return Math.max(0, Math.min(budget.perClientPerHour - used.clientHour, budget.perClientPerDay - used.clientDay, budget.globalPerDay - used.globalDay));
}

/** Returns new rows with pending guest emails beyond the budget marked throttled. */
export function applySendBudget(rows: OutboxInsert[], used: BudgetUse, budget: Budget = sendBudget()): { rows: OutboxInsert[]; throttled: number } {
  let left = remaining(used, budget);
  let throttled = 0;
  const out = rows.map((r) => {
    if (r.status !== "pending" || !GUEST_KINDS.has(r.kind)) return r;
    if (left > 0) {
      left -= 1;
      return r;
    }
    throttled += 1;
    return { ...r, status: "throttled" as const, simulated_reason: "send_budget" };
  });
  return { rows: out, throttled };
}
