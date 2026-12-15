import { describe, it, expect, beforeEach, vi } from "vitest";

const { contacts } = vi.hoisted(() => ({
  contacts: { update: vi.fn(), create: vi.fn(), segments: { add: vi.fn() } },
}));
vi.mock("@/lib/resend/client", () => ({ resend: { contacts }, FROM_EMAIL: "Triply <bookings@triplypro.com>" }));

import {
  classifySyncFailure,
  ContactSyncError,
  MAX_ATTEMPTS,
  segmentIdsFromEnv,
  segmentKeyFor,
  selectContactSyncs,
  upsertContact,
  type ContactGroup,
  type SyncBookingRow,
} from "../contact-sync";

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
  });

  it("existing contact: update (never touching unsubscribed or clearing a name), then add to the segment", async () => {
    contacts.update.mockResolvedValue({ data: { id: "c1" }, error: null });
    contacts.segments.add.mockResolvedValue({ data: { id: "s" }, error: null });
    await upsertContact(group, "seg-ewr");
    expect(contacts.update).toHaveBeenCalledWith({ email: "guest@example.com", firstName: "Sam", properties: group.properties });
    expect(contacts.segments.add).toHaveBeenCalledWith({ email: "guest@example.com", segmentId: "seg-ewr" });
    expect(contacts.create).not.toHaveBeenCalled();
  });

  it("new contact: create with the segment", async () => {
    contacts.update.mockResolvedValue({ data: null, error: { message: "Contact not found", statusCode: 404, name: "not_found" } });
    contacts.create.mockResolvedValue({ data: { id: "c1" }, error: null });
    await upsertContact(group, "seg-ewr");
    expect(contacts.create).toHaveBeenCalledWith({
      email: "guest@example.com",
      firstName: "Sam",
      properties: group.properties,
      segments: [{ id: "seg-ewr" }],
    });
    expect(contacts.segments.add).not.toHaveBeenCalled();
  });

  it("already in the segment is fine", async () => {
    contacts.update.mockResolvedValue({ data: { id: "c1" }, error: null });
    contacts.segments.add.mockResolvedValue({ data: null, error: { message: "exists", statusCode: 409, name: "validation_error" } });
    await expect(upsertContact(group, "seg-ewr")).resolves.toBeUndefined();
  });

  it("Resend errors surface with their status (Resend resolves { error }, never throws)", async () => {
    contacts.update.mockResolvedValue({ data: null, error: { message: "Too many", statusCode: 429, name: "rate_limit_exceeded" } });
    const err = await upsertContact(group, "seg-ewr").catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ContactSyncError);
    expect(classifySyncFailure(err)).toBe("retry");
  });
});
