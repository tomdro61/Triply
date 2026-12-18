import { describe, it, expect, beforeEach, vi } from "vitest";

const { contacts } = vi.hoisted(() => ({
  contacts: { update: vi.fn(), create: vi.fn(), get: vi.fn(), list: vi.fn(), segments: { add: vi.fn(), remove: vi.fn() } },
}));
vi.mock("@/lib/resend/client", () => ({ resend: { contacts }, FROM_EMAIL: "Triply <bookings@triplypro.com>" }));
const { sleep } = vi.hoisted(() => ({ sleep: vi.fn<(ms: number) => Promise<void>>(async () => {}) }));
vi.mock("@/lib/trip-emails/sleep", () => ({ sleep }));

import {
  classifySyncFailure,
  ContactSyncError,
  createPacer,
  isPathSafeEmail,
  MAX_ATTEMPTS,
  planCleanup,
  pushUnsubscribe,
  RATE_LIMIT_BACKOFF_MS,
  readResendSubscription,
  listResendUnsubscribed,
  removeFromOurSegments,
  segmentIdsFromEnv,
  segmentKeyFor,
  selectContactSyncs,
  upsertContact,
  type ContactGroup,
  type SyncedRow,
  type SegmentIds,
  type SyncBookingRow,
} from "../contact-sync";

const SEGMENTS: SegmentIds = { ewr: "seg-ewr", lax: "seg-lax", general: "seg-general" };

let n = 0;
function row(o: Partial<SyncBookingRow> = {}): SyncBookingRow {
  n++;
  return {
    id: `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`,
    status: "confirmed",
    cancelState: null,
    checkIn: "2026-12-20T10:00:00",
    checkOut: "2026-12-24T18:00:00",
    airportCode: "EWR",
    reslabLocationId: 10,
    livemode: true,
    email: `guest${n}@example.com`,
    firstName: "Sam",
    lastName: "Lee",
    ...o,
  };
}

describe("segments", () => {
  it("EWR and LAX get their own segment, everything else general", () => {
    expect(segmentKeyFor("EWR")).toBe("ewr");
    expect(segmentKeyFor("lax")).toBe("lax");
    expect(segmentKeyFor("JFK")).toBe("general");
    expect(segmentKeyFor("RESLAB")).toBe("general");
    expect(segmentKeyFor(null)).toBe("general");
  });

  it("ids come from env, all three required", () => {
    const env = { RESEND_SEGMENT_EWR: "a", RESEND_SEGMENT_LAX: "b", RESEND_SEGMENT_GENERAL: "c" };
    expect(segmentIdsFromEnv(env)).toEqual({ ewr: "a", lax: "b", general: "c" });
    expect(segmentIdsFromEnv({ ...env, RESEND_SEGMENT_LAX: " " })).toBeNull();
    expect(segmentIdsFromEnv({})).toBeNull();
  });
});

