/**
 * Bounded per-key rate limiter for unauthenticated, visitor-facing endpoints
 * (attribution, newsletter, ...).
 *
 * The existing limiter in src/lib/ai/rate-limit.ts keeps an unbounded Map;
 * fine for the chat's small audience, an unbounded-memory leak on an endpoint
 * every visitor hits. This one is an LRU: at most maxKeys entries, oldest
 * evicted on insert. State is per warm lambda instance — a best-effort brake,
 * not a security boundary (the origin check is).
 */

interface Bucket {
  count: number;
  resetAt: number;
}

function createBoundedRateLimiter(opts: { limit: number; windowMs: number; maxKeys: number }) {
  const { limit, windowMs, maxKeys } = opts;
  const store = new Map<string, Bucket>();

  function check(key: string, now = Date.now()): boolean {
    let b = store.get(key);
    if (b) {
      // Refresh LRU position.
      store.delete(key);
      if (now >= b.resetAt) b = undefined;
    }
    if (!b) {
      b = { count: 0, resetAt: now + windowMs };
    }
    if (b.count >= limit) {
      store.set(key, b);
      return false;
    }
    b.count++;
    store.set(key, b);
    while (store.size > maxKeys) {
      const oldest = store.keys().next().value;
      if (oldest === undefined) break;
      store.delete(oldest);
    }
    return true;
  }

  /**
   * Would `check(key)` succeed right now? Read-only: it never charges the
   * bucket, never refreshes the key's LRU position, and never resets an
   * expired window — so a caller can ask "is this key out of budget?" without
   * spending any of that budget itself.
   */
  function peek(key: string, now = Date.now()): boolean {
    const b = store.get(key);
    if (!b) return true;
    if (now >= b.resetAt) return true;
    return b.count < limit;
  }

  return {
    check,
    peek,
    reset: () => store.clear(),
    size: () => store.size,
  };
}

const attributionLimiter = createBoundedRateLimiter({ limit: 30, windowMs: 60_000, maxKeys: 5000 });

export function checkAttributionRateLimit(key: string, now = Date.now()): boolean {
  return attributionLimiter.check(key, now);
}

export function __resetAttributionRateLimitForTests(): void {
  attributionLimiter.reset();
}

export function __attributionRateLimitSizeForTests(): number {
  return attributionLimiter.size();
}

// Newsletter signup is a heavier action (mints a live promo code + sends an
// email) than an attribution touch, so it's tighter than the attribution
// limiter above — but 5/min/IP (the original budget) punished shared IPs
// (airport WiFi, CGNAT) after a handful of readers signed up back to back.
// Widened to ~15/min/IP; the route only charges this limiter on the mint
// path (after validation and the read-only lookups), not on every request.
//
// That mint-only charging left every OTHER request on the route (lookups,
// "already subscribed" responses) completely unmetered — see
// checkNewsletterRequestRateLimit below, which closes that gap.
const newsletterLimiter = createBoundedRateLimiter({ limit: 15, windowMs: 60_000, maxKeys: 5000 });

export const NEWSLETTER_RATE_LIMIT_WINDOW_SECONDS = 60;

export function checkNewsletterRateLimit(key: string, now = Date.now()): boolean {
  return newsletterLimiter.check(key, now);
}

/**
 * Read-only companion to checkNewsletterRateLimit, for the newsletter route's
 * read-only branches ("already subscribed", cooldown, redeemed code). Those
 * branches deliberately don't CHARGE the mint quota — they neither mint nor
 * send — but if they returned 200 while a genuinely new address from the same
 * IP got a 429, the status alone would tell an unauthenticated caller which
 * addresses are already on the list. Peeking lets them return the same 429
 * under quota pressure without burning budget a real signup needs.
 */
export function peekNewsletterRateLimit(key: string, now = Date.now()): boolean {
  return newsletterLimiter.peek(key, now);
}

export function __resetNewsletterRateLimitForTests(): void {
  newsletterLimiter.reset();
}

export function __newsletterRateLimitSizeForTests(): number {
  return newsletterLimiter.size();
}

// Request-level ceiling for the newsletter route, charged on EVERY request
// that clears the origin check — before any lookup, mint, or send. Pass-3
// review: charging only the mint path (above) left every non-mint request
// (1-2 SELECTs + an UPDATE per call) completely unbounded from a public
// endpoint, and made hitting the mint quota vs. not into an enumeration
// oracle ("already subscribed" lookups never 429'd, no matter how many were
// sent). This is deliberately looser than the mint quota — it exists to cap
// total DB load per IP, not to gate the expensive mint+send action.
const newsletterRequestLimiter = createBoundedRateLimiter({ limit: 60, windowMs: 60_000, maxKeys: 5000 });

