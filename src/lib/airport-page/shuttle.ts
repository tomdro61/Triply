import type { UnifiedLot } from "@/types/lot";

/**
 * What a lot's own shuttle summary says about a shuttle to the terminal.
 * - "runs": the lot runs a shuttle (all day or in set hours).
 * - "none": the lot says it has no shuttle, or its shuttle has stopped.
 * - "unknown": no summary, another way to the terminal (valet, a free Lyft,
 *   a paid private shuttle, AirTrain, a walk) or wording we can't read.
 *
 * The summary is free text from the lot, so the page claims a shuttle only for
 * "runs" and says "no shuttle" only when every lot is "none". Tested against
 * every distinct summary on the live lot pages (8 Dec 2026):
 * `__tests__/fixtures/shuttle-summaries.json`.
 *
 * How it reads a summary:
 * 1. Cut out the gaps in a running shuttle's hours ("11 PM - 4 AM: No shuttle",
 *    "no shuttle on holidays", "suspended 1-4 AM").
 * 2. In what is left, a stop means "none". A "no shuttle" means "none" too, unless
 *    another sentence says a shuttle runs (then it may cover only some days or hours:
 *    "unknown"). Another way to the terminal means "unknown".
 * 3. Any other negative word left over ("on hold", "cancelled", "not") means
 *    "unknown": a false "runs a shuttle" is the worst mistake the page can make.
 * 4. Otherwise a shuttle word, hours or a frequency means "runs".
 */
export type ShuttleStatus = "runs" | "none" | "unknown";

// A clock time: "5 AM", "5:30am", "Midnight", "noon".
const TIME = String.raw`(?:\d{1,2}(?::\d\d)?\s*(?:[ap]\.?\s*m\.?)|midnight|noon)`;
// A range of clock times: "5 AM - 11 PM", "4 AM to MIDNIGHT", "midnight - 4:15 AM", "7am to 10pm".
const RANGE_SRC = String.raw`(?:${TIME}|\b\d{1,2}(?::\d\d)?)\s*(?:-|–|to|and|through|till)\s*${TIME}`;
const RANGE =new RegExp(RANGE_SRC, "i");
// Days a part-time shuttle skips.
const DAYS = String.raw`(?:holidays|weekends|\w+days|christmas(?:\s+day)?|thanksgiving(?:\s+day)?|new\s+year'?s(?:\s+day)?)`;
// When a part-time stop applies: a range, after/before a time, some days, or bad weather.
// Not when a date follows ("after 11 PM Dec 31, 2026", "on Sundays from 2027"): that is a stop from then on.
// "until <time>" and "from <time>" are left out on purpose: "suspended until 4 AM on Dec 1" is a stop.
const MONTH = String.raw`(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\.?`;
const NOT_A_DATE = String.raw`(?!\s*,?\s*(?:\d{4}\b|${MONTH}\s*\d|\d{1,2}(?:st|nd|rd|th)?\s+${MONTH}|onward|on\s+${MONTH}|tomorrow|today|from\b|until\b|through\b|\(|-\s*lot))`;
const WHEN = String.raw`(?:(?:(?:from\s+|between\s+)?${RANGE_SRC}|(?:after|before)\s+${TIME}|on\s+${DAYS}\b|during\s+(?:severe\s+|bad\s+|inclement\s+)?(?:weather|storms?|snow(?:storms?)?))${NOT_A_DATE})`;
// A word that stops a shuttle, as used for a part-time stop.
const STOP_WORD = String.raw`(?:suspended|not\s+(?:operating|running|in\s+operation)|no\s+longer\s+runs?|out\s+of\s+service|halted|(?:may\s+be\s+)?on\s+hold)`;