describe("selectContactSyncs", () => {
  it("one contact with names, properties and segment", () => {
    const r = row();
    const s = selectContactSyncs([r], [], {});
    expect(s.groups).toEqual([
      {
        email: r.email,
        firstName: "Sam",
        lastName: "Lee",
        segment: "ewr",
        properties: { airport_code: "EWR", last_checkin: "2026-12-20", last_checkout: "2026-12-24" },
        bookingIds: [r.id],
        attempts: 0,
      },
    ]);
  });

  it("no airport_code property for an airport we don't sell", () => {
    expect(selectContactSyncs([row({ airportCode: "RESLAB" })], [], {}).groups[0].properties).not.toHaveProperty("airport_code");
  });

  it("skips test-mode bookings (only live is synced), keeps pre-034 NULL", () => {
    const s = selectContactSyncs([row({ livemode: false }), row({ livemode: null })], [], {});
    expect(s.skipped.testMode).toBe(1);
    expect(s.groups).toHaveLength(1);
  });

  it.each(["cancelled", "refunded", "disputed", "payment_failed"])("skips status %s", (status) => {
    expect(selectContactSyncs([row({ status })], [], {}).skipped.notEligible).toBe(1);
  });

  it("skips mid-cancellation, disputes on record, test lots, opt-outs and bad addresses", () => {
    const d = row();
    const s = selectContactSyncs(
      [row({ cancelState: "claimed" }), d, row({ reslabLocationId: 196 }), row({ email: "Out@Example.com" }), row({ email: "nope" })],
      [],
      { disputedBookingIds: new Set([d.id]), testLocationIds: new Set([196]), suppressed: new Set(["out@example.com"]) }
    );
    expect(s.skipped).toMatchObject({ cancelling: 1, disputed: 1, testLot: 1, optedOut: 1, noEmail: 1 });
    expect(s.groups).toHaveLength(0);
  });

  it("ledger: synced and failed are done, retry until MAX_ATTEMPTS", () => {
    const [a, b, c, d] = [row(), row(), row(), row()];
    const s = selectContactSyncs(
      [a, b, c, d],
      [
        { bookingId: a.id, status: "synced", attempts: 1 },
        { bookingId: b.id, status: "failed", attempts: 1 },
        { bookingId: c.id, status: "retry", attempts: 2 },
        { bookingId: d.id, status: "retry", attempts: MAX_ATTEMPTS },
      ],
      {}
    );
    expect(s.skipped).toMatchObject({ alreadySynced: 1, failed: 1, outOfAttempts: 1 });
    expect(s.groups.map((g) => [g.bookingIds, g.attempts])).toEqual([[[c.id], 2]]);
  });

  it("one upsert per address; the latest trip speaks for it", () => {
    const early = row({ email: "Same@example.com", airportCode: "EWR", checkIn: "2026-12-20T10:00:00", firstName: "Old" });
    const late = row({ email: "same@example.com", airportCode: "LAX", checkIn: "2027-01-05T08:00:00", checkOut: "2027-01-09T08:00:00", firstName: "New" });
    const s = selectContactSyncs([late, early], [], {});
    expect(s.groups).toHaveLength(1);
    expect(s.groups[0]).toMatchObject({
      email: "same@example.com",
      firstName: "New",
      segment: "lax",
      properties: { airport_code: "LAX", last_checkin: "2027-01-05", last_checkout: "2027-01-09" },
    });
    expect(s.groups[0].bookingIds.sort()).toEqual([early.id, late.id].sort());
  });
  it("a later trip synced inside this run's window still speaks for the address (not moved back by an earlier new booking)", () => {
    const syncedLater = row({ email: "e@example.com", airportCode: "EWR", checkIn: "2027-03-01T09:00:00", checkOut: "2027-03-05T09:00:00" });
    const newEarlier = row({ email: "e@example.com", airportCode: "LAX", checkIn: "2027-01-10T09:00:00", checkOut: "2027-01-12T09:00:00" });
    const s = selectContactSyncs([syncedLater, newEarlier], [{ bookingId: syncedLater.id, status: "synced", attempts: 1 }], {});
    expect(s.skipped.alreadySynced).toBe(1);
    expect(s.groups).toHaveLength(1);
    expect(s.groups[0]).toMatchObject({
      segment: "ewr",
      properties: { airport_code: "EWR", last_checkin: "2027-03-01", last_checkout: "2027-03-05" },
      bookingIds: [newEarlier.id],
    });
  });
  it("held bookings that are not eligible (cancelled) never speak for the address", () => {
    const cancelledLater = row({ email: "f@example.com", status: "cancelled", airportCode: "EWR", checkIn: "2027-03-01T09:00:00" });
    const newEarlier = row({ email: "f@example.com", airportCode: "LAX", checkIn: "2027-01-10T09:00:00", checkOut: "2027-01-12T09:00:00" });
    const s = selectContactSyncs([cancelledLater, newEarlier], [{ bookingId: cancelledLater.id, status: "synced", attempts: 1 }], {});
    expect(s.groups[0]).toMatchObject({ segment: "lax", properties: { last_checkin: "2027-01-10" } });
  });
  it("earlier trips from priorTrips count; a cancelled one is left out by the route, not here", () => {
    const newEarlier = row({ email: "g@example.com", airportCode: "EWR", checkIn: "2026-12-20T10:00:00" });
    const s = selectContactSyncs([newEarlier], [], {
      priorTrips: [{ email: "g@example.com", checkIn: "2027-01-05T08:00:00", checkOut: "2027-01-09T08:00:00", airportCode: "LAX" }],
    });
    expect(s.groups[0]).toMatchObject({ segment: "lax", properties: { airport_code: "LAX", last_checkin: "2027-01-05" } });
  });
});

