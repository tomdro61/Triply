import { describe, expect, it } from "vitest";
import fixture from "@/lib/airport-page/__tests__/fixtures/shuttle-summaries.json";
import { shuttleStatus as cardStatus } from "../shuttle-status";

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
