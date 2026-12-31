/**
 * The team board admin API: admin-only, validated input (https links only),
 * no empty board on a failed read, done/reopen stamps, and a conditional save
 * (409 when someone else saved first).
 */
import { describe, it, expect, vi, beforeEach } from "vitest";
import { NextRequest } from "next/server";

const state = vi.hoisted(() => ({
  user: { email: "Vin@TriplyPro.com" } as null | { email: string },
  current: { status: "open" } as null | { status: string },
  listError: null as null | { message: string },
  readError: null as null | { message: string },
  inserts: [] as Array<Record<string, unknown>>,
  updates: [] as Array<Record<string, unknown>>,
  eqs: [] as Array<[string, unknown]>,
  orders: [] as Array<[string, boolean]>,
  updatedAt: "2026-12-18T10:00:00.000Z",
  insertError: null as null | { message: string },
  listData: undefined as unknown,
  // The filters on the update call itself (not on the reads around it).
  updateFilters: [] as Array<[string, unknown]>,
}));

vi.mock("@/lib/sentry", () => ({ captureAPIError: vi.fn() }));
vi.mock("@/config/admin", () => ({
  isAdminEmail: (e?: string | null) => !!e && ["vin@triplypro.com", "tom@triplypro.com"].includes(e.toLowerCase()),
}));
vi.mock("@/lib/supabase/server", () => ({
  createClient: vi.fn(async () => ({ auth: { getUser: async () => ({ data: { user: state.user } }) } })),
  createAdminClient: vi.fn(async () => ({
    from() {
      let updating = false;
      let inserting = false;
      let expected: unknown = undefined;
      let full = false;
      const mine: Array<[string, unknown]> = []; // selected every column (a re-read), not just status
      const row = { id: "r", title: "t", owner: "tom", status: "open", updated_at: state.updatedAt };
      const b = {
        select: (cols?: string) => ((full = !!cols && cols.includes("title")), b),
        eq: (col: string, v: unknown) => (state.eqs.push([col, v]), mine.push([col, v]), col === "updated_at" && (expected = v), b),
        order: (col: string, o: { ascending: boolean }) => (state.orders.push([col, o.ascending]), b),
        limit: () => b,
        insert: (r: Record<string, unknown>) => (state.inserts.push(r), (inserting = true), b),
        update: (p: Record<string, unknown>) => (state.updates.push(p), (state.updateFilters = mine), (updating = true), b),
        single: async () => (state.insertError ? { data: null, error: state.insertError } : { data: inserting ? row : null, error: null }),
        maybeSingle: async () => (full ? { data: row, error: null } : { data: state.current, error: state.readError }),
        then: (resolve: (v: unknown) => unknown) =>
          resolve(
            updating
              ? { data: expected === state.updatedAt ? [row] : [], error: null }
              : { data: state.listData !== undefined ? state.listData : state.listError ? null : [row], error: state.listError }
          ),
      };
      return b;
    },
  })),
}));

import { GET, POST } from "../route";
import { PATCH } from "../[id]/route";
import { captureAPIError } from "@/lib/sentry";

const ID = "11111111-1111-4111-8111-111111111111";
const get = (q = "") => GET(new NextRequest(`http://x/api/admin/board${q}`));
const post = (body: unknown) =>
  POST(new NextRequest("http://x/api/admin/board", { method: "POST", body: JSON.stringify(body) }));
const patch = (body: unknown, id = ID) =>
  PATCH(new NextRequest(`http://x/api/admin/board/${id}`, { method: "PATCH", body: JSON.stringify(body) }), {
    params: Promise.resolve({ id }),
  });

beforeEach(() => {
  state.user = { email: "Vin@TriplyPro.com" };
  state.current = { status: "open" };
  state.listError = null;
  state.readError = null;
  state.inserts = [];
  state.updates = [];
  state.eqs = [];
  state.orders = [];
  state.insertError = null;
  state.listData = undefined;
  state.updateFilters = [];
  vi.mocked(captureAPIError).mockClear();
});

describe("who can use it", () => {
  it("401 signed out, 403 for a non-admin, on every method", async () => {
    state.user = null;
    expect((await get()).status).toBe(401);
    expect((await post({ title: "x", owner: "tom" })).status).toBe(401);
    expect((await patch({ status: "done", expectedUpdatedAt: state.updatedAt })).status).toBe(401);
    state.user = { email: "someone@example.com" };
    expect((await get()).status).toBe(403);
    expect((await post({ title: "x", owner: "tom" })).status).toBe(403);
    expect((await patch({ status: "done", expectedUpdatedAt: state.updatedAt })).status).toBe(403);
    expect(state.inserts).toHaveLength(0);
    expect(state.updates).toHaveLength(0);
  });
});

