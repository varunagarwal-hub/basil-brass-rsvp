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
