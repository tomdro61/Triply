/**
 * What a lot's shuttle actually does, read from ResLab's free-text
 * `shuttleInfo.summary`. Pure, so every pattern seen in live data is pinned by
 * __tests__/shuttle-status.test.ts.
 *
 * Why: cards and hubs used to say "Shuttle" / "Yes" for any lot that had a
 * shuttleInfo object, including lots whose summary reads "No shuttle", and the
 * search card's "No Shuttle" chip keyed on an amenity no lot carries. A lot
 * with no shuttle could win "Lowest total" with nothing on the card saying so
 * (customer-army audit, 2026-11-06, items 2 and 3).
 *
 * The parser is deliberately conservative: anything it can't read with
 * confidence is "unknown", and unknown shows no chip and raises no warning. A
 * wrong "24/7" is worse than saying nothing.
 */

import { shuttleStatus as airportPageStatus } from "@/lib/airport-page/shuttle";
import { parseTime12Strict } from "@/lib/utils/time";

/** Minutes after midnight, 0–1440. */
export interface ShuttleWindow {
  start: number;
  end: number;
}

export type ShuttleStatus =
  | { kind: "none" }
  | { kind: "suspended" }
  | { kind: "all_day" }
  /** windows = when the shuttle runs; null when the hours vary by weekday. */
  | { kind: "hours"; windows: ShuttleWindow[] | null }
  | { kind: "unknown" };

const TIME = String.raw`(\d{1,2})(?::(\d{2}))?\s*([ap])\.?\s*m\.?`;
const TIME_OR_MIDNIGHT = String.raw`(?:${TIME}|(midnight|noon))`;
const RANGE = String.raw`${TIME_OR_MIDNIGHT}\s*(?:-|–|—|to|till|until)\s*${TIME_OR_MIDNIGHT}`;

/** "4:30 AM" → 270; "12:00 AM" → 0; "midnight" → 0; "noon" → 720. */
function toMinutes(h: string | undefined, m: string | undefined, ap: string | undefined, word?: string): number | null {
  if (word) return word.toLowerCase() === "noon" ? 720 : 0;
  if (h === undefined || ap === undefined) return null;
  const hour = Number(h);
  const min = m === undefined ? 0 : Number(m);
  if (!Number.isInteger(hour) || hour < 1 || hour > 12 || min < 0 || min > 59) return null;
  const pm = ap.toLowerCase() === "p";
  return ((hour % 12) + (pm ? 12 : 0)) * 60 + min;
}

/** End-of-window "12:00 AM" means the end of the day, not its start. */
function asEnd(start: number, end: number): number {
  return end === 0 && start > 0 ? 1440 : end;
}

/** Every "A - B" / "A to B" / "A till B" range in the text, in order. */
function ranges(text: string): { start: number; end: number; tail: string }[] {
  const re = new RegExp(RANGE, "gi");
  const out: { start: number; end: number; tail: string }[] = [];
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) {
    const start = toMinutes(m[1], m[2], m[3], m[4]);
    const end = toMinutes(m[5], m[6], m[7], m[8]);
    if (start === null || end === null) continue;
    // What the range describes: the text up to the next range.
    const rest = text.slice(re.lastIndex);
    const next = rest.search(new RegExp(TIME_OR_MIDNIGHT, "i"));
    out.push({ start, end: asEnd(start, end), tail: next === -1 ? rest : rest.slice(0, next) });
  }
  return out;
}

const RANGE_START = new RegExp(RANGE, "i");
const withoutRanges = (text: string) => text.replace(new RegExp(RANGE, "gi"), " ");

/**
 * "4:00 AM - 7:30 AM every 30 min · 7:30 AM - 11:00 PM on demand" is one
 * running window, 4 AM–11 PM. Windows arrive in the summary's order.
 */