// Gaps in a running shuttle's hours. Cut out before anything else is read.
const GAPS = [
  // "11:00 PM - 4:00 AM: No shuttle.", "12:00 AM - 4:00 AM: Shuttle not available."
  new RegExp(String.raw`${RANGE_SRC}\s*:\s*(?:no\s+shuttles?|(?:shuttle\s+)?(?:not\s+available|unavailable))\b[^.;]*`, "gi"),
  // "no shuttle outside of these hours", "NO SHUTTLE after 11PM", "No shuttle to/from airport between midnight - 4:15 AM", "no shuttle on holidays"
  new RegExp(
    String.raw`\bno\s+shuttles?\b[^.;,]{0,40}?(?:\boutside\s+(?:of\s+)?(?:these|those|the|shuttle|its|our)\s+hours|\b${WHEN})`,
    "gi",
  ),
  // "Shuttle not available on holidays", "unavailable 11pm-4am", "not available after midnight"
  new RegExp(String.raw`\b(?:not\s+available|unavailable)\s+${WHEN}`, "gi"),
  // "Shuttle service suspended 1-4 AM", "not running after 11 PM", "no longer runs on weekends", "on hold during severe weather"
  new RegExp(String.raw`\b${STOP_WORD}\s+${WHEN}`, "gi"),
];

// A shuttle that has stopped. Read after the gaps are cut, so a stop limited to some
// hours is not one; any other stop wins over hours ("Shuttle suspended. Normally 5 AM - 11 PM").
const STOPPED = new RegExp(
  [
    String.raw`\b(?:suspended|discontinued|paused|no\s+longer|not\s+(?:operating|running|in\s+service|in\s+operation|operational)|out\s+of\s+(?:service|commission)|is\s+down|down\s+until|until\s+further\s+notice|temporarily\s+(?:closed|unavailable|halted))\b`,
    // "Shuttle service has ended", "shuttle closed for renovation", "Shuttle stopped at the end of 2025",
    // but not "Shuttle stops / has stopped at the hotel entrance".
    String.raw`\bshuttle(?:\s+service)?\s+(?:is\s+|was\s+|has\s+(?:been\s+)?)?(?:closed|ended|ceased|terminated|cancell?ed|eliminated|stopped(?!\s+at\s+(?:the\s+)?(?:terminal|door|curb|lot|entrance|hotel|front|main|\d)))\b`,
    // "Shuttle on hold", "shuttle temporarily out of order", "Shuttle service halted"
    String.raw`\bshuttle\b[^.;]{0,20}?\b(?:on\s+hold|halted|out\s+of\s+order)\b`,
    String.raw`^\s*(?:n\/?a|none)\s*\.?\s*$`,
  ].join("|"),
  "i",
);

// "No complimentary shuttle", "no free shuttle": a run word under "no".
const NEGATED = /\bno\s+(?:complimentary|free)\s+shuttles?\b/i;
/** Words that say a shuttle runs at some time, next to a "no shuttle" or a stop. */
const ALSO_RUNS = new RegExp(
  [
    // Hours: a range, also with "until", "thru" or an em dash ("4 AM until midnight", "5 AM — 11 PM"),
    // and 24-hour times ("04:00–23:00"). "until" stays out of RANGE_SRC, which GAPS uses.
    RANGE_SRC,
    String.raw`(?:${TIME}|\b\d{1,2}(?::\d\d)?)\s*(?:—|until|thru)\s*${TIME}`,
    String.raw`\b\d{1,2}:\d\d\s*(?:-|–|—|to)\s*\d{1,2}:\d\d\b`,
    // A frequency.
    String.raw`\bevery\s+(?:\d|hour|half)|\bhourly\b|\bon[\s-]demand\b|\btop\s+of\s+(?:the\s+)?hour\b|\bon\s+the\s+hour\b|\bonce\s+an\s+hour\b`,
    // A claim that it runs: "Shuttle runs …", "24/7 shuttle", "complimentary airport shuttle", "shuttle around the clock".
    String.raw`\bshuttles?\s+(?:runs?|operates?)\b|\bshuttles?\b[^.;]*\b24(?:\/7|\s*(?:hours|hrs))`,
    String.raw`\b(?:complimentary|free|24\s*\/\s*7|24[\s-]*(?:hours?|hrs?))\s+(?:airport\s+)?shuttles?\b|\bshuttles?\s+(?:runs?\s+)?around\s+the\s+clock\b`,
  ].join("|"),
  "i",
);
/** A sentence about something other than the shuttle ("Office hours 6 AM - 10 PM", "Uber on demand"). */
const OTHER_SUBJECT =
  /\b(?:office|open|opens|uber|lyft|taxi|cab|call|rates?|valet|desk|gate|lot|hours|facility|garage|check-in|parking|train|airtrain|rideshare|attendant)\b/i;

