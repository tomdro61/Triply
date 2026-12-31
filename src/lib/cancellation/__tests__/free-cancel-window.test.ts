import { afterEach, describe, it, expect } from "vitest";
import { isCancellable } from "../eligibility";
import { checkoutCancelTerms, freeCancelText, freeCancelWindow, showFreeCancelBadge } from "../free-cancel-window";

// 2026-11-06 14:00 in New York (EST, UTC-5) = 19:00Z.
const NOW = new Date("2026-11-06T19:00:00Z");
const NY = "America/New_York";

describe("freeCancelWindow", () => {
  it("three weeks out: open, with the dated cutoff (day before, same time)", () => {
    const w = freeCancelWindow("2026-11-20", "10:00 AM", NY, NOW);
    expect(w).toEqual({ kind: "open", until: "Thu, Nov 19, 10:00 AM" });
    expect(freeCancelText(w)).toBe("Free cancellation until Thu, Nov 19, 10:00 AM (lot time)");
  });

  it("the live repro: check-in tomorrow 9 AM, now 2 PM → the cutoff (today 9 AM) has passed", () => {
    const w = freeCancelWindow("2026-11-07", "9:00 AM", NY, NOW);
    expect(w).toEqual({ kind: "closed" });
    expect(freeCancelText(w)).toBe("Not cancellable online (check-in is under 24 hours away)");
  });

  it("check-in tomorrow 6 PM, now 2 PM → still open until today 6 PM", () => {
    expect(freeCancelWindow("2026-11-07", "6:00 PM", NY, NOW)).toEqual({ kind: "open", until: "Fri, Nov 6, 6:00 PM" });
  });

  it("the cutoff minute itself is closed", () => {
    expect(freeCancelWindow("2026-11-07", "2:00 PM", NY, NOW)).toEqual({ kind: "closed" });
  });

  it("uses the airport's clock, not the device's: 2 PM in NY is 11 AM in LA", () => {
    expect(freeCancelWindow("2026-11-07", "12:00 PM", "America/Los_Angeles", NOW)).toEqual({
      kind: "open",
      until: "Fri, Nov 6, 12:00 PM",
    });
  });

  it("same-day check-in is closed even before a time is picked", () => {
    expect(freeCancelWindow("2026-11-06", "", NY, NOW)).toEqual({ kind: "closed" });
    expect(freeCancelWindow("2026-11-06", undefined, NY, NOW)).toEqual({ kind: "closed" });
  });

  it("no time picked: closed only once the day's last slot (11:30 PM) is inside 24 h", () => {
    // Check-in Nov 7; last slot 11:30 PM Nov 7 ET = Nov 8 04:30Z; cutoff Nov 7 04:30Z.
    expect(freeCancelWindow("2026-11-07", "", NY, new Date("2026-11-07T04:29:00Z"))).toEqual({ kind: "open", until: null });
    expect(freeCancelWindow("2026-11-07", "", NY, new Date("2026-11-07T04:30:00Z"))).toEqual({ kind: "closed" });
  });

  it("no time picked yet and more than a day out: the generic line", () => {
    const w = freeCancelWindow("2026-11-20", "", NY, NOW);
    expect(w).toEqual({ kind: "open", until: null });
    expect(freeCancelText(w)).toBe("Free cancellation up to 24h before check-in");
  });

  it("month and year boundaries", () => {
    expect(freeCancelWindow("2026-12-01", "8:30 AM", NY, NOW)).toEqual({ kind: "open", until: "Mon, Nov 30, 8:30 AM" });
    expect(freeCancelWindow("2027-01-01", "12:00 AM", NY, NOW)).toEqual({ kind: "open", until: "Thu, Dec 31, 12:00 AM" });
  });

  it("no zone: claims neither open nor closed, states only the rule", () => {
    const w = freeCancelWindow("2026-11-07", "9:00 AM", undefined, NOW);
    expect(w).toEqual({ kind: "unknown" });
    expect(freeCancelText(w)).toBe("Online cancellation closes 24 hours before check-in");
    expect(freeCancelWindow("2026-11-07", "9:00 AM", "Not/AZone", NOW)).toEqual({ kind: "unknown" });
  });

  it("no clock (server render): no dated cutoff, which could already be past, only the rule", () => {
    const w = freeCancelWindow("2026-11-07", "9:00 AM", NY, null);
    expect(w).toEqual({ kind: "unknown" });
    expect(freeCancelText(w)).toBe("Online cancellation closes 24 hours before check-in");
  });

  it("daylight saving: 24 real hours, like the server gate, not 'same time the day before'", () => {
    // US clocks fall back at 2 AM on Sun Nov 1, 2026. Check-in Sun 10:00 AM EST is
    // 15:00Z; 24 h earlier is Sat 15:00Z = 11:00 AM EDT.
    const before = new Date("2026-10-25T12:00:00Z");
    expect(freeCancelWindow("2026-11-01", "10:00 AM", NY, before)).toEqual({ kind: "open", until: "Sat, Oct 31, 11:00 AM" });
    // And the gate flips at that instant, not an hour later.
    expect(freeCancelWindow("2026-11-01", "10:00 AM", NY, new Date("2026-10-31T15:00:00Z"))).toEqual({ kind: "closed" });
    expect(freeCancelWindow("2026-11-01", "10:00 AM", NY, new Date("2026-10-31T14:59:00Z")).kind).toBe("open");
  });

  it("bad input degrades to the generic line", () => {
    expect(freeCancelWindow("", "9:00 AM", NY, NOW)).toEqual({ kind: "unknown" });
    expect(freeCancelWindow("11/20/2026", "9:00 AM", NY, NOW)).toEqual({ kind: "unknown" });
    expect(freeCancelWindow("2026-11-20", "25:00 PM", NY, NOW)).toEqual({ kind: "open", until: null });
  });
});

