import { describe, it, expect } from "vitest";
import { readAllDisputedBookingIds, readAllPages, ROW_CAP } from "../shared";

/** A fake paged source of `total` rows. */
function source(total: number) {
  const calls: Array<[number, number]> = [];
  const page = async (from: number, to: number) => {
    calls.push([from, to]);
    const data = Array.from({ length: Math.max(0, Math.min(to, total - 1) - from + 1) }, (_, i) => ({ n: from + i }));
    return { data, error: null };
  };
  return { calls, page };
}

describe("readAllPages", () => {
  it("reads every page past the 1,000-row cap, in order", async () => {
    const s = source(2_500);
    const rows = await readAllPages("t", 10_000, s.page);
    expect(rows).toHaveLength(2_500);
    expect(s.calls).toEqual([
      [0, ROW_CAP - 1],
      [ROW_CAP, 2 * ROW_CAP - 1],
      [2 * ROW_CAP, 3 * ROW_CAP - 1],
    ]);
  });

  it("an exact multiple of the page size stops on the empty page", async () => {
    expect(await readAllPages("t", 10_000, source(2_000).page)).toHaveLength(2_000);
  });

  it("refuses (throws) when the rows run past the cap — the cron fails instead of judging part", async () => {
    await expect(readAllPages("bookings", 2_500, source(2_501).page)).rejects.toThrow(/exceeds 2500 rows/);
    // Exactly at the cap is fine.
    expect(await readAllPages("bookings", 2_500, source(2_500).page)).toHaveLength(2_500);
  });

  it("a read error throws", async () => {
    await expect(readAllPages("t", 10_000, async () => ({ data: null, error: { message: "boom" } }))).rejects.toThrow(/t read failed: boom/);
  });
});

describe("readAllDisputedBookingIds", () => {
  it("pages on a UNIQUE last sort key (several disputes can share a booking), and reads every page", async () => {
    const orders: string[][] = [];
    // 2,500 disputes on 1,000 bookings: booking_id alone does not order them.
    const all = Array.from({ length: 2_500 }, (_, i) => ({
      stripe_dispute_id: `dp_${String(i).padStart(5, "0")}`,
      booking_id: `b${String(i % 1_000).padStart(4, "0")}`,
    }));
    const stub = {
      from: () => {
        const cols: string[] = [];
        const q = {
          select: () => q,
          order: (c: string) => (cols.push(c), q),
          range: (f: number, t: number) => {
            orders.push([...cols]);
            const sorted = [...all].sort((a, b) =>
              a.booking_id === b.booking_id ? a.stripe_dispute_id.localeCompare(b.stripe_dispute_id) : a.booking_id.localeCompare(b.booking_id)
            );
            return { abortSignal: async () => ({ data: sorted.slice(f, t + 1), error: null }) };
          },
        };
        return q;
      },
    };
    const ids = await readAllDisputedBookingIds(stub as unknown as Parameters<typeof readAllDisputedBookingIds>[0]);
    expect(ids.size).toBe(1_000);
    expect(orders.length).toBe(3);
    for (const o of orders) expect(o).toEqual(["booking_id", "stripe_dispute_id"]);
  });
});
