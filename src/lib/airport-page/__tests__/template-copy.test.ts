import { describe, it, expect } from "vitest";
import type { Airport } from "@/config/airports";
import type { UnifiedLot } from "@/types/lot";
import type { AirportPageData } from "../data";
import { generateFAQs, generateSEOContent } from "../content";
import { lotHasNoShuttle, lotRunsShuttle, shuttleStatus } from "../shuttle";

/**
 * The template copy on airport pages without a hand-written guide. On 19 Nov the Norfolk page, with one lot whose shuttle was
 * suspended, read "daily rates ranging from $8–$8/day", "Most lots offer
 * complimentary shuttle service" and "see all 1 ORF parking lots".
 */
const AIRPORT = { code: "ORF", name: "Norfolk International Airport", city: "Norfolk", state: "VA", slug: "norfolk-orf" } as unknown as Airport;

function lot(name: string, price: number, miles: number, shuttle: string | undefined): UnifiedLot {
  return {
    id: name,
    name,
    pricing: { minPrice: price },
    distanceFromAirport: miles,
    shuttleInfo: shuttle === undefined ? undefined : { summary: shuttle },
    amenities: [],
  } as unknown as UnifiedLot;
}

function pageData(lots: UnifiedLot[]): AirportPageData {
  const prices = lots.map((l) => l.pricing?.minPrice ?? 0);
  const miles = lots.map((l) => l.distanceFromAirport ?? 0);
  const cheapest = lots.reduce((a, b) => ((a.pricing?.minPrice ?? 0) <= (b.pricing?.minPrice ?? 0) ? a : b));
  const closest = lots.reduce((a, b) => ((a.distanceFromAirport ?? 0) <= (b.distanceFromAirport ?? 0) ? a : b));
  return {
    lots,
    topLots: lots,
    cheapestLot: cheapest,
    cheapestPrice: Math.min(...prices),
    closestLot: closest,
    totalLots: lots.length,
    priceRange: { min: Math.min(...prices), max: Math.max(...prices) },
    commonAmenities: [],
    distanceRange: { min: Math.min(...miles), max: Math.max(...miles) },
    locationsConsidered: lots.length,
  };
}

const allText = (data: AirportPageData) =>
  [
    ...generateSEOContent(AIRPORT, data).map((s) => s.body),
    ...generateFAQs(AIRPORT, data).map((f) => f.answer),
  ].join("\n");

describe("shuttleStatus", () => {
  it("reads the lot's own summary", () => {
    expect(shuttleStatus("24/7 on demand")).toBe("runs");
    expect(shuttleStatus("5:00 AM - 12:00 AM: Shuttle runs every 30 minutes.  12:00 AM - 5:00 AM: No shuttle.")).toBe("runs");
    expect(shuttleStatus("No Shuttle")).toBe("none");
    expect(shuttleStatus("Shuttle temporarily suspended. You may arrange for your own Uber/Lyft")).toBe("none");
  });

  it("is unknown without a summary", () => {
    expect(shuttleStatus("")).toBe("unknown");
    expect(shuttleStatus("   ")).toBe("unknown");
    expect(shuttleStatus(null)).toBe("unknown");
    expect(shuttleStatus(undefined)).toBe("unknown");
  });
});

describe("lotRunsShuttle / lotHasNoShuttle", () => {
  const amenity = [{ id: 1, name: "free_shuttle", displayName: "Free Shuttle" }];
  it("trusts the lot's own summary over its shuttle amenity", () => {
    expect(lotRunsShuttle({ shuttleInfo: { summary: "Shuttle temporarily suspended." }, amenities: amenity } as never)).toBe(false);
    expect(lotHasNoShuttle({ shuttleInfo: { summary: "Shuttle temporarily suspended." }, amenities: amenity } as never)).toBe(true);
  });
  it("claims neither a shuttle nor 'no shuttle' without a summary, even with a shuttle amenity", () => {
    expect(lotRunsShuttle({ shuttleInfo: undefined, amenities: amenity } as never)).toBe(false);
    expect(lotHasNoShuttle({ shuttleInfo: undefined, amenities: amenity } as never)).toBe(false);
  });
});

