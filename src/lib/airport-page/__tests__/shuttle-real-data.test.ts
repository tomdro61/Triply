import { describe, it, expect } from "vitest";
import { shuttleStatus, type ShuttleStatus } from "../shuttle";
import fixture from "./fixtures/shuttle-summaries.json";

/**
 * Every distinct shuttle summary on the live lot pages (8 Dec 2026), labelled by hand.
 * Review of #213 found the first rule wrong on 23 real lots; a rule that reads real
 * data is tested on the real data (docs/review-lessons.md).
 */
const cases = fixture.cases as { ids: number[]; summary: string | null; expected: ShuttleStatus }[];

describe("shuttleStatus on every real lot summary", () => {
  it("covers the whole snapshot", () => {
    expect(cases.length).toBeGreaterThanOrEqual(280);
  });

  it.each(cases.map((c) => [c.ids.join(",") || "-", c.summary, c.expected] as const))(
    "lot %s: %j → %s",
    (_ids, summary, expected) => {
      expect(shuttleStatus(summary)).toBe(expected);
    }
  );
});

describe("the 23 lots from the #213 review", () => {
  const byId = (id: number) => cases.find((c) => c.ids.includes(id));
  it.each([141, 161, 162, 245, 58, 96, 159, 176, 224, 233, 101, 166])("lot %i runs a shuttle", (id) => {
    expect(byId(id)?.expected).toBe("runs");
    expect(shuttleStatus(byId(id)?.summary)).toBe("runs");
  });
  it.each([241, 280, 288, 341, 79, 343, 344, 435, 100])("lot %i does not run a lot shuttle", (id) => {
    expect(shuttleStatus(byId(id)?.summary)).not.toBe("runs");
  });
  it("lot 213 runs a cruise-port shuttle only: no airport shuttle claim, and never 'no shuttle'", () => {
    expect(shuttleStatus(byId(213)?.summary)).toBe("unknown");
  });
  it.each([
    "Shuttle service available for a fee",
    "Shuttle service for a $15 fee",
    "Shuttle to cruise terminal only",
    "Shuttle to the airport available for $5",
    "Airport shuttle: $10, every 20 minutes",
    "Airport and cruise shuttle suspended. Hours 5 AM - 11 PM.",
    "No airport or cruise shuttle. Call us 24/7.",
    "Airport/cruise shuttle no longer offered. Pick-ups at the lot 24/7.",
  ])(
    "%s is not an airport shuttle we can claim",
    (summary) => {
      expect(shuttleStatus(summary)).not.toBe("runs");
    },
  );
  it("lot 241 (Cleveland, shuttle 'down until further notice') has none", () => {
    expect(shuttleStatus(byId(241)?.summary)).toBe("none");
  });
  it("a suspended shuttle with its usual hours is still suspended", () => {
    expect(shuttleStatus("Shuttle suspended. Normally 5 AM - 11 PM")).toBe("none");
  });
});
