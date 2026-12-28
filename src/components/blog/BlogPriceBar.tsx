'use client'

import { useEffect, useState } from 'react'
import Link from 'next/link'
import { X } from 'lucide-react'
import { money } from '@/lib/fx/usd-label'
import { trackBlogCtaClick } from '@/lib/analytics/gtag'
import { BLOG_BOOKING_PROMPT_ID } from '@/lib/blog/price-bar-arm'
import { isAiChatEnabled } from '@/lib/ai/flag'
import { COOKIE_BANNER_CLOSED_EVENT, isBannerDismissed } from '@/lib/cookies/consent'

const DISMISS_KEY = 'triply:blog-price-bar-dismissed'

function readDismissed(): boolean {
  try {
    return window.sessionStorage.getItem(DISMISS_KEY) === '1'
  } catch {
    return false
  }
}

function writeDismissed(): void {
  try {
    window.sessionStorage.setItem(DISMISS_KEY, '1')
  } catch {
    // Storage blocked (private mode): the bar still hides for this page view.
  }
}

/**
 * Whether the bar shows: the reader has scrolled past the top booking prompt
 * (so it never doubles up with it), has not closed the bar in this tab, and
 * the cookie banner is gone (it sits on top at z-50 and would cover the bar;
 * a first-time visitor sees the bar once they close the banner).
 */
export function barVisible(s: { pastPrompt: boolean; closedNow: boolean; dismissed: boolean; bannerOpen: boolean }): boolean {
  return s.pastPrompt && !s.closedNow && !s.dismissed && !s.bannerOpen
}

/**
 * Sticky "Check prices" bar (price arm only). Shown once the reader scrolls
 * past the top booking prompt; closing it hides it for the rest of this tab's
 * session (sessionStorage is per tab: a new tab shows it again).
 */
export function BlogPriceBar({
  airportCode,
  fromPrice,
  fromUsdLabel,
}: {
  airportCode: string
  fromPrice: number
  fromUsdLabel: boolean
}) {
  const [pastPrompt, setPastPrompt] = useState(false)
  const [closedNow, setClosedNow] = useState(false)
  // Assume the banner is up until the client has checked: the server and the
  // first client render show no bar either way.
  const [bannerOpen, setBannerOpen] = useState(true)

  useEffect(() => {
    const readCookie = () => setBannerOpen(!isBannerDismissed())
    readCookie()
    // Trust the event, not the cookie: a reader whose consent cookie can't be
    // written (cookies blocked) still closed the banner.
    const closed = () => setBannerOpen(false)
    window.addEventListener(COOKIE_BANNER_CLOSED_EVENT, closed)
    return () => window.removeEventListener(COOKIE_BANNER_CLOSED_EVENT, closed)
  }, [])

  useEffect(() => {
    const prompt = document.getElementById(BLOG_BOOKING_PROMPT_ID)
    // No prompt to anchor on (or a very old browser): never show the bar.
    if (!prompt || typeof IntersectionObserver === 'undefined') return
    const observer = new IntersectionObserver((entries) => {
      // Several changes can arrive in one batch (a fast scroll): the last is the current state.
      const entry = entries[entries.length - 1]
      if (!entry) return
      // Past = out of view AND above the viewport (not still below it on load).
      setPastPrompt(!entry.isIntersecting && entry.boundingClientRect.top < 0)
    })
    observer.observe(prompt)
    return () => observer.disconnect()
  }, [])

  // pastPrompt only turns true in the observer callback, after mount, so
  // sessionStorage is read on the client only and never during hydration.
  if (!barVisible({ pastPrompt, closedNow, dismissed: pastPrompt && readDismissed(), bannerOpen })) return null

  return (
    <BlogPriceBarBody
      airportCode={airportCode}
      fromPrice={fromPrice}
      fromUsdLabel={fromUsdLabel}
      chatBubble={isAiChatEnabled()}
      onClose={() => {
        writeDismissed()
        setClosedNow(true)
      }}
    />
  )
}

/**
 * What the bar shows, kept pure so it can be rendered in a test. Bottom of
 * the screen on every width; z-40 keeps it under the chat panel and the
 * cookie banner (both z-50). The right padding leaves room for the chat
 * bubble (fixed bottom-4 right-4) only while the chat is on. On a narrow
 * phone the text wraps ("YYZ parking" over "from US$18.00/day"); the price
 * never shrinks under the button.
 */
export function BlogPriceBarBody({
  airportCode,
  fromPrice,
  fromUsdLabel,
  chatBubble,
  onClose,
}: {
  airportCode: string
  fromPrice: number
  fromUsdLabel: boolean
  chatBubble: boolean
  onClose: () => void
}) {
  return (
    <>
    {/* Spacer at the end of the page, as tall as the bar, so the bar never covers the footer's last row. */}
    <div aria-hidden="true" className="h-20" style={{ paddingBottom: 'env(safe-area-inset-bottom, 0px)' }} />
    <div
      className="fixed inset-x-0 bottom-0 z-40 border-t border-gray-200 bg-white/95 backdrop-blur shadow-[0_-4px_12px_rgba(0,0,0,0.06)]"
      style={{ paddingBottom: 'env(safe-area-inset-bottom, 0px)' }}
    >
      <div className={`container mx-auto flex items-center gap-3 px-4 py-3 ${chatBubble ? 'pr-20' : ''}`}>
        <p className="flex-1 text-sm text-navy">
          <span className="font-semibold">{airportCode} parking</span>{' '}
          <span className="whitespace-nowrap">
            from <span className="font-bold text-coral">{money(fromPrice, fromUsdLabel)}</span>/day
          </span>
        </p>
        <Link
          href={`/search?airport=${airportCode}`}
          onClick={() => trackBlogCtaClick({ airportCode, placement: 'price-bar' })}
          className="shrink-0 rounded-lg bg-coral px-4 py-2 text-sm font-semibold text-white hover:bg-coral/90 transition-colors"
        >
          Check prices
        </Link>
        <button
          type="button"
          aria-label="Close price bar"
          onClick={onClose}
          className="shrink-0 rounded p-2.5 -m-1.5 text-gray-500 hover:text-gray-700"
        >
          <X className="h-4 w-4" />
        </button>
      </div>
    </div>
    </>
  )
}