describe("airport page template copy", () => {
  it("one lot with a suspended shuttle: no range, no shuttle claim, no 'all 1 lots'", () => {
    const text = allText(pageData([lot("Econo Lodge Norfolk Airport", 8.4, 1.1, "Shuttle temporarily suspended.")]));
    expect(text).not.toMatch(/\$8–\$8/);
    expect(text).toContain("with rates from $8.40/day");
    expect(text).not.toMatch(/most lots|most facilities|complimentary shuttle|every 5–15 minutes/i);
    expect(text).not.toMatch(/all 1 |compare 1 |between 1\.1 and 1\.1/);
    expect(text).toContain("This lot lists no shuttle right now.");
    expect(text).not.toMatch(/rideshare|taxi/i);
    expect(text).toContain("1.1 miles from the terminal");
  });

  it("one lot with a shuttle says the lot runs one, and its hours are on its page", () => {
    const text = allText(pageData([lot("Clarion Inn", 8.49, 1.3, "24/7 on Demand")]));
    expect(text).toContain("This lot runs a shuttle to and from the terminal.");
    expect(text).not.toMatch(/(^|\. )It runs a shuttle/m);
    expect(text).not.toMatch(/no shuttle right now|differ by lot/);
  });

  it("counts the lots with a shuttle when only some run one", () => {
    const text = allText(
      pageData([
        lot("Best Western Plus Richmond Airport", 5.2, 1.5, "No Shuttle"),
        lot("DoubleTree Richmond Airport", 10.45, 1.6, "5:00 AM - 12:00 AM every 30 minutes"),
        lot("Sheraton Richmond Airport", 10.49, 1.1, "4:00 AM - 1:00 AM: Shuttle runs every 30 minutes."),
      ])
    );
    expect(text).toContain("2 of the 3 lots run a shuttle to the terminal");
    expect(text).toContain("daily rates ranging from $5–$10/day");
    expect(text).toContain("between 1.1 and 1.6 miles");
    expect(text).not.toMatch(/most lots/i);
  });

  it("one shuttle lot among several: 'runs', and its hours are on that lot's page", () => {
    const text = allText(pageData([lot("A", 6, 1.2, "No Shuttle"), lot("B", 9, 2.0, "24/7 on demand"), lot("C", 9, 2.0, "NO SHUTTLE")]));
    expect(text).toContain("1 of the 3 lots runs a shuttle to the terminal");
    expect(text).not.toMatch(/1 of the 3 lots run a/);
    expect(text).not.toMatch(/differ by lot/);
    expect(text).toContain("check its shuttle hours");
    expect(text).toContain("on the shuttle lot's page");
    expect(text).not.toMatch(/that lot's page, so match/);
  });

  it("one shuttle lot, the others unknown: no 'none' claim, no rideshare", () => {
    const text = allText(pageData([lot("A", 6, 1.2, undefined), lot("B", 9, 2.0, "24/7 on demand"), lot("C", 9, 2.0, "Airtrain directly to airport")]));
    expect(text).toContain("1 of the 3 lots runs a shuttle to the terminal");
    expect(text).not.toMatch(/no shuttle|rideshare|taxi/i);
  });

  it("two of three run one: the FAQ says the hours line once", () => {
    const faqs = generateFAQs(AIRPORT, pageData([lot("A", 6, 1.2, "No Shuttle"), lot("B", 9, 2.0, "24/7"), lot("C", 9, 2.0, "24/7")]));
    const answer = faqs.find((f) => /shuttle service/.test(f.question))!.answer;
    expect(answer).toContain("check each one's shuttle hours");
    expect(answer).not.toMatch(/differ by lot/);
    expect(answer.match(/hours/g)).toHaveLength(1);
  });

  it("one of two runs one: the FAQ says the hours line once", () => {
    const faqs = generateFAQs(AIRPORT, pageData([lot("A", 6, 1.2, "No Shuttle"), lot("B", 9, 2.0, "24/7")]));
    const answer = faqs.find((f) => /shuttle service/.test(f.question))!.answer;
    expect(answer).toContain("check its shuttle hours");
    expect(answer.match(/hours/g)).toHaveLength(1);
  });

  it("one lot whose summary doesn't say: no repeated tip, and the FAQ answers the question", () => {
    const data = pageData([lot("A", 6, 1.2, undefined)]);
    const text = allText(data);
    expect(text).not.toContain("Check the way to the terminal");
    expect(text).toContain("Check the details");
    const answer = generateFAQs(AIRPORT, data).find((f) => /shuttle service/.test(f.question))!.answer;
    expect(answer).toBe("The lot's page on Triply shows how to get to the terminal and any shuttle hours.");
  });

  it("several lots that don't say: the FAQ claims nothing", () => {
    const answer = generateFAQs(AIRPORT, pageData([lot("A", 6, 1.2, undefined), lot("B", 9, 2.0, "Call the lot")]))
      .find((f) => /shuttle service/.test(f.question))!.answer;
    expect(answer).toBe("Each lot's page on Triply shows how to get to the terminal and any shuttle hours.");
  });

  it.each([
    ["the rest don't say", undefined],
    ["the other runs one part-time", "Shuttle runs every 20 minutes. No shuttle Sundays"],
  ])("some say no shuttle, %s: no rideshare advice, no claim either way", (_label, other) => {
    const data = pageData([lot("A", 6, 1.2, "No Shuttle"), lot("B", 9, 2.0, other)]);
    const text = allText(data);
    expect(text).not.toMatch(/runs a shuttle|plan how you'll get|no shuttle right now/i);
    const answer = generateFAQs(AIRPORT, data).find((f) => /shuttle service/.test(f.question))!.answer;
    expect(answer).toBe("Each lot's page on Triply shows how to get to the terminal and any shuttle hours.");
  });

  it("says every lot runs one only when every lot does", () => {
    const text = allText(pageData([lot("A", 7.9, 1.7, "24/7, On demand"), lot("B", 12.9, 1.3, "24/7 every 10 minutes")]));
    expect(text).toContain("Every lot listed runs a shuttle");
    expect(text).toContain("see all 2 ORF parking lots");
  });
});

describe("airport page template copy, more branches", () => {
  it("several lots, every one says no shuttle", () => {
    const text = allText(pageData([lot("A", 6, 1.2, "No Shuttle"), lot("B", 9, 2.0, "No Shuttle")]));
    expect(text).toContain("None of these lots lists a shuttle right now");
    expect(text).toContain("These lots list no shuttle right now");
    expect(text).toContain("The lots we list near ORF list no shuttle right now");
    expect(text).not.toMatch(/rideshare|taxi/i);
  });

  it("no shuttle claim either way when a lot's summary is missing or names another way in", () => {
    for (const other of [undefined, "Airtrain directly to airport", "24/7 Valet Service", "24/7 complimentary Lyft"]) {
      const text = allText(pageData([lot("A", 6, 1.2, "No Shuttle"), lot("B", 9, 2.0, other)]));
      expect(text).toContain("Each lot's page shows how to get to the terminal.");
      expect(text).not.toMatch(/None of these lots lists a shuttle|no shuttle right now|rideshare|taxi/i);
    }
  });

  it("a walk-to lot: 'no shuttle', never rideshare advice", () => {
    const text = allText(pageData([lot("Southwest Parking", 6, 0.3, "NO shuttle, but it's an easy walk to the airport")]));
    expect(text).toContain("This lot lists no shuttle right now.");
    expect(text).not.toMatch(/rideshare|taxi/i);
  });

  it("several lots whose rates round to the same dollar show the cheapest to the cent", () => {
    const text = allText(pageData([lot("A", 7.75, 0.8, "24/7"), lot("B", 8.05, 1.2, "24/7")]));
    expect(text).toContain("with rates from $7.75/day");
    expect(text).not.toMatch(/\$8–\$8/);
  });

  it("several lots at one distance don't read as one lot", () => {
    const text = allText(pageData([lot("A", 6, 1.1, "24/7"), lot("B", 9, 1.1, "24/7")]));
    expect(text).toContain("start 1.1 miles from the terminal");
  });

  it("one lot: the booking and shuttle answers talk about that lot, and stand alone", () => {
    const faqs = generateFAQs(AIRPORT, pageData([lot("Clarion Inn", 8.49, 1.3, "24/7 on Demand")]));
    const shuttleAnswer = faqs.find((f) => /shuttle service/.test(f.question))!.answer;
    expect(faqs.map((f) => f.answer).join("\n")).toContain("check the available lot's price");
    expect(shuttleAnswer).toMatch(/^This lot runs a shuttle/);
    expect(shuttleAnswer).not.toMatch(/differ by lot/);
  });

  it("makes no savings claim the data can't back", () => {
    expect(allText(pageData([lot("A", 6, 1.2, "24/7")]))).not.toMatch(/30–60%|save compared/);
  });
});

describe("shuttleStatus, wordings not in today's data", () => {
  it.each([
    ["N/A", "none"],
    ["None", "none"],
    ["Shuttle discontinued", "none"],
    ["Free shuttle currently not operating", "none"],
    ["There is no shuttle", "none"],
    ["Walk to terminal", "unknown"],
    ["No shuttle on Sundays; 24/7 otherwise", "unknown"],
    ["12:00 AM - 4:00 AM: Shuttle not available.  4:00 AM - 12:00 AM: Shuttle runs every 20 minutes.", "runs"],
    ["Shuttle service suspended 1–4 AM", "runs"],
    ["Shuttle suspended. Normally 5 AM - 11 PM", "none"],
    ["Complimentary shuttle to the terminal", "runs"],
    ["Shuttle suspended since 3-1-2026", "none"],
    ["No shuttle. Call 757-555-1234", "none"],
    ["No shuttle service. Taxi approx 10-15 min", "none"],
    ["No complimentary shuttle", "none"],
    ["No free shuttle", "none"],
    ["Self-park; no shuttle. Taxi stand 24/7", "none"],
    ["Shuttle not provided", "none"],
    ["Not a shuttle lot", "none"],
    ["We do not offer a shuttle", "none"],
    ["Shuttle closed for renovation", "none"],
    ["Shuttle service has ended", "none"],
    ["No shuttles", "none"],
    ["There are no shuttles", "none"],
    ["Shuttle not available on holidays", "unknown"],
    ["Shuttle unavailable 11pm-4am", "unknown"],
    ["Shuttle not running after 11 PM", "unknown"],
    ["Shuttle no longer runs on weekends", "unknown"],
    ["Shuttle suspended until further notice", "none"],
    ["Shuttle no longer runs", "none"],
    ["Shuttle unavailable from Dec 1", "none"],
    ["Shuttle not available 2026", "none"],
    ["Shuttle unavailable from March 2026", "none"],
    ["We don't run a shuttle", "none"],
    ["We do not operate a shuttle", "none"],
    ["Shuttle not in operation", "none"],
    ["Shuttle out of order", "none"],
    ["Shuttle temporarily halted", "none"],
    ["Shuttle on hold", "none"],
    ["Shuttle will resume in spring", "unknown"],
    ["Shuttle every 10 min. Not available after midnight", "runs"],
    ["Free shuttle every 10 min; no shuttle on Christmas Day", "runs"],
    ["Shuttle has stopped at the hotel entrance", "unknown"],
    // Never a false "runs": a negative word we can't place makes it "unknown".
    ["Calls may be put on hold; shuttle every 10 min", "unknown"],
    ["Shuttle will resume pickups from the curb", "unknown"],
    ["Shuttle: Not available", "none"],
    ["Shuttle service: unavailable", "none"],
    ["No shuttle between the lot and the terminal", "none"],
    ["No shuttle, lot closed on Sundays", "none"],
    ["Shuttle service has been terminated", "none"],
    ["Shuttle canceled until spring", "none"],
    ["Shuttle out of commission", "none"],
    ["Shuttle stopped at end of 2025", "none"],
    ["Shuttle unavailable from 2025 onward", "none"],
    ["Shuttle out of service 1 AM - 4 AM", "unknown"],
    ["Shuttle not in operation on Sundays", "unknown"],
    ["Shuttle may be on hold during severe weather; runs every 15 min", "runs"],
    // A date after the stop makes it a stop from then on, not a gap in the hours.
    ["Shuttle suspended until 4 AM on Dec 1, 2027", "none"],
    ["No shuttle until 6 AM Jan 15 2027 (construction)", "none"],
    ["Shuttle out of service until 9 AM Friday", "none"],
    ["Shuttle not running from 6 AM Dec 1 onward", "none"],
    ["Shuttle halted from midnight Dec 1", "none"],
    ["No shuttle after 11 PM Dec 31, 2026 - lot closing", "none"],
    // A gap over the whole day leaves no sign that a shuttle runs.
    ["Shuttle suspended 12 AM - 11:59 PM", "unknown"],
    ["No shuttle on weekdays or weekends", "unknown"],
    ["Shuttle: N/A", "none"],
    ["Shuttle - none", "none"],
    ["Shuttle: TBD", "unknown"],
    ["Shuttle retired in March 2026", "unknown"],
    ["Formerly offered a shuttle", "unknown"],
    ["Shuttle: off season until May", "unknown"],
  ])("%s → %s", (summary, expected) => {
    expect(shuttleStatus(summary)).toBe(expected);
  });
});

describe("shuttleStatus never claims a shuttle in words it hasn't seen mean one", () => {
  it.each(["Shuttle suspended after 11 PM 12/1","Shuttle suspended after 11 PM 12/01/2026","Shuttle suspended on weekends starting 12/1","Shuttle suspended on weekends beginning Dec. 1st","Shuttle not operating after 11 PM effective 12/1/26","Shuttle halted on weekends effective immediately","Shuttle halted on weekdays and weekends","Shuttle unavailable 12 AM - 11:59 PM","Shuttle used to run every 20 min","Shuttle ran every 20 min","Former shuttle every 30 min","Shuttle every 15 min (previously)","Pick-ups were on demand","Shuttle will run every 15 min in 2027","Shuttle coming soon","Shuttle planned, every 30 min","Shuttle every 30 min until 12/1","Shuttle every 30 min through Nov 30 only","Shuttle replaced by Uber vouchers","Shuttle sold; call a cab","Shuttle being repaired","Shuttle broken down, awaiting replacement","Lot permanently shut; shuttle every 20 min","Shuttle every 20 min, lot under construction","Shuttle retired in March 2026","Shuttle runs every 15 min, suspended until further notice","Shuttle service ended 2025. Pick-ups were every 20 min"])("%s", (summary) => {
    expect(shuttleStatus(summary)).not.toBe("runs");
  });
});

describe("a shuttle that runs on some days or hours is never called no shuttle", () => {
  it.each([
    "Mon-Fri: Shuttle runs on demand 5 AM - 11 PM. Sat-Sun: No shuttle.",
    "Shuttle runs on demand 5 AM - 11 PM. Weekends: No shuttle.",
    "Shuttle runs every 20 minutes. No shuttle Sundays",
    "Shuttle runs every 20 minutes. Sundays: no shuttle",
    "Shuttle runs every 20 minutes. No shuttle overnight",
    "5 AM - 11 PM every 15 minutes. After 11 PM: No shuttle",
    "5 AM - 11 PM every 15 minutes, 11 PM - 5 AM not available",
    "Shuttle every 15 minutes. Holidays: shuttle not available",
    "Shuttle every 15 minutes. Shuttle not available Thanksgiving",
  ])("%s", (summary) => {
    expect(shuttleStatus(summary)).not.toBe("none");
    expect(shuttleStatus(summary)).not.toBe("runs");
  });
  it.each([
    "Self-park; no shuttle. Taxi stand 24/7",
    "No shuttle, call us 24/7",
    "No shuttle. Office hours 6 AM - 10 PM",
    "Shuttle not available. Lot open 5 AM - 11 PM",
    "No shuttle. Uber on demand",
    "No shuttle. Hourly rates available",
    "No shuttle. Hours: 5 AM - 11 PM",
    "No shuttle. Facility hours 5:00 AM - 11:00 PM",
    "No shuttle service. Check-in 4am-midnight",
    "No shuttle. Hourly parking available",
    "No shuttle. Take the AirTrain, runs every 4 minutes",
    "No shuttle. Rideshare on demand",
    "No shuttle. Garage open Mon, Wed, Fri 5 AM - 11 PM",
  ])("hours about something else don't undo a no shuttle: %s", (summary) => {
    expect(shuttleStatus(summary)).toBe("none");
  });
  // #213 round 2 (Tom's pass): a run sign beside a "no shuttle". Ten of these still read "none" after 9d761cd.
  it.each([
    // Staging test lot 195's own summary.
    "4 AM - midnight to airport every 30 minutes; on demand from the airport. No shuttle during off times.",
    "Shuttle Every Half Hour. No shuttle after hours.",
    "24/7, every hour. No shuttle after hours.",
    "Hourly shuttle. No shuttle after hours.",
    "Shuttle at the top of the hour. No shuttle after hours.",
    "Shuttle on the hour. No shuttle after hours.",
    "Shuttle once an hour. No shuttle after hours.",
    "Shuttle runs 4 AM until midnight; no shuttle overnight.",
    "Shuttle 5 AM — 11 PM; no shuttle overnight",
    "Shuttle 04:00–23:00; no shuttle overnight",
    "Complimentary shuttle to the terminal. No shuttle fee.",
    "24/7 shuttle. No shuttle reservation needed.",
    "24-hour shuttle to the terminal. No shuttle reservation needed.",
    "Complimentary airport shuttle. Shuttle not available for oversized vehicles.",
    "Shuttle around the clock. No shuttle reservations.",
    "No free shuttle; paid shuttle every 30 min",
  ])("a run sign beside a 'no shuttle' makes it unclear: %s", (summary) => {
    expect(shuttleStatus(summary)).toBe("unknown");
  });
  it.each(["There is no complimentary shuttle", "No complimentary shuttle", "No free shuttle. Uber on demand", "No shuttle 24/7"])(
    "a 'no shuttle' is never its own evidence of a shuttle: %s",
    (summary) => {
      expect(shuttleStatus(summary)).toBe("none");
    },
  );
});