export const NEWSLETTER_REQUEST_RATE_LIMIT_WINDOW_SECONDS = 60;

export function checkNewsletterRequestRateLimit(key: string, now = Date.now()): boolean {
  return newsletterRequestLimiter.check(key, now);
}

export function __resetNewsletterRequestRateLimitForTests(): void {
  newsletterRequestLimiter.reset();
}

export function __newsletterRequestRateLimitSizeForTests(): number {
  return newsletterRequestLimiter.size();
}

// Same budget as newsletter: also mints a send (a confirmation email) per
// request, so it gets the same tighter ~5/min/IP rather than attribution's 30.
const waitlistLimiter = createBoundedRateLimiter({ limit: 5, windowMs: 60_000, maxKeys: 5000 });

export function checkWaitlistRateLimit(key: string, now = Date.now()): boolean {
  return waitlistLimiter.check(key, now);
}

export function __resetWaitlistRateLimitForTests(): void {
  waitlistLimiter.reset();
}

export function __waitlistRateLimitSizeForTests(): number {
  return waitlistLimiter.size();
}

// /api/contact sends TWO emails per request (the team copy and a confirmation
// to whatever address the caller typed) from our verified Resend domain, and
// /partners now points operators — and whoever finds the endpoint — at it.
// Same shape as the waitlist budget: a person sends one or two messages; a
// script sends hundreds. Per IP, so a shared airport WiFi still gets a few.
const contactLimiter = createBoundedRateLimiter({ limit: 5, windowMs: 10 * 60_000, maxKeys: 5000 });

export const CONTACT_RATE_LIMIT_WINDOW_SECONDS = 10 * 60;

export function checkContactRateLimit(key: string, now = Date.now()): boolean {
  return contactLimiter.check(key, now);
}

export function __resetContactRateLimitForTests(): void {
  contactLimiter.reset();
}

// Park & Stay search fans out into one LiteAPI rates call per request (and one
// bounded ResLab min-price per mapped hotel lot). A per-lambda brake only, like
// the others — the durable daily supplier-call counter is the real boundary.
const parkStaySearchLimiter = createBoundedRateLimiter({ limit: 20, windowMs: 60_000, maxKeys: 5000 });

export function checkParkStaySearchRateLimit(key: string, now = Date.now()): boolean {
  return parkStaySearchLimiter.check(key, now);
}

export function __resetParkStaySearchRateLimitForTests(): void {
  parkStaySearchLimiter.reset();
}

// The Park & Stay hotel page prices fresh on every view (one LiteAPI ticket +
// one parking quote), so it gets its own per-IP brake, separate from search so
// browsing results doesn't starve the detail page (plan v3 §8.1).
const parkStayHotelLimiter = createBoundedRateLimiter({ limit: 20, windowMs: 60_000, maxKeys: 5000 });

export function checkParkStayHotelRateLimit(key: string, now = Date.now()): boolean {
  return parkStayHotelLimiter.check(key, now);
}

export function __resetParkStayHotelRateLimitForTests(): void {
  parkStayHotelLimiter.reset();
}

// Guest booking lookups by email (/api/reservations/[id]): a per-lambda brake
// in front of the shared attempt table (migration 051), so a burst from one
// address costs memory, not database writes. The table is the real limit.
const guestLookupLimiter = createBoundedRateLimiter({ limit: 10, windowMs: 60_000, maxKeys: 5000 });

export const GUEST_LOOKUP_BRAKE_WINDOW_SECONDS = 60;

export function checkGuestLookupRateLimit(key: string, now = Date.now()): boolean {
  return guestLookupLimiter.check(key, now);
}

export function __resetGuestLookupRateLimitForTests(): void {
  guestLookupLimiter.reset();
}

// The ChatGPT / Claude app (POST /api/mcp/[client]). The assistants call from a
// handful of their own server IPs on behalf of many people, so the per-IP
// budget is wide; it stops one caller from sweeping ResLab through us.
const aiAppLimiter = createBoundedRateLimiter({ limit: 120, windowMs: 60_000, maxKeys: 5000 });

export const AI_APP_RATE_LIMIT_WINDOW_SECONDS = 60;

export function checkAiAppRateLimit(key: string, now = Date.now()): boolean {
  return aiAppLimiter.check(key, now);
}

// search_parking alone: each one prices every lot at the airport through ResLab,
// so it gets a tighter budget than the cheap protocol calls above.
const aiAppSearchLimiter = createBoundedRateLimiter({ limit: 30, windowMs: 60_000, maxKeys: 5000 });

export function checkAiAppSearchRateLimit(key: string, now = Date.now()): boolean {
  return aiAppSearchLimiter.check(key, now);
}

export function __resetAiAppRateLimitForTests(): void {
  aiAppLimiter.reset();
  aiAppSearchLimiter.reset();
}
