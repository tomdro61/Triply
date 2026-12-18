import { describe, expect, it } from "vitest";
import { getToolSummary, loadTool } from "../registry";

describe("tool registry lookups", () => {
  it("returns null for unknown slugs, including Object prototype keys", async () => {
    for (const slug of ["nope", "__proto__", "toString", "constructor", "hasOwnProperty", ""]) {
      expect(await loadTool(slug)).toBeNull();
      expect(getToolSummary(slug)).toBeUndefined();
    }
  });
});
