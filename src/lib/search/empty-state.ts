/**
 * What an empty search page may say. Pure, so each flag is tested
 * (__tests__/empty-state.test.ts): a missed one tells a customer "nothing here can be
 * booked" when we simply failed to read some lots.
 */

/** The /api/search flags that say some inventory wasn't read. */
export interface SearchAnswerFlags {
  /** ResLab was unreachable: direct lots only. */
  reslabUnavailable?: unknown;
  /** The direct-lot read failed. */
  directUnavailable?: unknown;
  /** The location list came back thin. */
  listIncomplete?: unknown;
  /** Some lots couldn't be priced. */
  degraded?: unknown;
}

export function isIncompleteAnswer(data: SearchAnswerFlags): boolean {
  return (
    data.reslabUnavailable === true ||
    data.directUnavailable === true ||
    data.listIncomplete === true ||
    data.degraded === true
  );
}

/**
 * - "incomplete": say we couldn't load every lot, offer a retry.
 * - "no_lots": nothing here is bookable for these dates, offer nearby airports.
 * - "default": the answer named no airport, so the list's own message.
 */
export function emptyStateKind(args: { incomplete: boolean; airport: string | null }): "incomplete" | "no_lots" | "default" {
  if (args.incomplete) return "incomplete";
  return args.airport ? "no_lots" : "default";
}
