import { describe, it, expect } from "vitest";
import { emptyStateKind, isIncompleteAnswer } from "../empty-state";

describe("isIncompleteAnswer", () => {
  it.each(["reslabUnavailable", "directUnavailable", "listIncomplete", "degraded"])("%s alone makes the answer incomplete", (flag) => {
    expect(isIncompleteAnswer({ [flag]: true })).toBe(true);
    expect(isIncompleteAnswer({ [flag]: false })).toBe(false);
  });

  it("a full answer is complete", () => {
    expect(isIncompleteAnswer({})).toBe(false);
  });
});

describe("emptyStateKind", () => {
  it("never says 'no lots' when some weren't read", () => {
    expect(emptyStateKind({ incomplete: true, airport: "JFK" })).toBe("incomplete");
    expect(emptyStateKind({ incomplete: true, airport: null })).toBe("incomplete");
  });

  it("says 'no lots' only for a complete answer that names its airport", () => {
    expect(emptyStateKind({ incomplete: false, airport: "JFK" })).toBe("no_lots");
    expect(emptyStateKind({ incomplete: false, airport: null })).toBe("default");
  });
});