describe("showFreeCancelBadge", () => {
  it("two calendar days out and still open: shown", () => {
    expect(showFreeCancelBadge(2, freeCancelWindow("2026-11-08", "9:00 AM", NY, NOW))).toBe(true);
    // No time zone: the server refuses online cancellation, so checkout promises nothing.
    expect(showFreeCancelBadge(2, { kind: "unknown" })).toBe(false);
  });

  it("two days out in Hawaii, 20 hours out at the lot: hidden", () => {
    // 11:30 PM Fri Nov 6 in Honolulu = 4:30 AM Sat in New York; check-in Sun 12:30 AM.
    const w = freeCancelWindow("2026-11-08", "12:30 AM", NY, new Date("2026-11-07T09:30:00Z"));
    expect(w).toEqual({ kind: "closed" });
    expect(showFreeCancelBadge(2, w)).toBe(false);
  });

  it("under two days, or no date: hidden", () => {
    expect(showFreeCancelBadge(1, { kind: "open", until: null })).toBe(false);
    expect(showFreeCancelBadge(null, { kind: "unknown" })).toBe(false);
  });
});

describe("the night clocks go back, seen from any device", () => {
  const savedTz = process.env.TZ;
  afterEach(() => {
    if (savedTz === undefined) delete process.env.TZ;
    else process.env.TZ = savedTz;
  });

  // 1:30 AM happens twice in New York on Sun Nov 7, 2027: 05:30Z, then 06:30Z.
  it.each(["UTC", "America/New_York", "America/Chicago", "America/Los_Angeles", "Asia/Tokyo"])("device in %s", (deviceZone) => {
    process.env.TZ = deviceZone;
    // The device zone really changed (else this test proves nothing).
    expect(Intl.DateTimeFormat().resolvedOptions().timeZone).toBe(deviceZone);
    const at = (now: string) => freeCancelWindow("2027-11-07", "1:30 AM", NY, new Date(now));
    expect(at("2027-11-01T12:00:00Z")).toEqual({ kind: "open", until: "Sat, Nov 6, 1:30 AM" });
    expect(at("2027-11-06T05:29:00Z").kind).toBe("open");
    expect(at("2027-11-06T05:30:00Z").kind).toBe("closed");
  });

  it("never promises longer than the server gate, on any device, on both clock-change weekends", () => {
    const zones = ["America/New_York", "America/Chicago", "America/Phoenix", "America/Los_Angeles"];
    const times: [string, string][] = [["12:30 AM", "00:30"], ["1:00 AM", "01:00"], ["1:30 AM", "01:30"], ["2:00 AM", "02:00"], ["2:30 AM", "02:30"], ["3:00 AM", "03:00"]];
    // The gate's answer, as the server (UTC) works it out: the first minute it refuses.
    process.env.TZ = "UTC";
    const cases = ["2027-03-14", "2027-11-07"].flatMap((date) =>
      zones.flatMap((zone) =>
        times.map(([label, hhmm]) => {
          const stored = `${date} ${hhmm}:00`;
          let closes = Date.parse(`${date}T00:00:00Z`) - 24 * 3600_000;
          while (isCancellable(stored, zone, closes).cancellable) closes += 30 * 60_000;
          return { date, zone, label, closes };
        })
      )
    );
    for (const device of ["UTC", "America/Los_Angeles", "America/New_York", "Asia/Tokyo"]) {
      process.env.TZ = device;
      for (const { date, zone, label, closes } of cases) {
        const page = (ms: number) => freeCancelWindow(date, label, zone, new Date(ms)).kind;
        const where = `${zone} ${date} ${label} on a ${device} device`;
        expect(page(closes), where).toBe("closed");
        // The same minute everywhere, except the hour that spring skips: up to an hour early.
        const skipped = date === "2027-03-14" && zone !== "America/Phoenix" && label.startsWith("2:");
        expect(page(closes - (skipped ? 61 : 1) * 60_000), where).toBe("open");
      }
    }
  });
});

