import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { shuttleStatus as pageStatus } from "@/lib/airport-page/shuttle";
import fixture from "@/lib/airport-page/__tests__/fixtures/shuttle-summaries.json";
import { shuttleLabel, shuttleStatus as cardStatus } from "../shuttle-status";

/**
 * Search cards read a lot's shuttle with this folder's parser; airport pages use
 * lib/airport-page/shuttle.ts. The card may say "unknown" about a
 * shuttle's hours (and then claims nothing), but never contradicts what the summary was
 * hand-labelled to mean, and never misses a lot that has no shuttle.
 */
describe("the card's shuttle reading never contradicts the hand-labelled live summaries", () => {
  const none = (kind: string) => kind === "none" || kind === "suspended";

  it.each(fixture.cases.map((c) => [c.summary, c.expected] as const))("%s", (summary, expected) => {
    const { kind } = cardStatus(summary);
    if (expected === "runs") expect(none(kind)).toBe(false);
    if (expected === "none") expect(none(kind)).toBe(true);
  });
});

it("what each live summary puts on the card (read the diff before updating: a changed line changes a real lot)", () => {
  expect(fixture.cases.map((c) => `${shuttleLabel(cardStatus(c.summary)) ?? "(nothing)"} | ${c.summary}`)).toMatchSnapshot();
});

/** Every quoted string in a test file. Labels come along too; the rule holds for any text. */
const stringsIn = (path: string) =>
  [...readFileSync(join(process.cwd(), path), "utf8").matchAll(/"((?:[^"\\\n]|\\.)*)"/g)].map((m) => JSON.parse(`"${m[1]}"`) as string);

describe("a card and its airport page never disagree about whether a shuttle runs", () => {
  // Wordings from Tom's review of #175 where they did.
  const REVIEW = [
    "Shuttle runs 5 AM - 11 PM. Shuttle discontinued.",
    "Shuttle runs 24/7. Shuttle out of service until further notice.",
    "Airport/cruise shuttle no longer offered. Pick-ups at the lot 24/7.",
    "No shuttle 12 AM - 12 AM",
    "Office hours 5 AM - 11 PM. Shuttle on request.",
    "Lot open 24/7, shuttle on request",
    "24/7 parking, shuttle on demand",
    "24/7 on demand Mon-Fri",
    "Shuttle may be suspended during severe weather",
    "Shuttle suspended on weekends",
  ];
  const all = [
    ...new Set([
      ...REVIEW,
      ...fixture.cases.map((c) => c.summary ?? ""),
      ...stringsIn("src/lib/lots/__tests__/shuttle-status.test.ts"),
      ...stringsIn("src/lib/airport-page/__tests__/shuttle-real-data.test.ts"),
    ]),
  ];

  it("reads both parsers' test strings", () => {
    expect(all).toContain("24/7 complimentary Lyft");
    expect(all).toContain("Shuttle suspended. Normally 5 AM - 11 PM");
  });

  it.each(all)("%s", (summary) => {
    const { kind } = cardStatus(summary);
    const page = pageStatus(summary);
    if (kind === "hours" || kind === "all_day") expect(page).toBe("runs");
    if (kind === "none" || kind === "suspended") expect(page).not.toBe("runs");
  });
});
