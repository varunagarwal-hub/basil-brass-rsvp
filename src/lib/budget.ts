// Send budget: decides, at queue time, which real guest emails exceed the budget and are
// recorded as "throttled" instead of sent. Pure, so it is unit-tested directly.
import { SEND_BUDGET } from "@/config";
import type { OutboxInsert } from "@/db/queries";

const GUEST_KINDS = new Set(["invite", "reminder", "clarify", "got_reply", "seat_confirm", "waitlist"]);

export interface BudgetUse {
  clientHour: number;
  clientDay: number;
  globalDay: number;
}

export function remaining(used: BudgetUse, budget = SEND_BUDGET): number {
  return Math.max(0, Math.min(budget.perClientPerHour - used.clientHour, budget.perClientPerDay - used.clientDay, budget.globalPerDay - used.globalDay));
}

/** Returns new rows with pending guest emails beyond the budget marked throttled. */
export function applySendBudget(rows: OutboxInsert[], used: BudgetUse, budget = SEND_BUDGET): { rows: OutboxInsert[]; throttled: number } {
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
