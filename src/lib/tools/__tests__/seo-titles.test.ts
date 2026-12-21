import { describe, expect, it } from "vitest";
import { SEO_TITLES } from "../../../../scripts/tool-pages/convert.mjs";
import { TOOLS } from "../registry";

describe("tool search titles", () => {
  it("every tool has one, and it fits a search result with ' | Triply'", () => {
    for (const t of TOOLS) {
      expect((SEO_TITLES as Record<string, string>)[t.slug], t.slug).toBe(t.title);
      expect(`${t.title} | Triply`.length, t.slug).toBeLessThanOrEqual(60);
    }
    expect(Object.keys(SEO_TITLES).sort()).toEqual(TOOLS.map((t) => t.slug).sort());
  });
});