function mergeTouching(windows: ShuttleWindow[]): ShuttleWindow[] {
  const out: ShuttleWindow[] = [];
  for (const w of windows) {
    const last = out[out.length - 1];
    if (last && last.end % 1440 === w.start % 1440) last.end = w.end;
    else out.push({ ...w });
  }
  // "12 AM - 2 AM … 5 AM - 12 AM" is one window, 5 AM–2 AM, across midnight.
  if (out.length > 1 && out[out.length - 1].end === 1440 && out[0].start === 0) {
    const last = out[out.length - 1];
    out[0] = { start: last.start, end: out[0].end };
    out.length -= 1;
  }
  return out;
}

/** Direction- or cruise-specific schedules that one window can't describe. */
const SPLIT_SCHEDULE = /from the airport to|to the parking lot|check-?in starts|shuttles? to airport start|embark|disembark|cruise terminal/i;
/**
 * Continuous service. Not "24 hours notice / in advance / ahead": that is a
 * booking rule, not an operating schedule.
 */
const ALL_DAY = /\b24\/7\b|\b24 hours\b(?!['’]?\s*(?:advance|notice|ahead|in advance|before|prior))/i;

/** The longest live summary is 346 characters; the patterns below slow down on very long text. */
const MAX_LENGTH = 1000;
/** Any day word: the hours vary by day, so no one window or "24/7" can be stated. */
const ANY_DAY = /\b(?:(?:mon|tues?|wed(?:nes)?|thu(?:rs?)?|fri|sat(?:ur)?|sun)(?:days?)?|weekdays?|weekends?)\b/i;
const SHUTTLE_WORDS = /shuttle|every|on[ -]demand|on[ -]call|runs|pick ?-?ups?/i;
/**
 * An exception to the hours: a gap ("Not running 12 AM - 4 AM"), days off, a stop. Which
 * hours it leaves can't be told from free text, so nothing is stated.
 */
const EXCEPTION = /\b(?:not|no|never|except|excluding|closed|closes|unavailable|suspend\w*|on hold|halted|out of|down|discontinued|resum\w*|holidays?)\b|n['’]t\b/i;
/** The two forms that name the gap and so confirm the hours: "no shuttle outside of these hours", a structured "…: No shuttle." row. */
const KNOWN_GAP = /\bno shuttle(?: outside (?:of )?(?:these|those|the|shuttle) hours|(?=\s*(?:[.;]|$)))/gi;
/** One statement of how often it runs. No "shuttle" or "is" here: BEFORE_HOURS repeats this beside them, and an overlap makes the match exponential. */
const FREQUENCY = String.raw`every (?:\d+(?: ?[-–] ?\d+)? ?min(?:ute)?s?|\d+ hours?|(?:half )?hour|half-hour)|hourly|once an hour|on[ -]?(?:demand|call)`;
/**
 * Every phrase the live single-range summaries use around their hours. A range is stated as
 * the shuttle's hours only when the text holds nothing else: free text can say the range is a
 * gap, an office's hours, a wait or half of the service in endless ways.
 * Add a phrase only after reading the live summary it came from.
 */
const HOURS_PHRASES = new RegExp(
  [
    FREQUENCY,
    String.raw`(?:on (?:the )?)?(?:top|bott?om) of (?:the )?hour|on the hour`,
    String.raw`no shuttle outside (?:of )?(?:these|those|the|shuttle) hours|outside shuttle hours available if notified in advance`,
    String.raw`(?:for shuttle )?(?:airport )?pick ?-?ups?|(?:please )?call (?:to arrange(?: for)?(?: a)?|\d{3}[-. ]\d{3}[-. ]\d{4})`,
    String.raw`(?:to and from|from and to|to\/from|to|from) (?:the )?airport`,
    "to/from sky train",
    String.raw`(?:within|during) shuttle (?:times|hours)|7 days a week|daily`,
    String.raw`shuttles?(?: service)?(?: (?:runs?|operates?))?(?: from)?`,
    String.raw`\b(?:and|are|is|please)\b`,
  ].join("|"),
  "gi",
);
/** What may stand before the range: the shuttle, how often, or both directions. */
const BEFORE_HOURS = new RegExp(
  String.raw`^(?:(?:(?:free |airport )?shuttles?(?: service)?(?: (?:runs?|operates?|is))?|${FREQUENCY}|to and from the airport|to/from sky train|from|daily)[\s,.;:]*)*$`,
  "i",
);

/** Words that say a shuttle does run, next to a "no shuttle" or a "suspended". */
const STILL_RUNS = /\bevery\b|\bhourly\b|\bon[ -]demand\b|\b24\/7\b|\bshuttles? runs?\b|\bresum\w*|\breturned\b|\bback\b/i;
/** A stop tied to dates or part of the day, or with an exception. */
const LIMITED_STOP =
  /\b(?:jan|feb|mar|apr|may|jun|jul|aug|sept?|oct|nov|dec)[a-z]*\.?\s+\d|\b\d{1,2}\/\d{1,2}\b|\bholidays?\b|\bexcept\b|\bother times\b|\bovernight\b|\bnights?\b|\bafter hours\b/i;
/** "If the shuttle is unavailable, call us" says nothing about today. */
const CONDITIONAL = /\b(?:if|when|whenever|in case|once|while)\b[^.;]*\bshuttle|\bunless\b/i;
/**
 * The plain forms that say the lot's shuttle is gone, as the live summaries write them. The
 * whole clause must be the stop, so "Overnight shuttle suspended", "Masks are no longer
 * required on the shuttle" and "no shuttle fee" are none of them.
 */
const SHUTTLE_IS = String.raw`(?:^|[.;]\s*)(?:due to [^.;,]*,? )?(?:(?:the|our) )?(?:airport )?shuttles?(?: service)?(?: (?:is|are|has|have|been|currently|temporarily|now))*`;
const CLAUSE_END = String.raw`(?=\s*(?:[.,;:!]|$|due to\b|until further notice\b))`;
const SUSPENDED = new RegExp(String.raw`${SHUTTLE_IS} suspended${CLAUSE_END}|^suspended shuttle${CLAUSE_END}`, "i");
const GONE = new RegExp(
  [
    String.raw`(?:^|[.;]\s*)no shuttle(?: service)?${CLAUSE_END}`,
    String.raw`(?:^|[.;]\s*)(?:please note:? )?(?:effective [a-z]+ \d+[a-z]*,? \d{4},? )?(?:we|this (?:location|lot)|the lot) (?:do|does|will) not have a shuttle(?=\s*(?:[.,;:!]|$|to and from the airport\b))`,
    String.raw`${SHUTTLE_IS} (?:down|unavailable|discontinued|cancell?ed|paused|out of service|not (?:available|offered|provided|running|operating)|no longer (?:available|offered|running|operating))${CLAUSE_END}`,
  ].join("|"),
  "i",
);
/** Something else that can be open or have hours. */
const OTHER_SUBJECT = /\b(?:parking|lot|garage|hotel|property|phones?|call|text|service desk|office|desk|gate|facility|open|security|access|attendants?|staff(?:ed)?)\b/i;

/**
 * Whether this sentence's "24/7" is the shuttle's: the sentence is about the shuttle and
 * nothing else that could be open ("24/7, every 15 minutes"). Not "24/7 parking, shuttle
 * on demand" or "Call 24/7 for shuttle".
 */
function allDayIsShuttles(sentence: string): boolean {
  // "Pick-up within 24 hours of arrival" is a deadline, not a schedule.
  if (/\b(?:within|first|next|every|than|least)\s+24\b/i.test(sentence)) return false;
  // "from the lot" is where the shuttle goes; any other "lot", "parking" or "call" may own the 24/7.
  // "Pick ups on call" is the shuttle. (No lookbehind: older Safari can't load it.)
  const rest = sentence.replace(/\b(?:from|to|at) the (?:parking )?lot\b|\bon[ -]call\b/gi, "");
  return ALL_DAY.test(sentence) && SHUTTLE_WORDS.test(sentence) && !OTHER_SUBJECT.test(rest);
}

/** True when the windows together cover every minute of the day. */
function coversWholeDay(windows: readonly ShuttleWindow[]): boolean {
  const covered = new Array<boolean>(1440).fill(false);
  for (const w of windows) {
    const end = w.end <= w.start ? w.end + 1440 : w.end;
    for (let m = w.start; m < end; m++) covered[m % 1440] = true;
  }
  return covered.every(Boolean);
}

/** Every standalone clock time in the text ("3PM", "5:00 PM"), in minutes. */
function clockTimes(text: string): number[] {
  const re = new RegExp(TIME, "gi");
  const out: number[] = [];
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) {
    const t = toMinutes(m[1], m[2], m[3]);
    if (t !== null) out.push(t);
  }
  return out;
}

/**
 * What the card says about the shuttle. This file reads the hours; whether a shuttle
 * runs at all is the airport pages' parser's call, so a card and its airport page agree:
 * - hours or "24/7" only when the page says it runs ("Shuttle runs 5 AM - 11 PM.
 *   Shuttle discontinued.", "Office hours 5 AM - 11 PM. Shuttle on request." → unknown);
 * - "no shuttle" and "suspended" only when the page says there is none, in one of the plain
 *   forms above, with no hours, days or dates beside it.
 */
export function shuttleStatus(summary: string | null | undefined): ShuttleStatus {
  const unknown: ShuttleStatus = { kind: "unknown" };
  const text = (summary ?? "").replace(/\s+/g, " ").trim();
  if (!text || text.length > MAX_LENGTH) return unknown;
  const page = airportPageStatus(text);
  if (page === "runs") return readHours(text);
  if (page !== "none") return unknown;
  // "Effective June 2nd 2025 this location will not have a shuttle": gone from then on, not for a day.
  const stop = text.replace(/\b(?:effective|as of|since)\s+[a-z]+\.?\s+\d+/gi, " ");
  if (clockTimes(text).length > 0 || STILL_RUNS.test(text) || LIMITED_STOP.test(stop) || CONDITIONAL.test(text) || ANY_DAY.test(text)) return unknown;
  if (SUSPENDED.test(text)) return { kind: "suspended" };
  return GONE.test(text) ? { kind: "none" } : unknown;
}

/** The hours of a shuttle the airport page's parser says runs. */
function readHours(text: string): ShuttleStatus {
  const found = ranges(text);
  if (SPLIT_SCHEDULE.test(text)) return { kind: "unknown" };
  if (EXCEPTION.test(text.replace(KNOWN_GAP, " "))) return { kind: "unknown" };
  // Two schedules in one ("on demand 10 PM - 5 AM, every 15 minutes during the day"), or every day spelled as a range.
  if (/\bduring the day\b|\b(?:mon(?:day)?\s*(?:-|–|to|through)\s*sun|sun(?:day)?\s*(?:-|–|to|through)\s*sat)(?:ur)?(?:day)?\b/i.test(text)) return { kind: "unknown" };
  // A cruise shuttle's hours are not the airport shuttle's.
  if (text.split(/[.;]/).some((part) => /\bcruise\b/i.test(part) && (ALL_DAY.test(part) || clockTimes(part).length > 0))) {
    return { kind: "unknown" };
  }

  // ResLab's structured form: "4:00 AM - 11:00 PM: Shuttle runs …  11:00 PM - 4:00 AM: No shuttle."
  const structured = found.length > 0 && found.every((r) => /^\s*:/.test(r.tail));
  if (structured) {
    if (ANY_DAY.test(text)) return { kind: "hours", windows: null };
    // Every row must say either that the shuttle runs or that there is none;
    // anything else ("Shuttle suspended", "Closed") is not ours to interpret.
    const runs = (tail: string) =>
      /shuttle runs|every|on demand|on call/i.test(tail) && !/suspend|closed|no shuttle/i.test(tail);
    if (found.some((r) => !runs(r.tail) && !/no shuttle/i.test(r.tail))) return { kind: "unknown" };
    const running = found.filter((r) => runs(r.tail)).map(({ start, end }) => ({ start, end }));
    if (running.length === 0) return { kind: "unknown" };
    // 24/7 only when the running windows really cover the day; a lone
    // "6:00 AM - 11:00 PM: Shuttle runs every 30 minutes." is 6 AM–11 PM.
    if (coversWholeDay(running)) return { kind: "all_day" };
    // A time outside them ("…first shuttle departs at 4:30 AM") or a "24/7" contradicts the rows.
    const stray = clockTimes(withoutRanges(text)).some((t) => !running.some((w) => inWindow(t, w)));
    return stray || /\b24(?:\/7|[ -]?(?:hours?|hrs?)\b)/i.test(text) ? { kind: "unknown" } : { kind: "hours", windows: mergeTouching(running) };
  }

  if (ALL_DAY.test(text)) {
    // A stated time next to "24/7" contradicts it ("between 5 AM and 11 PM"): say nothing.
    if (found.length > 0 || clockTimes(text).length > 0 || /\b(?:midnight|noon)\b/i.test(text)) return { kind: "unknown" };
    // "24/7 on demand Mon-Fri": the hours vary by day.
    if (ANY_DAY.test(text)) return { kind: "hours", windows: null };
    // The "24/7" must describe the shuttle, in its own sentence: "Lot open 24 hours.
    // Shuttle every 30 minutes." is not 24/7 service; nor are "24/7 complimentary
    // Lyft" or "24/7 Valet Service". ("hour" is not evidence: "24 hours" itself
    // contains it.)
    const continuous = text.split(/[.;]/).some(allDayIsShuttles);
    return continuous ? { kind: "all_day" } : { kind: "unknown" };
  }

  // "Limited hours" needs hours: "every 15 minutes Mon - Fri" states none.
  if (found.length > 0 && ANY_DAY.test(text)) return { kind: "hours", windows: null };

  // Free-form "5 AM - 10 PM, every 30 minutes" / "Shuttle runs 4 AM to 11 PM".
  // Only a single range is trusted; two ranges usually mean a split schedule.
  if (found.length === 1) {
    const [{ start, end }] = found;
    if (start === end || (start === 0 && end === 1440)) return { kind: "all_day" };
    const window = { start, end };
    const at = text.search(RANGE_START);
    const before = text.slice(0, at);
    const rest = withoutRanges(text);
    if (!BEFORE_HOURS.test(before) || /[a-z0-9]/i.test(rest.replace(HOURS_PHRASES, " "))) return { kind: "unknown" };
    // "Every 20 minutes. 12 AM - 4 AM on demand": the range is only the second one's.
    const count = (part: string) => part.match(new RegExp(FREQUENCY, "gi"))?.length ?? 0;
    if (count(before) > 0 && count(rest) > 1) return { kind: "unknown" };
    return { kind: "hours", windows: [window] };
  }

  return { kind: "unknown" };
}

/** "4:30 AM", "11 PM", "midnight". */
export function formatMinutes(min: number): string {
  const m = ((min % 1440) + 1440) % 1440;
  if (m === 0) return "midnight";
  if (m === 720) return "noon";
  const h24 = Math.floor(m / 60);
  const mm = m % 60;
  const ap = h24 < 12 ? "AM" : "PM";
  const h12 = h24 % 12 === 0 ? 12 : h24 % 12;
  return mm === 0 ? `${h12} ${ap}` : `${h12}:${String(mm).padStart(2, "0")} ${ap}`;
}

/** Short chip text, or null when the card should say nothing. */
export function shuttleLabel(status: ShuttleStatus): string | null {
  switch (status.kind) {
    case "none":
      return "No shuttle";
    case "suspended":
      return "Shuttle suspended";
    case "all_day":
      return "24/7 shuttle";
    case "hours":
      if (status.windows && status.windows.length === 1) {
        const [w] = status.windows;
        return `Shuttle ${formatMinutes(w.start)}–${formatMinutes(w.end)}`;
      }
      return "Shuttle: limited hours";
    case "unknown":
      return null;
  }
}

/**
 * The amenities to list beside the shuttle chip: a "shuttle" amenity is
 * dropped whenever the chip already states the shuttle from shuttleInfo, so the
 * card can never say "Free Shuttle" next to "No shuttle". It is also dropped when the
 * airport page says there is none ("Shuttle runs 5 AM - 11 PM. Shuttle discontinued.").
 * Otherwise, with no chip, the amenity stays.
 */
export function amenitiesBesideShuttle<T extends { displayName: string }>(
  amenities: readonly T[],
  summary: string | null | undefined
): T[] {
  if (shuttleLabel(shuttleStatus(summary)) !== null) return withoutShuttle(amenities);
  return amenitiesUnlessNoShuttle(amenities, summary);
}

/** For a page with no shuttle chip (the lot page): the amenity goes only when the lot has no shuttle. */
export function amenitiesUnlessNoShuttle<T extends { displayName: string }>(
  amenities: readonly T[],
  summary: string | null | undefined
): T[] {
  const readable = (summary ?? "").length <= MAX_LENGTH;
  return readable && airportPageStatus(summary) === "none" ? withoutShuttle(amenities) : [...amenities];
}

function withoutShuttle<T extends { displayName: string }>(amenities: readonly T[]): T[] {
  return amenities.filter((a) => !/shuttle/i.test(a.displayName));
}

/** True for the statuses a customer must notice before paying. */
export function shuttleIsWarning(status: ShuttleStatus): boolean {
  return status.kind === "none" || status.kind === "suspended";
}

/** Inclusive on both ends; windows may wrap past midnight. */
function inWindow(t: number, w: ShuttleWindow): boolean {
  // A window ending at midnight (end 1440) includes a picked "12:00 AM" (0).
  if (t === 0 && w.end === 1440) return true;
  if (w.start <= w.end) return t >= w.start && t <= w.end;
  return t >= w.start || t <= w.end;
}

/**
 * True when a time ("4:00 AM", the format the time selects use) falls outside
 * every known shuttle window. False whenever the hours are unknown, 24/7, vary
 * by weekday, or the time can't be read: only a definite miss warns.
 */
export function outsideShuttleHours(status: ShuttleStatus, time: string | null | undefined): boolean {
  if (status.kind !== "hours" || !status.windows || !time) return false;
  // The time selects' own format ("4:00 AM"), read with the shared strict parser.
  const t = parseTime12Strict(time);
  if (t === null) return false;
  return !status.windows.some((w) => inWindow(t, w));
}

/**
 * The one-line warning under the time pickers when a chosen drop-off or return
 * time is outside the shuttle's hours, or null. Same text on the search slider
 * and the lot page.
 */
export function shuttleTimeWarning(
  status: ShuttleStatus,
  checkInTime: string | null | undefined,
  checkOutTime: string | null | undefined
): string | null {
  const hours = shuttleHoursText(status);
  if (!hours) return null;
  const dropOff = outsideShuttleHours(status, checkInTime);
  const pickUp = outsideShuttleHours(status, checkOutTime);
  if (!dropOff && !pickUp) return null;
  const which =
    dropOff && pickUp
      ? `Your ${checkInTime} drop-off and ${checkOutTime} return are`
      : dropOff
        ? `Your ${checkInTime} drop-off is`
        : `Your ${checkOutTime} return is`;
  return `${which} outside shuttle hours (${hours.replace(/^Shuttle runs /, "")}). Check with the lot before booking.`;
}

/** "Shuttle runs 6 AM–11:30 PM" for the warning line, or null. */
export function shuttleHoursText(status: ShuttleStatus): string | null {
  if (status.kind !== "hours" || !status.windows) return null;
  return `Shuttle runs ${status.windows.map((w) => `${formatMinutes(w.start)}–${formatMinutes(w.end)}`).join(" and ")}`;
}
