import { withSentryConfig } from "@sentry/nextjs/config";
import withPWAInit from "@ducanh2912/next-pwa";
import blogRedirectMap from "./src/config/blog-redirects.json" with { type: "json" };
import { assertBlogRedirectMap } from "./src/lib/blog/blog-redirects.mjs";
import { HTML_LIMITED_BOTS } from "./src/config/html-limited-bots.mjs";

// A Vercel build refuses to start without BOOKING_LINK_SIGNING_SECRET: every
// guest view of a booking (the signed key and the capped email path) needs
// it, so a forgotten variable would make all of them answer 503. Production
// and Preview each need their own value. Local builds (no VERCEL_ENV) and
// tests are unaffected.
if (
  (process.env.VERCEL_ENV === "production" || process.env.VERCEL_ENV === "preview") &&
  !process.env.BOOKING_LINK_SIGNING_SECRET
) {
  throw new Error(
    `BOOKING_LINK_SIGNING_SECRET is not set for this Vercel ${process.env.VERCEL_ENV} build. Add it in the project's Environment Variables (a different value per environment).`
  );
}

const withPWA = withPWAInit({
  dest: "public",
  disable: process.env.NODE_ENV === "development",
  register: true,
  skipWaiting: true,
  fallbacks: {
    document: "/offline",
  },
  // Park & Stay is an admin-only preview (plan §20): never keep a copy in the
  // service worker, or a signed-out or offline visit on the same browser could
  // be served an admin's page or API answer without reaching the server gate.
  // Prepended to the defaults; the function is serialised into sw.js, so it
  // must stay self-contained.
  extendDefaultRuntimeCaching: true,
  workboxOptions: {
    runtimeCaching: [
      {
        urlPattern: ({ sameOrigin, url: { pathname } }) =>
          sameOrigin &&
          (pathname === "/park-stay" ||
            pathname.startsWith("/park-stay/") ||
            pathname === "/api/park-stay" ||
            pathname.startsWith("/api/park-stay/")),
        handler: "NetworkOnly",
        options: { cacheName: "park-stay-private" },
      },
      // Checkout pages: /checkout/complete's URL carries a Stripe client
      // secret, which the default `pages` rule would store as a cache key, and
      // checkout never works offline anyway.
      {
        urlPattern: ({ sameOrigin, url: { pathname } }) =>
          sameOrigin && (pathname === "/checkout" || pathname.startsWith("/checkout/")),
        handler: "NetworkOnly",
        options: { cacheName: "checkout-private" },
      },
      // Booking answers stay cacheable (as with the default `apis` rule) so a
      // customer can reopen their confirmation with no signal at the lot. The
      // route sends `Vary: x-booking-key, x-booking-email`: a guest's cached
      // booking is never served for another proof or for none. (A signed-in answer has no
      // header, so a later header-less request on the same browser can still
      // get it offline — as on main.) Expiry must ignore Vary, or its
      // delete-by-URL never matches a guest entry and they are kept forever.
      {
        urlPattern: ({ sameOrigin, url: { pathname } }) =>
          sameOrigin && pathname.startsWith("/api/reservations/"),
        handler: "NetworkFirst",
        method: "GET",
        options: {
          cacheName: "reservations",
          networkTimeoutSeconds: 10,
          expiration: { maxEntries: 16, maxAgeSeconds: 86400, matchOptions: { ignoreVary: true } },
        },
      },
    ],
  },
});

