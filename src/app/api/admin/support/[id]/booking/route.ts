import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { createClient, createAdminClient } from "@/lib/supabase/server";
import { isAdminEmail } from "@/config/admin";
import { captureAPIError } from "@/lib/sentry";
import {
  SUPPORT_BOOKING_COLUMNS,
  isCancelledStatus,
  toSupportBookingDetails,
  type CancellationNote,
  type SupportBookingRow,
} from "@/lib/support/booking-details";

const ENDPOINT = "/api/admin/support/[id]/booking";

// Every read is bounded (as in src/lib/support/tickets.ts): a hung read must
// not hold the panel on "Loading" until the function is killed. An aborted
// read comes back as `error`, so it takes the same path as any failed read.
const DB_TIMEOUT_MS = 3_000;
const dbDeadline = () => AbortSignal.timeout(DB_TIMEOUT_MS);

/**
 * GET /api/admin/support/[id]/booking — the booking a ticket is about, for the
 * ticket panel on /admin/support (ADMIN_EMAILS only).
 *
 * Found by the ticket's booking_id (set when the reservation number AND email
 * matched at submit time). With no booking_id (the email didn't match, or the
 * lookup failed then) it tries the reservation number, and the answer says
 * whether the booking's email matches the ticket's, so the page can warn
 * "verify identity first". Nothing here reaches the customer.
 *
 * support_tickets.booking_id is ON DELETE SET NULL (migration 047): a deleted
 * booking arrives here as "no booking_id". The linked-but-missing report below
 * only covers a booking deleted between the two reads.
 *
 * 200 { booking: details | null }. null = no reservation number on the ticket,
 * or no booking under it.
 */
export async function GET(_request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  let ticketId: string | null = null;
  try {
    const authClient = await createClient();
    const {
      data: { user },
    } = await authClient.auth.getUser();
    if (!user) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    if (!isAdminEmail(user.email)) return NextResponse.json({ error: "Forbidden" }, { status: 403 });

    const { id } = await params;
    if (!z.string().uuid().safeParse(id).success) {
      return NextResponse.json({ error: "Bad ticket id" }, { status: 400 });
    }
    ticketId = id;

    // Ids only (UUIDs), never customer details; one Sentry issue per stage.
    const report = (message: string, stage: string, bookingId: string | null) =>
      captureAPIError(new Error(message), {
        endpoint: ENDPOINT,
        method: "GET",
        stage,
        extra: { ticketId: id, bookingId },
        fingerprint: ["support-booking-panel", stage],
      });

    const db = await createAdminClient();
    const { data: ticket, error: ticketError } = await db
      .from("support_tickets")
      .select("email, reservation_number, booking_id")
      .eq("id", id)
      .abortSignal(dbDeadline())
      .maybeSingle<{ email: string; reservation_number: string | null; booking_id: string | null }>();
    if (ticketError) throw new Error(`admin support ticket read failed: ${ticketError.message}`);
    if (!ticket) return NextResponse.json({ error: "Ticket not found" }, { status: 404 });

    const findBooking = (column: "id" | "reslab_reservation_number", value: string) =>
      db
        .from("bookings")
        .select(SUPPORT_BOOKING_COLUMNS)
        .eq(column, value)
        .abortSignal(dbDeadline())
        .maybeSingle<SupportBookingRow>();

    let row: SupportBookingRow | null = null;
    if (ticket.booking_id) {
      const { data, error } = await findBooking("id", ticket.booking_id);
      if (error) throw new Error(`admin support booking read failed: ${error.message}`);
      row = data;
      if (!row) {
        // Deleted between the ticket read and this one (see the header). Report
        // it, then try the number the ticket was filed under.
        report("Support ticket's linked booking no longer exists", "linked_booking_missing", ticket.booking_id);
      }
    }
    if (!row && ticket.reservation_number) {
      const { data, error } = await findBooking("reslab_reservation_number", ticket.reservation_number);
      if (error) throw new Error(`admin support booking read failed: ${error.message}`);
      row = data;
    }
    if (!row) return NextResponse.json({ booking: null });

    // The staff cancellation note lives in its own service-role table (migration
    // 032). A failed or timed-out read is reported and shown as "unavailable",
    // never as no note.
    let note: CancellationNote = { note: null, unavailable: false };
    if (isCancelledStatus(row.status)) {
      const { data: noteRow, error: noteError } = await db
        .from("booking_cancellation_notes")
        .select("note")
        .eq("booking_id", row.id)
        .abortSignal(dbDeadline())
        .maybeSingle<{ note: string | null }>();
      if (noteError) {
        report(`support cancellation note read failed: ${noteError.message}`, "cancellation_note", row.id);
        note = { note: null, unavailable: true };
      } else {
        note = { note: noteRow?.note ?? null, unavailable: false };
      }
    }

    const booking = toSupportBookingDetails(row, ticket.email, note);
    if (booking.money.paidOnline === null) {
      report(
        "Support booking panel: paid-online figures don't add up (grand_total unreadable or the sum is negative)",
        "paid_online_unreadable",
        row.id
      );
    }
    return NextResponse.json({ booking });
  } catch (error) {
    captureAPIError(error instanceof Error ? error : new Error(String(error)), {
      endpoint: ENDPOINT,
      method: "GET",
      extra: { ticketId },
    });
    return NextResponse.json({ error: "Failed to load the booking" }, { status: 500 });
  }
}
