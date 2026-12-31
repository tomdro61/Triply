import { NextRequest, NextResponse } from "next/server";
import { createClient, createAdminClient } from "@/lib/supabase/server";
import { isAdminEmail } from "@/config/admin";
import { captureAPIError } from "@/lib/sentry";
import { BOARD_COLUMNS, createItemSchema, type BoardItem } from "@/lib/board/items";

/**
 * GET  /api/admin/board?view=open|done — the team board (ADMIN_EMAILS only).
 *      Open items oldest first (who has waited longest); done items newest
 *      first, the last 100.
 * POST /api/admin/board — add an item { title, owner, link?, notes? }.
 *
 * Staging and production share the table on purpose (a team list, not booking
 * data), so there is no livemode filter.
 */

async function admin(): Promise<{ email: string } | NextResponse> {
  const authClient = await createClient();
  const {
    data: { user },
  } = await authClient.auth.getUser();
  if (!user) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  if (!user.email || !isAdminEmail(user.email)) return NextResponse.json({ error: "Forbidden" }, { status: 403 });
  return { email: user.email.toLowerCase() };
}

export async function GET(request: NextRequest) {
  try {
    const who = await admin();
    if (who instanceof NextResponse) return who;

    const view = new URL(request.url).searchParams.get("view") ?? "open";
    if (view !== "open" && view !== "done") return NextResponse.json({ error: "Unknown view" }, { status: 400 });

    const db = await createAdminClient();
    const { data, error } = await db
      .from("team_board_items")
      .select(BOARD_COLUMNS)
      .eq("status", view)
      .order(view === "open" ? "created_at" : "done_at", { ascending: view === "open" })
      .limit(view === "open" ? 500 : 100);
    // A failed read must never show an empty board ("nothing waiting").
    if (error || !Array.isArray(data)) {
      throw new Error(`admin board list failed: ${error?.message ?? "no data"}`);
    }
    return NextResponse.json({ items: data as BoardItem[] });
  } catch (error) {
    captureAPIError(error instanceof Error ? error : new Error(String(error)), { endpoint: "/api/admin/board", method: "GET" });
    return NextResponse.json({ error: "Failed to load the board" }, { status: 500 });
  }
}

export async function POST(request: NextRequest) {
  try {
    const who = await admin();
    if (who instanceof NextResponse) return who;

    const parsed = createItemSchema.safeParse(await request.json().catch(() => undefined));
    if (!parsed.success) {
      return NextResponse.json({ error: parsed.error.issues[0]?.message ?? "Invalid body" }, { status: 400 });
    }
    const body = parsed.data;
    const db = await createAdminClient();
    const { data, error } = await db
      .from("team_board_items")
      .insert({
        title: body.title,
        owner: body.owner,
        link: body.link ?? null,
        notes: body.notes ?? "",
        created_by: who.email,
      })
      .select(BOARD_COLUMNS)
      .single();
    if (error || !data) throw new Error(`admin board insert failed: ${error?.message ?? "no row returned"}`);
    return NextResponse.json({ item: data as BoardItem }, { status: 201 });
  } catch (error) {
    captureAPIError(error instanceof Error ? error : new Error(String(error)), { endpoint: "/api/admin/board", method: "POST" });
    return NextResponse.json({ error: "Failed to add the item" }, { status: 500 });
  }
}