describe("classifySyncFailure", () => {
  it.each([
    [429, "retry"],
    [500, "retry"],
    [409, "retry"],
    [undefined, "retry"],
    [401, "config"],
    [403, "config"],
    [422, "permanent"],
    [400, "permanent"],
  ] as const)("%s → %s", (code, kind) => {
    expect(classifySyncFailure(new ContactSyncError("x", code, undefined))).toBe(kind);
  });
  it("an unknown throw is transient", () => {
    expect(classifySyncFailure(new Error("boom"))).toBe("retry");
  });
});

describe("upsertContact", () => {
  const group: ContactGroup = {
    email: "guest@example.com",
    firstName: "Sam",
    lastName: null,
    segment: "ewr",
    properties: { airport_code: "EWR", last_checkin: "2026-12-20", last_checkout: "2026-12-24" },
    bookingIds: ["b1"],
    attempts: 0,
  };
  beforeEach(() => {
    contacts.update.mockReset();
    contacts.create.mockReset();
    contacts.segments.add.mockReset();
    contacts.segments.remove.mockReset().mockResolvedValue({ data: { id: "s", deleted: true }, error: null });
  });

  it("existing contact: update (never touching unsubscribed or clearing a name), then add to the segment", async () => {
    contacts.update.mockResolvedValue({ data: { id: "c1" }, error: null });
    contacts.segments.add.mockResolvedValue({ data: { id: "s" }, error: null });
    await upsertContact(group, SEGMENTS);
    expect(contacts.update).toHaveBeenCalledWith({ email: "guest@example.com", firstName: "Sam", properties: group.properties });
    expect(contacts.segments.add).toHaveBeenCalledWith({ email: "guest@example.com", segmentId: "seg-ewr" });
    expect(contacts.create).not.toHaveBeenCalled();
  });

  it("existing contact: one of our segments only — taken out of the other two, after the add", async () => {
    const order: string[] = [];
    contacts.update.mockResolvedValue({ data: { id: "c1" }, error: null });
    contacts.segments.add.mockImplementation(async () => {
      order.push("add");
      return { data: { id: "s" }, error: null };
    });
    contacts.segments.remove.mockImplementation(async (o: { segmentId: string }) => {
      order.push(`remove:${o.segmentId}`);
      // Not a member of LAX: Resend says not found — the outcome we wanted.
      return o.segmentId === "seg-lax"
        ? { data: null, error: { message: "not found", statusCode: 404, name: "not_found" } }
        : { data: { id: "s", deleted: true }, error: null };
    });
    await upsertContact(group, SEGMENTS);
    expect(order).toEqual(["add", "remove:seg-lax", "remove:seg-general"]);
  });

  it("existing contact with recorded segments: leaves only those (a segment made by hand is never touched)", async () => {
    contacts.update.mockResolvedValue({ data: { id: "c1" }, error: null });
    contacts.segments.add.mockResolvedValue({ data: { id: "s" }, error: null });
    await upsertContact(group, SEGMENTS, ["seg-lax", "seg-ewr"]);
    expect(contacts.segments.remove.mock.calls.map((c) => c[0].segmentId)).toEqual(["seg-lax"]);
    contacts.segments.remove.mockClear();
    await upsertContact(group, SEGMENTS, ["seg-ewr"]);
    expect(contacts.segments.remove).not.toHaveBeenCalled();
  });

  it("a failed removal surfaces (retried next run; the contact is never left in no segment)", async () => {
    contacts.update.mockResolvedValue({ data: { id: "c1" }, error: null });
    contacts.segments.add.mockResolvedValue({ data: { id: "s" }, error: null });
    contacts.segments.remove.mockResolvedValue({ data: null, error: { message: "down", statusCode: 503, name: "application_error" } });
    const err = await upsertContact(group, SEGMENTS).catch((e: unknown) => e);
    expect(classifySyncFailure(err)).toBe("retry");
  });

  it("new contact: create with the segment", async () => {
    contacts.update.mockResolvedValue({ data: null, error: { message: "Contact not found", statusCode: 404, name: "not_found" } });
    contacts.create.mockResolvedValue({ data: { id: "c1" }, error: null });
    await upsertContact(group, SEGMENTS);
    expect(contacts.create).toHaveBeenCalledWith({
      email: "guest@example.com",
      firstName: "Sam",
      properties: group.properties,
      segments: [{ id: "seg-ewr" }],
    });
    expect(contacts.segments.add).not.toHaveBeenCalled();
    expect(contacts.segments.remove).not.toHaveBeenCalled();
  });

  it("already in the segment is fine", async () => {
    contacts.update.mockResolvedValue({ data: { id: "c1" }, error: null });
    contacts.segments.add.mockResolvedValue({ data: null, error: { message: "exists", statusCode: 409, name: "validation_error" } });
    await expect(upsertContact(group, SEGMENTS)).resolves.toBeUndefined();
  });

  it("Resend errors surface with their status (Resend resolves { error }, never throws)", async () => {
    contacts.update.mockResolvedValue({ data: null, error: { message: "Too many", statusCode: 429, name: "rate_limit_exceeded" } });
    const err = await upsertContact(group, SEGMENTS).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ContactSyncError);
    expect(classifySyncFailure(err)).toBe("retry");
  });
});

