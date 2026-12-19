'use client'

import { useEffect, useRef } from 'react'
import { trackBlogPriceShown } from '@/lib/analytics/gtag'
import type { PriceBarArm } from '@/lib/blog/price-bar-arm'

/**
 * Sends `blog_price_shown` once per mount: the exposure record of the blog
 * price test, on both arms (see trackBlogPriceShown). Renders nothing.
 */
export function BlogPriceShown({
  arm,
  airportCode,
  pricesShown,
  postId,
}: {
  arm: PriceBarArm
  airportCode: string
  pricesShown: boolean
  postId: unknown
}) {
  const sent = useRef(false)
  useEffect(() => {
    if (sent.current) return
    sent.current = true
    trackBlogPriceShown({
      arm,
      airportCode,
      pricesShown,
      postId: typeof postId === 'number' || typeof postId === 'string' ? String(postId) : undefined,
    })
  }, [arm, airportCode, pricesShown, postId])
  return null
}