describe("GET", () => {
  it("lists open items oldest first, done items newest first", async () => {
    const res = await get();
    expect(res.status).toBe(200);
    expect((await res.json()).items).toHaveLength(1);
    expect(state.eqs).toContainEqual(["status", "open"]);
    expect(state.orders).toContainEqual(["created_at", true]);
    await get("?view=done");
    expect(state.eqs).toContainEqual(["status", "done"]);
    expect(state.orders).toContainEqual(["done_at", false]);
  });

  it("rejects an unknown view", async () => {
    expect((await get("?view=all")).status).toBe(400);
  });

  it("a failed read is a 500 and goes to Sentry, never an empty board", async () => {
    state.listError = { message: "relation does not exist" };
    const res = await get();
    expect(res.status).toBe(500);
    expect((await res.json()).items).toBeUndefined();
    expect(captureAPIError).toHaveBeenCalledOnce();
  });

  it("data that is not a list is a 500, never an empty board", async () => {
    state.listData = { not: "a list" };
    expect((await get()).status).toBe(500);
  });
});

describe("POST", () => {
  it("adds an item and records who added it (lower-cased)", async () => {
    const res = await post({ title: "  Review PR #238  ", owner: "tom", link: "https://github.com/tomdro61/Triply/pull/238" });
    expect(res.status).toBe(201);
    expect(state.inserts[0]).toEqual({
      title: "Review PR #238",
      owner: "tom",
      link: "https://github.com/tomdro61/Triply/pull/238",
      notes: "",
      created_by: "vin@triplypro.com",
    });
  });

  it.each([
    [{ title: "", owner: "tom" }],
    [{ title: "x", owner: "john" }],
    [{ title: "x", owner: "tom", link: "javascript:alert(1)" }],
    [{ title: "x", owner: "tom", link: "http://example.com" }],
    [{ title: "x".repeat(301), owner: "tom" }],
    [{ title: "x", owner: "tom", extra: 1 }],
    ["not an object"],
  ])("rejects bad input %j", async (body) => {
    expect((await post(body)).status).toBe(400);
    expect(state.inserts).toHaveLength(0);
  });

  it("a failed insert is a 500 and goes to Sentry", async () => {
    state.insertError = { message: "check violation" };
    expect((await post({ title: "x", owner: "tom" })).status).toBe(500);
    expect(captureAPIError).toHaveBeenCalledOnce();
  });

  it("rejects a body that is not JSON", async () => {
    const res = await POST(new NextRequest("http://x/api/admin/board", { method: "POST", body: "{" }));
    expect(res.status).toBe(400);
  });
});

describe("PATCH", () => {
  it("closing stamps done_at; reopening clears it", async () => {
    expect((await patch({ status: "done", expectedUpdatedAt: state.updatedAt })).status).toBe(200);
    expect(state.updates[0]).toMatchObject({ status: "done", done_at: expect.any(String) });
    // The write is limited to this one item AND the version the page saw.
    expect(state.updateFilters).toEqual(expect.arrayContaining([["id", ID], ["updated_at", state.updatedAt]]));
    state.current = { status: "done" };
    await patch({ status: "open", expectedUpdatedAt: state.updatedAt });
    expect(state.updates[1]).toMatchObject({ status: "open", done_at: null });
  });

  it("closing an item already done keeps its done_at", async () => {
    state.current = { status: "done" };
    await patch({ status: "done", expectedUpdatedAt: state.updatedAt });
    expect(state.updates[0]).not.toHaveProperty("done_at");
  });

  it("hands an item over by changing its owner", async () => {
    await patch({ owner: "vin", expectedUpdatedAt: state.updatedAt });
    expect(state.updates[0]).toMatchObject({ owner: "vin" });
  });

  it("409 with the current item when someone else saved first", async () => {
    const res = await patch({ status: "done", expectedUpdatedAt: "2026-12-01T00:00:00.000Z" });
    expect(res.status).toBe(409);
    expect((await res.json()).current).toMatchObject({ id: "r" });
  });

  it("404 for a missing item, 400 for a bad id or an empty change", async () => {
    state.current = null;
    expect((await patch({ status: "done", expectedUpdatedAt: state.updatedAt })).status).toBe(404);
    expect((await patch({ status: "done", expectedUpdatedAt: state.updatedAt }, "nope")).status).toBe(400);
    expect((await patch({ expectedUpdatedAt: state.updatedAt })).status).toBe(400);
    expect((await patch({ status: "done", expectedUpdatedAt: "yesterday" })).status).toBe(400);
    expect((await patch({ link: "javascript:x", expectedUpdatedAt: state.updatedAt })).status).toBe(400);
    expect((await patch({ link: "HTTPS://example.com", expectedUpdatedAt: state.updatedAt })).status).toBe(400);
    expect((await patch({ link: "https://e.com/" + "a".repeat(2000), expectedUpdatedAt: state.updatedAt })).status).toBe(400);
  });

  it("a failed read is a 500 and goes to Sentry", async () => {
    state.readError = { message: "timeout" };
    expect((await patch({ status: "done", expectedUpdatedAt: state.updatedAt })).status).toBe(500);
    expect(captureAPIError).toHaveBeenCalledOnce();
    expect(state.updates).toHaveLength(0);
  });
});