describe("Resend opt-out helpers", () => {
  beforeEach(() => {
    contacts.update.mockReset();
    contacts.get.mockReset();
    contacts.segments.remove.mockReset();
  });

  it("pushUnsubscribe sets unsubscribed: true; no contact in Resend is fine", async () => {
    contacts.update.mockResolvedValueOnce({ data: { id: "c1" }, error: null });
    await pushUnsubscribe("a@example.com");
    expect(contacts.update).toHaveBeenCalledWith({ email: "a@example.com", unsubscribed: true });
    contacts.update.mockResolvedValueOnce({ data: null, error: { message: "nope", statusCode: 404, name: "not_found" } });
    await expect(pushUnsubscribe("b@example.com")).resolves.toBeUndefined();
    contacts.update.mockResolvedValueOnce({ data: null, error: { message: "bad key", statusCode: 401, name: "invalid_api_key" } });
    expect(classifySyncFailure(await pushUnsubscribe("c@example.com").catch((e: unknown) => e))).toBe("config");
  });

  it("removeFromOurSegments leaves only the recorded segment(s) of ours; ignores ids that are not ours", async () => {
    contacts.segments.remove.mockResolvedValue({ data: { id: "s", deleted: true }, error: null });
    await removeFromOurSegments("a@example.com", SEGMENTS, ["seg-lax", "seg-lax", "seg-made-by-hand"]);
    expect(contacts.segments.remove.mock.calls.map((c) => c[0].segmentId)).toEqual(["seg-lax"]);
  });

  it("a 429 is repeated once after a back-off (no attempt used); a second 429 surfaces as retry", async () => {
    sleep.mockClear();
    contacts.update
      .mockResolvedValueOnce({ data: null, error: { message: "slow down", statusCode: 429, name: "rate_limit_exceeded" } })
      .mockResolvedValueOnce({ data: { id: "c1" }, error: null });
    await pushUnsubscribe("a@example.com");
    expect(contacts.update).toHaveBeenCalledTimes(2);
    expect(sleep.mock.calls.some((c) => c[0] === 1_000)).toBe(true);
    contacts.update.mockReset().mockResolvedValue({ data: null, error: { message: "slow down", statusCode: 429, name: "rate_limit_exceeded" } });
    const err = await pushUnsubscribe("a@example.com").catch((e: unknown) => e);
    expect(contacts.update).toHaveBeenCalledTimes(2);
    expect(classifySyncFailure(err)).toBe("retry");
  });

  it("listResendUnsubscribed pages through every contact and keeps only the unsubscribed ones, lowercased", async () => {
    contacts.list
      .mockResolvedValueOnce({ data: { has_more: true, data: [{ id: "c1", email: "A@x.com", unsubscribed: true }, { id: "c2", email: "b@x.com", unsubscribed: false }] }, error: null })
      .mockResolvedValueOnce({ data: { has_more: false, data: [{ id: "c3", email: "c@x.com", unsubscribed: true }] }, error: null });
    expect(await listResendUnsubscribed(5)).toEqual({ emails: ["a@x.com", "c@x.com"], complete: true });
    expect(contacts.list.mock.calls[1][0]).toEqual({ limit: 100, after: "c2" });
    contacts.list.mockReset().mockResolvedValue({ data: { has_more: true, data: [{ id: "c9", email: "d@x.com", unsubscribed: true }] }, error: null });
    expect(await listResendUnsubscribed(2)).toEqual({ emails: ["d@x.com"], complete: false, stoppedFor: "pages" });
    contacts.list.mockReset().mockResolvedValue({ data: null, error: { message: "down", statusCode: 503, name: "application_error" } });
    await expect(listResendUnsubscribed(2)).rejects.toThrow(/contact list/);
  });

  it("removeFromOurSegments leaves all three of ours", async () => {
    contacts.segments.remove.mockResolvedValue({ data: { id: "s", deleted: true }, error: null });
    await removeFromOurSegments("a@example.com", SEGMENTS);
    expect(contacts.segments.remove.mock.calls.map((c) => c[0].segmentId)).toEqual(["seg-ewr", "seg-lax", "seg-general"]);
  });

  it("readResendSubscription: unsubscribed / subscribed / absent / unknown (never throws)", async () => {
    contacts.get.mockResolvedValueOnce({ data: { id: "c", email: "a@example.com", unsubscribed: true }, error: null });
    expect((await readResendSubscription("a@example.com")).state).toBe("unsubscribed");
    contacts.get.mockResolvedValueOnce({ data: { id: "c", email: "a@example.com", unsubscribed: false }, error: null });
    expect((await readResendSubscription("a@example.com")).state).toBe("subscribed");
    contacts.get.mockResolvedValueOnce({ data: null, error: { message: "nope", statusCode: 404, name: "not_found" } });
    expect((await readResendSubscription("a@example.com")).state).toBe("absent");
    contacts.get.mockResolvedValueOnce({ data: null, error: { message: "down", statusCode: 500, name: "application_error" } });
    expect((await readResendSubscription("a@example.com")).state).toBe("unknown");
    contacts.get.mockRejectedValueOnce(new Error("network"));
    expect((await readResendSubscription("a@example.com")).state).toBe("unknown");
    contacts.get.mockResolvedValueOnce({ data: { id: "c", email: "a@example.com" }, error: null });
    expect((await readResendSubscription("a@example.com")).state).toBe("unknown");
  });

  it("readResendSubscription: a 429 waits ~1 s and reads once more", async () => {
    sleep.mockClear();
    const limited = { data: null, error: { message: "Too many requests", statusCode: 429, name: "rate_limit_exceeded" } };
    contacts.get.mockResolvedValueOnce(limited).mockResolvedValueOnce({ data: { id: "c", unsubscribed: true }, error: null });
    expect((await readResendSubscription("a@example.com")).state).toBe("unsubscribed");
    expect(sleep).toHaveBeenCalledWith(RATE_LIMIT_BACKOFF_MS);
    expect(RATE_LIMIT_BACKOFF_MS).toBeGreaterThanOrEqual(1000);
    expect(contacts.get).toHaveBeenCalledTimes(2);
    // Still limited on the re-read: unknown (the caller does not send), no third call.
    contacts.get.mockReset();
    contacts.get.mockResolvedValue(limited);
    expect((await readResendSubscription("a@example.com")).state).toBe("unknown");
    expect(contacts.get).toHaveBeenCalledTimes(2);
  });
});