/**
 * Whether the summary, outside its "no shuttle" parts, says a shuttle runs at some time. A sentence
 * about something else ("Office hours 6 AM - 10 PM", "Garage open Mon, Wed, Fri 5 AM - 11 PM")
 * doesn't count unless it names the shuttle.
 */
function alsoRuns(text: string): boolean {
  return text
    .split(/[.;]/)
    .filter((sentence) => /\bshuttles?\b/i.test(sentence) || !OTHER_SUBJECT.test(sentence))
    // A "no shuttle" or "no free shuttle" part is the claim being weighed, never evidence against it.
    .some((sentence) => sentence.split(",").some((part) => !NONE.test(part) && !NEGATED.test(part) && ALSO_RUNS.test(part)));
}

// "No shuttle", "not available" as the lot's whole answer.
const NONE =
  /\bshuttle\s*[:\-–]\s*(?:n\/?a|none)\b|\bno\s+shuttles?\b|\bnot\s+a\s+shuttle\b|\b(?:will\s+|does\s+)?not\s+have\s+a\s+shuttle\b|\bshuttle\s+(?:is\s+)?not\s+(?:available|offered|provided)\b|\bnot\s+available\b|\bunavailable\b|\bnone\s+available\b|\bdo(?:es)?\s*n[o']?t\s+(?:have|offer|provide|run|operate)\s+(?:a\s+)?shuttle\b/i;

// The lot gets you to the terminal some other way than its own free shuttle.
const OTHER_WAY =
  /\bvalet\b|\blyft\b|\buber\b|\brideshare\b|\btaxi\b|\bair\s*train\b|\bwalk(?:ing)?\b|\bprivate\s+shuttle\b|\bnot\s+included\b|\bper\s+person\b/i;
const OWN_SHUTTLE = /\bshuttle\s+(?:runs|service)\b|\bcomplimentary\s+shuttle\b|\bfree\s+shuttle\b/i;

// A negative word we couldn't place. Never let it through as "runs".
const CAUTION =
  /\b(?:no|not|never|none|n\/?a|tbd|unavailable|hold|halted|resumes?|resuming|cancell?ed|terminated|eliminated|closed|closing|ended|ceased|stopped|retired|withdrawn|gone|formerly|seasonal|off[\s-]?season|out\s+of|inoperable|operational)\b|n't\b/i;

// Signs a shuttle runs: its hours, its frequency, or that it runs. A bare "shuttle" counts
// only when no gap was cut out: "Shuttle suspended 12 AM - 11:59 PM" leaves just "Shuttle".
const RUNS_STRONG =
  /\bshuttles?\s+(?:runs?|service|available|to\s+(?:and\s+from\s+)?the\s+(?:airport|terminal))\b|\bcomplimentary\s+shuttle|\bfree\s+shuttle|\bevery\s+(?:\d+|hour|half)|\bhourly\b|\bon[\s-]?demand\b|\btop\s+of\s+(?:the\s+)?hour\b|\bon\s+the\s+hour\b|\bonce\s+an\s+hour\b|\b24\s*\/\s*7\b|\b24\s*(?:hours|hrs)\b|\bpick[\s-]?ups?\b|\bcall\s+(?:for|to\s+arrange)\b/i;

// Every word that appears in a real "runs" summary (fixture, 8 Dec 2026), after the gaps,
// clock times, ranges and phone numbers are taken out. A summary with any other word is
// "unknown": free text can say a shuttle is gone in endless ways ("retired", "sold",
// "ran until 12/1"), so the page claims a shuttle only in words it has seen mean one.
// Add a word only after reading the summary it came from.
const RUNS_WORDS = new Set(
  `a about advance airport airporton an and any are around arrange arrival asked asks at available average be between
  botom but by call clock complimentary continuously covid customers daily day days demand demandfrom
  demandoutside demandsat-sun departing departs departures depending disembarkation dispatched domestic during every
  except eyepark first followed for free fri fri-sat fri-sun from get globe half half-hour hotel hour hourly
  hourpick hourpick-ups hours if in international is it least locked lot mark masks min minute mins minutes
  minutescall minutesembarkation minutesfast minutesfrom minutesinternational minuteson minutespick minutespick-ups
  mon mon-fri mon-thu must notified of on on-demand once only operates parking passengers peachy per pick pick-up
  pick-ups picked pickup pickups please property reserve return returning run runs sat sat-sun schedule seat
  service shuttle shuttles shuttlespickups sky starting starts still sun sun-thu super terminal terminals text the thu
  times to to/from top traffic train tue turn-around under up update upon ups us wait wear wed week will with within your yul`.split(/\s+/),
);
// Numbers a "runs" summary uses: "every 30", "10-15", "24/7", "15min", ":15".
const RUNS_NUMBER = /^(?:\d{1,2}(?::\d\d)?|\d{1,2}-\d{1,2}|24\/7(?:\/365)?|\d{1,2}(?:min|mins|hrs)|:\d\d)$/;

function onlyRunsWords(rest: string): boolean {
  const t = rest
    .replace(/\(?\d{3}\)?[\s.-]?\d{3}[\s.-]\d{4}/g, " ")
    .replace(new RegExp(RANGE_SRC, "gi"), " ")
    .replace(new RegExp(TIME, "gi"), " ")
    .toLowerCase();
  return t
    .split(/[^a-z0-9/&':-]+/)
    .map((w) => w.replace(/^[:-]+(?=\D)|[:-]+$/g, ""))
    .filter(Boolean)
    .every((w) => RUNS_WORDS.has(w) || RUNS_NUMBER.test(w));
}

export function shuttleStatus(summary: string | null | undefined): ShuttleStatus {
  const s = (summary ?? "").replace(/\s+/g, " ").trim();
  if (!s) return "unknown";
  // A shuttle to the cruise port only is not a shuttle to the airport terminal.
  if (/\b(?:cruise|port)\b/i.test(s) && !/\bairport\b/i.test(s)) return "unknown";
  // A price ("$5", "$10 per person"): a paid shuttle, which the page can't call the lot's own.
  if (/\$\s*\d/.test(s)) return "unknown";
  // Cut a side note about a cruise shuttle ("Cruise shuttle on demand for a fee."), then the gaps.
  // A cruise sentence that also stops a shuttle stays in ("Airport and cruise shuttle suspended.").
  const withoutCruise = s.replace(/[^.]*\bcruise\b[^.]*\.?/gi, (sentence) =>
    STOPPED.test(sentence) || NONE.test(sentence) || CAUTION.test(sentence) ? sentence : " ",
  );
  const rest = GAPS.reduce((t, gap) => t.replace(gap, " "), withoutCruise);
  // "No free shuttle; paid shuttle every 30 min": a shuttle still runs, so not "none".
  if (NEGATED.test(rest)) return alsoRuns(rest) ? "unknown" : "none";
  // A stop word ("suspended", "until further notice") wins over the hours it used to run.
  if (STOPPED.test(rest)) return "none";
  // "No shuttle" as the answer. A walk, AirTrain or valet beside it doesn't change that.
  // But when the same summary also says a shuttle runs ("Shuttle runs 5 AM - 11 PM. Sat-Sun: No
  // shuttle."), the "no shuttle" may cover only some days or hours: the page can't say either way.
  if (NONE.test(rest)) return alsoRuns(rest) ? "unknown" : "none";
  if (OTHER_WAY.test(s) && !OWN_SHUTTLE.test(s)) return "unknown";
  if (CAUTION.test(rest)) return "unknown";
  if (!onlyRunsWords(rest)) return "unknown";
  const cut = rest !== s;
  if (RANGE.test(rest) || RUNS_STRONG.test(rest) || (!cut && /\bshuttles?\b/i.test(rest))) return "runs";
  return "unknown";
}

/** Whether the page may say this lot runs a shuttle: only when its own summary says so. */
export function lotRunsShuttle(lot: Pick<UnifiedLot, "shuttleInfo">): boolean {
  return shuttleStatus(lot.shuttleInfo?.summary) === "runs";
}

/** Whether the lot's own summary says it has no shuttle (or its shuttle has stopped). */
export function lotHasNoShuttle(lot: Pick<UnifiedLot, "shuttleInfo">): boolean {
  return shuttleStatus(lot.shuttleInfo?.summary) === "none";
}
