import { describe, it, expect } from "vitest";
import { ReslabError } from "@/lib/reslab/client";
import { isSelfReportingAirportPageError } from "../data";

/**
 * The airport page's throttled circuit-breaker errors. The airport page and the
 * blog price card both skip their own Sentry capture for exactly these, so a
 * case wrongly added would hide a real failure, and one wrongly dropped would
 * flood Sentry once per request.
 */
describe("isSelfReportingAirportPageError", () => {
  it.each([
    ["the location-list backoff", { locationListBackoff: true }],
    ["ResLab down while direct lots still served", { reslabUnavailableDirectServed: true }],
    ["the direct-lot read failed", { directLotsReadFailed: true }],
  ])("is true for %s", (_name, details) => {
    expect(isSelfReportingAirportPageError(new ReslabError(503, "x", details))).toBe(true);
  });

  it.each([
    ["a plain Error", new Error("TypeError in searchParking")],
    ["a bare ReslabError", new ReslabError(500, "ResLab 500")],
    ["a ReslabError with other details", new ReslabError(500, "x", { status: 500 })],
    ["a ReslabError with null details", new ReslabError(500, "x", null)],
    ["the circuit-breaker key on a plain Error", Object.assign(new Error("x"), { details: { locationListBackoff: true } })],
    ["a non-error", "locationListBackoff"],
  ])("is false for %s", (_name, err) => {
    expect(isSelfReportingAirportPageError(err)).toBe(false);
  });
});