describe("addresses the Resend SDK can't put in a URL path", () => {
  // The SDK builds `/contacts/${email}` unencoded (resend 6.x dist/index.mjs).
  const unsafe = ["a#b@example.com", "a?b@example.com", "a/b@example.com", "a%40b@example.com", "a b@example.com", "a\\b@example.com"];

  beforeEach(() => {
    contacts.update.mockReset();
    contacts.get.mockReset();
    contacts.segments.add.mockReset();
    contacts.segments.remove.mockReset();
    // A mis-routed path would 404 — which must NOT read as "no contact" / done.
    const notFound = { data: null, error: { message: "nope", statusCode: 404, name: "not_found" } };
    contacts.update.mockResolvedValue(notFound);
    contacts.get.mockResolvedValue(notFound);
    contacts.segments.remove.mockResolvedValue(notFound);
  });

  it("isPathSafeEmail", () => {
    for (const e of unsafe) expect(isPathSafeEmail(e)).toBe(false);
    for (const e of ["a@example.com", "first.last+tag@example.co.uk", "o'neil_x-y@example.com"]) expect(isPathSafeEmail(e)).toBe(true);
  });

  it("precheck → unknown, never calling Resend", async () => {
    for (const e of unsafe) expect((await readResendSubscription(e)).state).toBe("unknown");
    expect(contacts.get).not.toHaveBeenCalled();
  });

  it("unsubscribe / segment removal / upsert throw a PERMANENT error instead of treating the 404 as done", async () => {
    for (const e of unsafe) {
      expect(classifySyncFailure(await pushUnsubscribe(e).catch((x: unknown) => x))).toBe("permanent");
      expect(classifySyncFailure(await removeFromOurSegments(e, SEGMENTS).catch((x: unknown) => x))).toBe("permanent");
      const g: ContactGroup = { email: e, firstName: null, lastName: null, segment: "general", properties: {}, bookingIds: ["b"], attempts: 0 };
      expect(classifySyncFailure(await upsertContact(g, SEGMENTS).catch((x: unknown) => x))).toBe("permanent");
    }
    expect(contacts.update).not.toHaveBeenCalled();
    expect(contacts.segments.remove).not.toHaveBeenCalled();
  });

  it("the sync skips them (counted), so they never reach Resend", () => {
    const s = selectContactSyncs([row({ email: "a#b@example.com" }), row()], [], {});
    expect(s.skipped.unsafeAddress).toBe(1);
    expect(s.groups).toHaveLength(1);
  });
});

