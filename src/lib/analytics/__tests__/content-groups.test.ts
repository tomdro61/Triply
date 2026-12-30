import { describe, expect, it } from "vitest";
import { getContentGroup } from "../content-groups";

describe("getContentGroup", () => {
  it("tags the tool pages and the tools hub", () => {
    expect(getContentGroup("/tools/x")).toBe("Tool");
    expect(getContentGroup("/tools/airport-parking-cost-calculator")).toBe("Tool");
    expect(getContentGroup("/tools")).toBe("Tools Hub");
  });

  it("a tool slug ending in airport-parking is still a tool, not an airport page", () => {
    expect(getContentGroup("/tools/airport-parking")).toBe("Tool");
    expect(getContentGroup("/boston-bos/airport-parking")).toBe("Airport Landing Page");
  });

  it("leaves look-alike paths alone", () => {
    expect(getContentGroup("/toolsx")).toBe("Other");
  });
});
