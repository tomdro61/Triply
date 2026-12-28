/**
 * Is a booking fulfilment still working on a pending_bookings row?
 *
 * Its own module so the Stripe webhook can ask without importing the booking
 * engine (create-booking.ts imports both from here).
 */

/** A `processing` claim older than this is presumed abandoned (the caller's
 *  browser or serverless invocation died) and may be stolen by another caller.
 *  Must exceed the whole server budget for one fulfilment attempt, or a slow
 *  but healthy request gets its work stolen out from under it. */
export const STALE_CLAIM_MS = 90_000;

/**
 * True while a fulfilment holds a fresh claim on the row: whatever it is doing
 * (sending, releasing the payment, writing the final status), another caller
 * must leave the row to it.
 */
export function heldByLiveFulfilment(
  row: { status: string; claimed_at: string | null } | null,
  nowMs: number = Date.now()
): boolean {
  return (
    row?.status === "processing" &&
    !!row.claimed_at &&
    nowMs - Date.parse(row.claimed_at) < STALE_CLAIM_MS
  );
}