describe("createPacer", () => {
  it("spaces calls by at least the gap", async () => {
    sleep.mockClear();
    const now = vi.spyOn(Date, "now");
    now.mockReturnValue(10_000);
    const p = createPacer(1_000);
    await p.wait(); // first call: no wait
    expect(sleep).not.toHaveBeenCalled();
    now.mockReturnValue(10_300);
    await p.wait();
    expect(sleep).toHaveBeenCalledWith(700);
    now.mockReturnValue(20_000);
    sleep.mockClear();
    await p.wait(); // long after: no wait
    expect(sleep).not.toHaveBeenCalled();
    now.mockRestore();
  });
});

describe("createPacer — callers that arrive together", () => {
  it("each gets its own slot (no two calls in the same instant)", async () => {
    sleep.mockClear();
    const now = vi.spyOn(Date, "now");
    now.mockReturnValue(50_000);
    const p = createPacer(550);
    await Promise.all([p.wait(), p.wait(), p.wait()]);
    expect(sleep.mock.calls.map((c) => c[0])).toEqual([550, 1100]);
    now.mockRestore();
  });

  it("a clock that jumped backwards never makes a caller wait more than the queue cap", async () => {
    sleep.mockClear();
    const now = vi.spyOn(Date, "now");
    const p = createPacer(550);
    now.mockReturnValue(100_000);
    await p.wait();
    now.mockReturnValue(40_000); // 60 s back
    await p.wait();
    expect(sleep.mock.calls.every((c) => c[0] <= 8 * 550)).toBe(true);
    now.mockRestore();
  });
});

