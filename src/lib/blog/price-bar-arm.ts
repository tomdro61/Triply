/**
 * Which posts get the live price card + sticky "Check prices" bar.
 *
 * A 50/50 test split by CMS post id: even ids get prices, odd ids keep today's
 * layout. Deterministic and server-side, so a post never flips between
 * visits and nothing is stored on the reader. Every post view sends
 * `blog_price_shown` with its arm (BlogPriceShown), so the readout needs no
 * slug-to-id lookup. Even-id posts that showed no prices (an airport we don't
 * sell, a failed or slow search) still count as the price arm: an
 * intent-to-treat readout, which understates the lift rather than overstating it.
 *
 * Readout: begin_checkout per blog landing session, price arm against
 * control, read once at the end of a fixed run (not peeked at to stop on a
 * good day). Stop early only for gross harm (a clear drop in bookings from
 * blog sessions on the price arm). Before reading, re-run the A/A check on
 * the current posts: #237 merged 2,485 posts into 685, so their arms changed.
 *
 * To end the test, return the winning arm for every post: "price" to keep
 * the card and bar everywhere, "control" to remove them (or delete the gate
 * and the losing layout).
 */
export type PriceBarArm = "price" | "control";

export function priceBarArm(postId: unknown): PriceBarArm {
  const id = typeof postId === "number" ? postId : typeof postId === "string" ? Number(postId) : NaN;
  if (!Number.isInteger(id)) return "control";
  return id % 2 === 0 ? "price" : "control";
}

/**
 * id of the top-of-article booking prompt (ArticleBookingPrompt). The sticky
 * bar shows once it scrolls out of view. In this plain module, not the
 * 'use client' bar, so the server component can import the real string.
 */
export const BLOG_BOOKING_PROMPT_ID = "blog-booking-prompt";
