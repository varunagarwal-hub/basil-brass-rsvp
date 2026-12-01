// Seat allocation. VIPs first, then reply order (time of entering CONFIRMED_YES), then
// guest_id for determinism. Parties are atomic. First-fit: a party that does not fit is
// waitlisted and allocation continues, so a later smaller party can still be seated.
import type { SeatDecision } from "./types";

export interface SeatRequest {
  guest_id: string;
  vip: boolean;
  confirmed_at: number;
  /** 1 + plus_ones */
  party: number;
}

/** Plain code-unit comparison: locale-independent, so identical everywhere. */
function cmpStr(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

export function seatingOrder(a: SeatRequest, b: SeatRequest): number {
  if (a.vip !== b.vip) return a.vip ? -1 : 1;
  if (a.confirmed_at !== b.confirmed_at) return a.confirmed_at - b.confirmed_at;
  return cmpStr(a.guest_id, b.guest_id);
}

export interface SeatExplanation {
  guest_id: string;
  /** 1-based position in the seating queue. */
  position: number;
  queue_length: number;
  vip: boolean;
  confirmed_at: number;
  party: number;
  seats_before: number;
  seats_after: number;
  capacity: number;
  seated: boolean;
  /** Human-readable verdict, e.g. "Seated: #2 in queue (VIP), party of 2, seats 1→3 of 6". */
  why: string;
}

/** The allocator's reasoning, step by step. Same order and arithmetic as allocate(). */
export function explainAllocation(requests: readonly SeatRequest[], capacity: number): SeatExplanation[] {
  const queue = [...requests].sort(seatingOrder);
  let seated = 0;
  return queue.map((r, i) => {
    const party = Math.max(1, Math.floor(r.party));
    const fits = seated + party <= capacity;
    const before = seated;
    if (fits) seated += party;
    const rank = `#${i + 1} of ${queue.length} in the queue${r.vip ? " (VIP — VIPs are seated first)" : " (after VIPs, by time of confirmation)"}`;
    const why = fits
      ? `Seated: ${rank}; party of ${party} took seats ${before + 1}–${before + party} of ${capacity}.`
      : `Waitlisted: ${rank}; party of ${party} needed ${party} seat${party === 1 ? "" : "s"} but only ${capacity - before} of ${capacity} were left. Parties are never split; later, smaller parties may still fit.`;
    return { guest_id: r.guest_id, position: i + 1, queue_length: queue.length, vip: r.vip, confirmed_at: r.confirmed_at, party, seats_before: before, seats_after: seated, capacity, seated: fits, why };
  });
}

export function allocate(requests: readonly SeatRequest[], capacity: number): SeatDecision[] {
  const queue = [...requests].sort(seatingOrder);
  let seated = 0;
  const out: SeatDecision[] = [];
  for (const r of queue) {
    const party = Math.max(1, Math.floor(r.party));
    if (seated + party <= capacity) {
      seated += party;
      out.push({ guest_id: r.guest_id, party, seated: true });
    } else {
      out.push({ guest_id: r.guest_id, party, seated: false });
    }
  }
  return out;
}
