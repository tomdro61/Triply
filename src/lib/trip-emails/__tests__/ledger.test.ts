import { describe, it, expect, beforeEach, vi } from "vitest";

const { db, captureMessage } = await vi.hoisted(async () => {
  const { FakeSupabase } = await import("@/lib/booking/__tests__/supabase-fake");
  return { db: new FakeSupabase(), captureMessage: vi.fn() };
});
vi.mock("@/lib/supabase/server", () => ({ createAdminClient: async () => db }));
vi.mock("@/lib/resend/client", () => ({ resend: { emails: { send: vi.fn() } }, FROM_EMAIL: "Triply <bookings@triplypro.com>" }));
vi.mock("@/lib/trip-emails/sleep", () => ({ sleep: vi.fn(async () => {}) }));
vi.mock("@sentry/nextjs", () => ({
  captureMessage,
  captureException: vi.fn(),
  withScope: (fn: (scope: unknown) => void) =>
    fn({ setFingerprint: vi.fn(), setTag: vi.fn(), setContext: vi.fn(), setLevel: vi.fn(), setExtras: vi.fn() }),
  flush: vi.fn().mockResolvedValue(true),
}));

import { createAdminClient } from "@/lib/supabase/server";
import { sendAll, sweepStaleClaims, type TripCandidateBase } from "../ledger";

const CTX = { label: "pre-trip-reminder", endpoint: "/api/cron/pre-trip-reminder" };
const NOW = Date.parse("2026-12-15T23:05:00Z");
const built = { subject: "s", html: "<p>h</p>", text: "t" };
const cand = (n: number): TripCandidateBase => ({ bookingId: `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`, email: `g${n}@example.com` });

beforeEach(() => {
  db.clearFailures();
  db.tables = { trip_emails: [], review_emails: [], checkout_recovery_emails: [] };
  captureMessage.mockReset();
});

const newSend = () => vi.fn(async (_kind: string, _c: TripCandidateBase, _b: typeof built) => {});
async function run(candidates: TripCandidateBase[], send = newSend()) {
  const r = await sendAll({
    supabase: await createAdminClient(),
    kind: "pre_trip",
    live: true,
    candidates,
    maxSends: 40,
    startedMs: Date.now(),
    build: () => built,
    send,
    ctx: CTX,
    report: {},
    guestDrift: false,
  });
  return { r, send };
}

describe("claim lock", () => {
  it("a booking another run has claimed is never sent twice (UNIQUE (booking_id, kind))", async () => {
    const c = cand(1);
    // An overlapping run holds the claim (status claimed, not retry).
    db.tables.trip_emails.push({ id: "other", booking_id: c.bookingId, kind: "pre_trip", email: c.email, livemode: true, status: "claimed", attempts: 1 });
    const { r, send } = await run([c]);
    expect(send).not.toHaveBeenCalled();
    expect(r.body).toMatchObject({ sent: 0, alreadyClaimed: 1 });
    expect(db.tables.trip_emails).toHaveLength(1);
  });

  it("two runs at once: exactly one email per booking", async () => {
    const send = newSend();
    const cs = [cand(1), cand(2), cand(3)];
    await Promise.all([run(cs, send), run(cs, send)]);
    expect(send).toHaveBeenCalledTimes(3);
    expect(new Set(send.mock.calls.map((c) => c[1].bookingId)).size).toBe(3);
  });

  it("the other mode's retry row is never re-claimed", async () => {
    const c = cand(1);
    db.tables.trip_emails.push({ id: "test", booking_id: c.bookingId, kind: "pre_trip", email: c.email, livemode: false, status: "retry", attempts: 1 });
    const { send } = await run([c]);
    expect(send).not.toHaveBeenCalled();
  });
});

describe("sweepStaleClaims", () => {
  const old = new Date(NOW - 6 * 3_600_000).toISOString();
  it("releases this mode's stale never-sent claims, alarms the ones that reached Resend, ignores the other mode's", async () => {
    db.tables.trip_emails.push(
      { id: "a", booking_id: "b-a", kind: "pre_trip", livemode: true, status: "claimed", claimed_at: old, send_started_at: null },
      { id: "b", booking_id: "b-b", kind: "pre_trip", livemode: true, status: "claimed", claimed_at: old, send_started_at: old },
      { id: "c", booking_id: "b-c", kind: "pre_trip", livemode: false, status: "claimed", claimed_at: old, send_started_at: null },
      { id: "d", booking_id: "b-d", kind: "pre_trip", livemode: false, status: "claimed", claimed_at: old, send_started_at: old },
      { id: "e", booking_id: "b-e", kind: "next_trip", livemode: true, status: "claimed", claimed_at: old, send_started_at: null }
    );
    const r = await sweepStaleClaims(await createAdminClient(), "pre_trip", true, NOW, CTX);
    expect(r).toEqual({ released: 1, alarmed: 1 });
    expect(db.tables.trip_emails.map((x) => x.id).sort()).toEqual(["b", "c", "d", "e"]);
    expect(captureMessage).toHaveBeenCalledTimes(1);
  });

  it("a fresh claim (a run in progress) is left alone", async () => {
    db.tables.trip_emails.push({ id: "a", booking_id: "b-a", kind: "pre_trip", livemode: true, status: "claimed", claimed_at: new Date(NOW - 60_000).toISOString(), send_started_at: null });
    expect(await sweepStaleClaims(await createAdminClient(), "pre_trip", true, NOW, CTX)).toEqual({ released: 0, alarmed: 0 });
    expect(db.tables.trip_emails).toHaveLength(1);
  });

  it("a failed scan is reported (-1), nothing deleted", async () => {
    db.tables.trip_emails.push({ id: "a", booking_id: "b-a", kind: "pre_trip", livemode: true, status: "claimed", claimed_at: old, send_started_at: null });
    db.failOnce("trip_emails", "select", "boom");
    expect(await sweepStaleClaims(await createAdminClient(), "pre_trip", true, NOW, CTX)).toEqual({ released: -1, alarmed: -1 });
    expect(db.tables.trip_emails).toHaveLength(1);
  });
});
