import { describe, expect, it, vi } from "vitest";

vi.mock("@/config/blog-redirects.json", () => ({
  default: { "logan-airport-parking-cost": "boston-logan-airport-parking-rates", "old-spoke": "the-post" },
}));

import { liveParentSlug } from "../parent-slug";

describe("liveParentSlug", () => {
  it("follows a merged parent or hub to its survivor", () => {
    expect(liveParentSlug("logan-airport-parking-cost", "cost-of-parking-at-boston-logan-airport")).toBe("boston-logan-airport-parking-rates");
  });
  it("keeps a parent that was not merged", () => {
    expect(liveParentSlug("boston-airport-parking", "some-spoke")).toBe("boston-airport-parking");
  });
  it("drops a parent that resolves to the post itself, and an empty one", () => {
    expect(liveParentSlug("old-spoke", "the-post")).toBeNull();
    expect(liveParentSlug("", "the-post")).toBeNull();
    expect(liveParentSlug(null, "the-post")).toBeNull();
    expect(liveParentSlug(undefined, "the-post")).toBeNull();
  });
});
