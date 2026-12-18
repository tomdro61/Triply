import { ArticleCta } from '@/components/blog/ArticleCta'
import { BlogPriceCard } from '@/components/blog/BlogPriceCard'
import type { BlogPriceSnapshot } from '@/lib/blog/price-snapshot'

/**
 * One CTA slot of a blog post (mid-article, or the end when the post is too
 * short to split): the live price card when the post is on the price arm and
 * has prices, else today's "Ready to Book…" block.
 */
export function PriceOrCta({
  prices,
  airportCode,
  placement,
}: {
  prices: BlogPriceSnapshot | null
  airportCode?: string | null
  placement: 'mid-article' | 'end-of-article'
}) {
  return prices ? (
    <BlogPriceCard snapshot={prices} slot={placement} />
  ) : (
    <ArticleCta airportCode={airportCode} placement={placement} />
  )
}