describe("checkoutCancelTerms", () => {
  const CAVEAT = "Park Guard protection plans are partly non-refundable.";
  const terms = (over: Partial<Parameters<typeof checkoutCancelTerms>[0]>) =>
    checkoutCancelTerms({ checkIn: "2026-11-09", checkInTime: "2:00 PM", timeZone: NY, parkGuardOffered: true, now: NOW, ...over });

  it("three days out: the badge", () => {
    expect(terms({}).showFreeCancellation).toBe(true);
  });

  it("tomorrow, still open: the dated cutoff, with the caveat only when Park Guard is offered", () => {
    const dated = "Free cancellation until Fri, Nov 6, 6:00 PM (lot time)";
    expect(terms({ checkIn: "2026-11-07", checkInTime: "6:00 PM" })).toEqual({
      showFreeCancellation: false,
      shortNoticeCancelText: `${dated}. ${CAVEAT}`,
      canCancelOnline: true,
    });
    expect(terms({ checkIn: "2026-11-07", checkInTime: "6:00 PM", parkGuardOffered: false }).shortNoticeCancelText).toBe(dated);
  });

  it("20 hours out: not cancellable online, and never the caveat", () => {
    for (const parkGuardOffered of [true, false]) {
      expect(terms({ checkIn: "2026-11-07", checkInTime: "10:00 AM", parkGuardOffered })).toEqual({
        showFreeCancellation: false,
        shortNoticeCancelText: "Not cancellable online (check-in is under 24 hours away)",
        canCancelOnline: false,
      });
    }
  });

  it("a zone that can't be read counts as none: the server would refuse, so no date is promised", () => {
    expect(terms({ timeZone: "Not/AZone" }).showFreeCancellation).toBe(false);
    expect(terms({ timeZone: "Not/AZone" }).canCancelOnline).toBe(false);
  });

  it("no zone: no badge, the rule alone", () => {
    const t = terms({ timeZone: undefined, parkGuardOffered: false });
    expect(t).toEqual({ showFreeCancellation: false, shortNoticeCancelText: "Online cancellation closes 24 hours before check-in", canCancelOnline: false });
  });
});
