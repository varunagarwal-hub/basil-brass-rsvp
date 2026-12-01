import { describe, expect, it } from "vitest";
import { allocate, explainAllocation, type SeatRequest } from "@/engine/allocate";

const r = (guest_id: string, party: number, confirmed_at: number, vip = false): SeatRequest => ({ guest_id, party, confirmed_at, vip });
const seated = (d: ReturnType<typeof allocate>) => d.filter((x) => x.seated).map((x) => x.guest_id);
const used = (d: ReturnType<typeof allocate>) => d.filter((x) => x.seated).reduce((s, x) => s + x.party, 0);

describe("allocate", () => {
  it("zero confirmations → nobody seated", () => {
    expect(allocate([], 10)).toEqual([]);
  });

  it("exact capacity fit", () => {
    const d = allocate([r("A", 2, 1), r("B", 3, 2), r("C", 5, 3)], 10);
    expect(seated(d)).toEqual(["A", "B", "C"]);
    expect(used(d)).toBe(10);
  });

  it("a party straddling the boundary is waitlisted whole (atomic parties)", () => {
    const d = allocate([r("A", 4, 1), r("B", 2, 2)], 5);
    expect(d).toEqual([
      { guest_id: "A", party: 4, seated: true },
      { guest_id: "B", party: 2, seated: false },
    ]);
  });

  it("VIPs outrank earlier non-VIP replies", () => {
    const d = allocate([r("EARLY", 2, 1), r("VIP", 2, 99, true)], 2);
    expect(seated(d)).toEqual(["VIP"]);
  });

  it("first-fit: skips a party that doesn't fit and keeps going", () => {
    const d = allocate([r("A", 3, 1), r("B", 4, 2), r("C", 2, 3), r("D", 1, 4)], 6);
    expect(seated(d)).toEqual(["A", "C", "D"]);
    expect(d.find((x) => x.guest_id === "B")?.seated).toBe(false);
    expect(used(d)).toBe(6);
  });

  it("capacity of 1", () => {
    const d = allocate([r("A", 2, 1), r("B", 1, 2), r("C", 1, 3)], 1);
    expect(seated(d)).toEqual(["B"]);
  });

  it("all-VIP overflow falls back to reply order", () => {
    const d = allocate([r("V3", 1, 3, true), r("V1", 1, 1, true), r("V2", 1, 2, true)], 2);
    expect(seated(d)).toEqual(["V1", "V2"]);
  });

  it("guest_id breaks exact timestamp ties, locale-independently", () => {
    const d = allocate([r("G010", 1, 5), r("G002", 1, 5), r("g001", 1, 5)], 2);
    expect(d.map((x) => x.guest_id)).toEqual(["G002", "G010", "g001"]);
  });

  it("never exceeds capacity (randomised property check, seeded)", () => {
    let seed = 42;
    const rand = () => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff);
    for (let trial = 0; trial < 500; trial++) {
      const cap = 1 + Math.floor(rand() * 30);
      const reqs = Array.from({ length: Math.floor(rand() * 25) }, (_, i) => r(`G${i}`, 1 + Math.floor(rand() * 5), Math.floor(rand() * 100), rand() < 0.2));
      const d = allocate(reqs, cap);
      expect(used(d)).toBeLessThanOrEqual(cap);
      expect(d).toHaveLength(reqs.length);
    }
  });

  it("explainAllocation matches allocate() exactly and explains each verdict", () => {
    const reqs = [r("A", 3, 1), r("B", 4, 2), r("C", 2, 3), r("V", 1, 9, true)];
    const ex = explainAllocation(reqs, 6);
    expect(ex.map((e) => [e.guest_id, e.seated])).toEqual(allocate(reqs, 6).map((d) => [d.guest_id, d.seated]));
    expect(ex[0]).toMatchObject({ guest_id: "V", position: 1, seats_before: 0, seats_after: 1 });
    expect(ex[0].why).toMatch(/VIP/);
    const b = ex.find((e) => e.guest_id === "B")!;
    expect(b).toMatchObject({ seated: false, seats_before: 4, party: 4 });
    expect(b.why).toBe(
      "Waitlisted: #3 of 4 in the queue (after VIPs, by time of confirmation); party of 4 needed 4 seats but only 2 of 6 were left. Parties are never split; later, smaller parties may still fit.",
    );
    expect(ex.find((e) => e.guest_id === "C")!.why).toBe("Seated: #4 of 4 in the queue (after VIPs, by time of confirmation); party of 2 took seats 5–6 of 6.");
  });

  it("is order-independent in its input", () => {
    const reqs = [r("A", 2, 3), r("B", 1, 1, true), r("C", 3, 2)];
    expect(allocate(reqs, 4)).toEqual(allocate([...reqs].reverse(), 4));
  });
});
