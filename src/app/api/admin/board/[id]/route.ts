import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { createClient, createAdminClient } from "@/lib/supabase/server";
import { isAdminEmail } from "@/config/admin";
import { captureAPIError } from "@/lib/sentry";
import { BOARD_COLUMNS, patchItemSchema } from "@/lib/board/items";

/**
 * PATCH /api/admin/board/[id] — edit, hand over (owner) or close an item
 * (ADMIN_EMAILS only). "done" stamps done_at; reopening clears it.
 * The write is conditional on `expectedUpdatedAt`: if someone saved since the
 * page loaded, nothing changes and the answer is 409 with the item as it is now.
 */
export async function PATCH(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    const authClient = await createClient();
    const {
      data: { user },
    } = await authClient.auth.getUser();
    if (!user) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    if (!isAdminEmail(user.email)) return NextResponse.json({ error: "Forbidden" }, { status: 403 });

    const { id } = await params;
    if (!z.string().uuid().safeParse(id).success) return NextResponse.json({ error: "Bad item id" }, { status: 400 });
    const parsed = patchItemSchema.safeParse(await request.json().catch(() => undefined));
    if (!parsed.success) {
      return NextResponse.json({ error: parsed.error.issues[0]?.message ?? "Invalid body" }, { status: 400 });
    }
    const body = parsed.data;

    const db = await createAdminClient();
    const { data: current, error: readError } = await db
      .from("team_board_items")
      .select("status")
      .eq("id", id)
      .maybeSingle<{ status: string }>();
    if (readError) throw new Error(`admin board read failed: ${readError.message}`);
    if (!current) return NextResponse.json({ error: "Item not found" }, { status: 404 });

    const now = new Date().toISOString();
    const update: Record<string, string | null> = { updated_at: now };
    if (body.title !== undefined) update.title = body.title;
    if (body.owner !== undefined) update.owner = body.owner;
    if (body.link !== undefined) update.link = body.link;
    if (body.notes !== undefined) update.notes = body.notes;
    if (body.status !== undefined) {
      update.status = body.status;
      if (body.status === "done" && current.status !== "done") update.done_at = now;
      if (body.status === "open") update.done_at = null;
    }

    const { data: written, error } = await db
      .from("team_board_items")
      .update(update)
      .eq("id", id)
      .eq("updated_at", body.expectedUpdatedAt)
      .select(BOARD_COLUMNS);
    if (error) throw new Error(`admin board update failed: ${error.message}`);
    if (!Array.isArray(written) || written.length === 0) {
      const { data: latest, error: latestError } = await db.from("team_board_items").select(BOARD_COLUMNS).eq("id", id).maybeSingle();
      if (latestError) throw new Error(`admin board re-read failed: ${latestError.message}`);
      return NextResponse.json(
        { error: "Someone else changed this item since you opened it. Their change is shown; check it, then save again.", current: latest ?? null },
        { status: 409 }
      );
    }
    return NextResponse.json({ item: written[0] });
  } catch (error) {
    captureAPIError(error instanceof Error ? error : new Error(String(error)), { endpoint: "/api/admin/board/[id]", method: "PATCH" });
    return NextResponse.json({ error: "Failed to save the item" }, { status: 500 });
  }
}