describe("listResendUnsubscribed — time limit", () => {
  it("stops before a page it has no time for and says so", async () => {
    contacts.list.mockReset();
    contacts.list.mockResolvedValueOnce({ data: { has_more: true, data: [{ id: "c1", email: "a@x.com", unsubscribed: true }] }, error: null });
    let pages = 0;
    const r = await listResendUnsubscribed(5, () => pages++ < 1);
    expect(r).toEqual({ emails: ["a@x.com"], complete: false, stoppedFor: "time" });
    expect(contacts.list).toHaveBeenCalledTimes(1);
  });
});

describe("planCleanup", () => {
  const row = (bookingId: string, email: string, o: Partial<SyncedRow> = {}): SyncedRow => ({
    bookingId,
    email,
    segmentId: null,
    unsubscribePushed: false,
    withdrawn: false,
    ...o,
  });

  it("an opted-out address is unsubscribed in Resend, once", () => {
    const p = planCleanup([row("b1", "out@example.com"), row("b2", "out@example.com"), row("b3", "stay@example.com")], new Map(), new Set(), new Set(["out@example.com"]));
    expect(p.unsubscribe).toEqual([{ email: "out@example.com", reason: "opted_out" }]);
    expect(p.removeFromSegments).toEqual([]);
    // Already pushed: nothing to do.
    const again = planCleanup([row("b1", "out@example.com", { unsubscribePushed: true })], new Map(), new Set(), new Set(["out@example.com"]));
    expect(again.unsubscribe).toEqual([]);
  });

  it("a dispute (status or disputes row) unsubscribes the address", () => {
    expect(planCleanup([row("b1", "a@example.com")], new Map([["b1", "disputed"]]), new Set(), new Set()).unsubscribe).toEqual([
      { email: "a@example.com", reason: "disputed" },
    ]);
    expect(planCleanup([row("b1", "a@example.com")], new Map(), new Set(["b1"]), new Set()).unsubscribe).toEqual([
      { email: "a@example.com", reason: "disputed" },
    ]);
  });

  it("every synced booking cancelled/refunded: out of our segments (not unsubscribed)", () => {
    const p = planCleanup(
      [row("b1", "a@example.com"), row("b2", "a@example.com", { withdrawn: true })],
      new Map([["b1", "cancelled"], ["b2", "refunded"]]),
      new Set(),
      new Set()
    );
    expect(p.unsubscribe).toEqual([]);
    expect(p.removeFromSegments).toEqual([{ email: "a@example.com", bookingIds: ["b1"], segmentIds: [] }]);
  });

  it("a row whose attempt did not finish (no segment) makes the membership unknown: all of ours", () => {
    const p = planCleanup(
      [row("b1", "a@example.com", { segmentId: "seg-ewr" }), row("b2", "a@example.com", { segmentId: null })],
      new Map([["b1", "cancelled"], ["b2", "refunded"]]),
      new Set(),
      new Set()
    );
    expect(p.removeFromSegments).toEqual([{ email: "a@example.com", bookingIds: ["b1", "b2"], segmentIds: [] }]);
    const known = planCleanup([row("b1", "a@example.com", { segmentId: "seg-ewr" })], new Map([["b1", "cancelled"]]), new Set(), new Set());
    expect(known.removeFromSegments[0].segmentIds).toEqual(["seg-ewr"]);
  });

  it("a cancelled booking of an address with another valid one: the contact stays; the row is only marked", () => {
    const p = planCleanup(
      [row("b1", "a@example.com"), row("b2", "a@example.com")],
      new Map([["b1", "cancelled"], ["b2", "confirmed"]]),
      new Set(),
      new Set()
    );
    expect(p.removeFromSegments).toEqual([]);
    expect(p.withdrawOnly).toEqual(["b1"]);
  });

  it("'another valid booking' is the booking's CURRENT status, whatever its age — not a time window", () => {
    // b2 was synced long ago and cancelled long ago, but withdrawn_at was never
    // stamped: it is not valid, so the address leaves our segments.
    const p = planCleanup(
      [row("b1", "a@example.com"), row("b2", "a@example.com")],
      new Map([["b1", "refunded"], ["b2", "cancelled"]]),
      new Set(),
      new Set()
    );
    expect(p.removeFromSegments).toEqual([{ email: "a@example.com", bookingIds: ["b1", "b2"], segmentIds: [] }]);
    // A booking whose status was not found (row gone) is not "valid" either.
    const q = planCleanup([row("b1", "a@example.com"), row("b9", "a@example.com")], new Map([["b1", "cancelled"]]), new Set(), new Set());
    expect(q.removeFromSegments).toEqual([{ email: "a@example.com", bookingIds: ["b1"], segmentIds: [] }]);
  });

  it("removal names only the segment(s) the address's rows recorded", () => {
    const p = planCleanup(
      [row("b1", "a@example.com", { segmentId: "seg-ewr" }), row("b2", "a@example.com", { segmentId: "seg-lax" })],
      new Map([["b1", "cancelled"], ["b2", "refunded"]]),
      new Set(),
      new Set()
    );
    expect(p.removeFromSegments).toEqual([{ email: "a@example.com", bookingIds: ["b1", "b2"], segmentIds: ["seg-ewr", "seg-lax"] }]);
  });

  it("a booking past CONSENT_MONTHS counts as ended: with no other valid one, the address leaves our segments", () => {
    const p = planCleanup(
      [row("b1", "a@example.com", { segmentId: "seg-ewr" })],
      new Map([["b1", "completed"]]),
      new Set(),
      new Set(),
      new Set(["b1"])
    );
    expect(p.unsubscribe).toEqual([]);
    expect(p.removeFromSegments).toEqual([{ email: "a@example.com", bookingIds: ["b1"], segmentIds: ["seg-ewr"] }]);
    // A newer valid booking keeps the contact; the old row is only marked.
    const q = planCleanup(
      [row("b1", "a@example.com"), row("b2", "a@example.com")],
      new Map([["b1", "completed"], ["b2", "confirmed"]]),
      new Set(),
      new Set(),
      new Set(["b1"])
    );
    expect(q.removeFromSegments).toEqual([]);
    expect(q.withdrawOnly).toEqual(["b1"]);
  });

  it("a withdrawn booking of an address already unsubscribed in Resend is only marked (leaves the sweep for good)", () => {
    const p = planCleanup(
      [row("b1", "a@example.com", { unsubscribePushed: true })],
      new Map([["b1", "cancelled"]]),
      new Set(),
      new Set(["a@example.com"])
    );
    expect(p).toEqual({ unsubscribe: [], removeFromSegments: [], withdrawOnly: ["b1"] });
  });

  it("the same row found by two reads counts once", () => {
    const p = planCleanup([row("b1", "a@example.com"), row("b1", "a@example.com")], new Map([["b1", "cancelled"]]), new Set(), new Set());
    expect(p.removeFromSegments).toEqual([{ email: "a@example.com", bookingIds: ["b1"], segmentIds: [] }]);
  });

  it("nothing withdrawn, nothing opted out: no work", () => {
    expect(planCleanup([row("b1", "a@example.com")], new Map(), new Set(), new Set())).toEqual({
      unsubscribe: [],
      removeFromSegments: [],
      withdrawOnly: [],
    });
  });
});