/** @type {import('next').NextConfig} */
const nextConfig = {
  // Use webpack for PWA support (PWA library uses webpack plugins)
  turbopack: {},

  // `next dev` (16.3+) writes a managed block into AGENTS.md when it detects a
  // coding agent. Our agent rules live in CLAUDE.md; keep Next out of the repo's files.
  agentRules: false,

  // Googlebot gets title/robots/canonical in <head>, not streamed into <body>
  // (src/config/html-limited-bots.mjs).
  htmlLimitedBots: HTML_LIMITED_BOTS,

  // Image optimization
  images: {
    remotePatterns: [
      {
        protocol: "https",
        hostname: "**.supabase.co",
      },
      {
        protocol: "https",
        hostname: "images.unsplash.com",
      },
      {
        protocol: "https",
        hostname: "karaaj.s3.amazonaws.com",
      },
      {
        protocol: "https",
        hostname: "**.amazonaws.com",
      },
      {
        protocol: "https",
        hostname: "cms.triplypro.com",
      },
      {
        protocol: "https",
        hostname: "**.public.blob.vercel-storage.com",
      },
      {
        // ResLab serves some hotel lots' photos from this CDN (e.g. Hampton Inn
        // JFK). Unlisted, the image optimizer 400s them — a broken photo on the
        // search card in production, a crashed /search page in development.
        protocol: "https",
        hostname: "cdn.worldota.net",
      },
      {
        // LiteAPI hotel photos (Park & Stay). Keep in sync with
        // src/lib/hotels/photo-hosts.ts — a test asserts all three lists agree.
        protocol: "https",
        hostname: "static.cupid.travel",
      },
    ],
  },

  // Experimental features
  experimental: {
    // Enable server actions
    serverActions: {
      bodySizeLimit: "2mb",
    },
  },

  // Rewrite /sitemap.xml to the sitemap index API route
  // (Next.js generateSitemaps() only creates /sitemap/[id].xml segments, not the index)
  async rewrites() {
    return [
      {
        source: "/sitemap.xml",
        destination: "/api/sitemap-index",
      },
    ];
  },

  // Redirect /claims → Park Guard's claim portal. Keeps the customer-visible
  // URL on triplypro.com (email links, confirmation page CTA, terms / help
  // text) instead of exposing the third-party domain that contains
  // "coverage" — which our Park Guard compliance memo forbids in
  // consumer-facing copy.
  async redirects() {
    // Merged blog posts (src/config/blog-redirects.json, /blog/<old> -> /blog/<new>, 308) are
    // answered by the blog post page itself, not here: the Dec 2026 consolidation holds thousands
    // of merges, past Vercel's route limit. The map is still checked at build time.
    assertBlogRedirectMap(blogRedirectMap);
    return [
      {
        source: "/claims",
        destination: "https://www.parkguardcoveragehub.com/triplyproclaims",
        permanent: false,
      },
    ];
  },

  // Headers for security
  async headers() {
    return [
      {
        source: "/(.*)",
        headers: [
          {
            key: "X-Frame-Options",
            value: "DENY",
          },
          {
            key: "X-Content-Type-Options",
            value: "nosniff",
          },
          {
            key: "Referrer-Policy",
            value: "strict-origin-when-cross-origin",
          },
          {
            key: "Strict-Transport-Security",
            value: "max-age=31536000; includeSubDomains",
          },
          {
            key: "Permissions-Policy",
            // Apple Pay / Google Pay run inside Stripe's js.stripe.com frame, which
            // needs the Payment Request API delegated to it. `payment=(self)` alone
            // kept both wallets off every checkout (found 2026-10-28). Stripe's
            // Google Pay docs give exactly this form; `self` stays for Chrome/Android.
            value: 'camera=(), microphone=(), geolocation=(self), payment=(self "https://js.stripe.com")',
          },
          {
            key: "Content-Security-Policy",
            value: [
              "default-src 'self'",
              "script-src 'self' 'unsafe-inline' https://js.stripe.com https://www.googletagmanager.com https://*.clarity.ms https://api.mapbox.com",
              "style-src 'self' 'unsafe-inline' https://api.mapbox.com https://fonts.googleapis.com",
              "img-src 'self' data: blob: https://*.supabase.co https://karaaj.s3.amazonaws.com https://*.amazonaws.com https://images.unsplash.com https://api.mapbox.com https://*.mapbox.com https://cms.triplypro.com https://*.public.blob.vercel-storage.com https://static.cupid.travel",
              "font-src 'self' https://fonts.gstatic.com",
              "connect-src 'self' https://*.supabase.co https://api.stripe.com https://api.mapbox.com https://*.mapbox.com https://events.mapbox.com https://www.google-analytics.com https://*.clarity.ms https://*.sentry.io",
              // *.js.stripe.com: Stripe's documented set for Stripe.js (it may start
              // frames on sibling origins); hooks.stripe.com for 3-D Secure.
              "frame-src https://js.stripe.com https://*.js.stripe.com https://hooks.stripe.com",
              "worker-src 'self' blob:",
            ].join("; "),
          },
        ],
      },
    ];
  },
};

// Wrap with PWA, then Sentry
export default withSentryConfig(withPWA(nextConfig), {
  // Pull org/project from env so they're not hardcoded in the repo and
  // can vary across CI environments if needed.
  org: process.env.SENTRY_ORG,
  project: process.env.SENTRY_PROJECT,

  // Only print upload logs in CI (where SENTRY_AUTH_TOKEN is set).
  silent: !process.env.CI,

  // Upload a larger set of source maps for cleaner stack traces.
  widenClientFileUpload: true,

  // Don't expose source maps to clients in production — they'd reveal our
  // server-side logic.
  hideSourceMaps: true,

  // Route browser requests to Sentry through a Next.js rewrite at /monitoring
  // to bypass ad blockers. Increases Vercel function load slightly but ensures
  // we capture errors from users with uBlock / Brave shields / corporate proxies.
  tunnelRoute: "/monitoring",

  // Auto-instrument Vercel Cron Monitors so cron failures surface in Sentry.
  automaticVercelMonitors: true,
});
