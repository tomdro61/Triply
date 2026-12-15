import { describe, it, expect } from "vitest";
import { readAllPages, ROW_CAP } from "../shared";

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
