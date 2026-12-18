import { Metadata } from 'next'
import { notFound, permanentRedirect } from 'next/navigation'
import Link from 'next/link'
import Image from 'next/image'
import { format } from 'date-fns'
import { RichText } from '@/components/blog/RichText'
import { ArrowLeft } from 'lucide-react'
import { Navbar } from '@/components/shared/navbar'
import { Footer } from '@/components/shared/footer'
import { getPostBySlug, getContentUpdatedAt } from '@/lib/cms'
import { FaqAccordion } from '@/components/blog/FaqAccordion'
import { TableOfContents } from '@/components/blog/TableOfContents'
import { HubLayout } from '@/components/blog/HubLayout'
import { SubPillarLayout } from '@/components/blog/SubPillarLayout'
import { SpokeLayout } from '@/components/blog/SpokeLayout'
import { ArticleBookingPrompt } from '@/components/blog/ArticleBookingPrompt'
import { ArticleCtaInline } from '@/components/blog/ArticleCta'
import { ArticleEmailCapture } from '@/components/blog/ArticleEmailCapture'
import { getMidArticleInsertIndex } from '@/lib/blog/article-split'
import { isPromoPost } from '@/lib/blog/promo-post'
import { BlogPriceBar } from '@/components/blog/BlogPriceBar'
import { PriceOrCta } from '@/components/blog/PriceOrCta'
import { BlogPriceShown } from '@/components/blog/BlogPriceShown'
import { loadBlogPrices, type BlogPriceSnapshot } from '@/lib/blog/price-snapshot'
import { priceBarArm } from '@/lib/blog/price-bar-arm'
import { getSellableAirportCode } from '@/config/airports'
import { blogRedirectTarget, queryString, rewriteBlogLinks } from '@/lib/blog/blog-redirects.mjs'
import blogRedirectMap from '@/config/blog-redirects.json'
import { captureAPIError } from '@/lib/sentry'

const redirects: Record<string, string> = blogRedirectMap
/** Every post a merged post now points at. One of these missing means its 308s land on a 404. */
const survivors = new Set(Object.values(redirects))

/**
 * A merged post's URL answers with a 308 to the post it was merged into (src/config/blog-redirects.json),
 * keeping the query (utm tags on old email and social links). searchParams is awaited only for a merged
 * slug. That costs nothing today: this route has no generateStaticParams, so every request renders
 * (production answers `private, no-store`); only the CMS fetch is cached (fetchFromCms in lib/cms.ts).
 */
async function redirectIfMerged(slug: string, searchParams: Props['searchParams']) {
  const to = blogRedirectTarget(slug, redirects)
  if (to) permanentRedirect(`/blog/${to}${queryString(await searchParams)}`)
}

// This does NOT cache the page: with no generateStaticParams the route renders on every request
// (production answers `private, no-store`, cache MISS). The caching that keeps crawlers off
// Payload/Supabase is the CMS fetch's own 1-hour cache (getPostBySlug -> fetchFromCms in lib/cms.ts).
// getPostBySlug is also wrapped in React's cache(), so the metadata + body double-call within one
// render hits the CMS once.
//
// WARNING: do not add generateStaticParams or `dynamic = 'force-static'` here without first moving
// the merged-post redirect (redirectIfMerged) out of this page. As a static/ISR route,
// `await searchParams` throws "Page changed from static to dynamic at runtime" and every merged URL
// (2,500+) becomes a 500; with force-static the 308 silently drops the query.
export const revalidate = 3600

// The price-arm load (loadBlogPrices) can reach the same ~54-page ResLab
// location sweep as the airport page (fetchAirportPageData → searchParking →
// getChannelLocationsCached, budgeted at 40s), kept running past the response
// by after(). The invocation ceiling must sit above that budget so the sweep
// settles and arms its circuit breaker; killed mid-sweep it leaves the breaker
// un-armed (the 2026-08-10 outage). Same reason and value as the airport page:
// do not lower.
export const maxDuration = 60

type Props = {
  params: Promise<{ slug: string }>
  searchParams: Promise<Record<string, string | string[] | undefined>>
}

// Generate metadata for SEO
export async function generateMetadata({ params, searchParams }: Props): Promise<Metadata> {
  const { slug } = await params
  await redirectIfMerged(slug, searchParams)
  const post = await getPostBySlug(slug)

  if (!post) {
    return {
      title: 'Post Not Found',
    }
  }

  const title = post.seo?.metaTitle || post.title
  const description = post.seo?.metaDescription || post.excerpt
  // Same gated value as the visible badge and JSON-LD dateModified —
  // getPostBySlug is React.cache()d, so this shares the page's fetch.
  const contentUpdatedAt = getContentUpdatedAt(post)

  return {
    title,
    description,
    alternates: { canonical: `/blog/${slug}` },
    openGraph: {
      title,
      description,
      type: 'article',
      publishedTime: post.publishedAt,
      modifiedTime: contentUpdatedAt || undefined,
      authors: post.author?.name ? [post.author.name] : undefined,
      images: post.featuredImage?.url ? [post.featuredImage.url] : undefined,
    },
    twitter: {
      card: 'summary_large_image',
      title,
      description,
      images: post.featuredImage?.url ? [post.featuredImage.url] : undefined,
    },
  }
}

async function ArticleContent({
  post,
  midCtaIndex,
  prices,
}: {
  post: any
  midCtaIndex: number | null
  /** Price arm with live prices: the mid-article block becomes the live price card. */
  prices: BlogPriceSnapshot | null
}) {
  const content = (
    <>
      <TableOfContents content={post.content} />
      <RichText
        content={rewriteBlogLinks(post.content, redirects)}
        className="text-gray-700"
        articleSlug={post.slug}
        insertAfterIndex={midCtaIndex}
        insertContent={
          midCtaIndex === null ? null : (
            <PriceOrCta prices={prices} airportCode={post.airportCode} placement="mid-article" />
          )
        }
      />

      {/* Tags */}
      {post.tags && post.tags.length > 0 && (
        <div className="flex flex-wrap gap-2 mt-8 pt-6 border-t">
          {post.tags.map((tag: any) => (
            <span
              key={tag.id}
              className="px-3 py-1 bg-gray-100 text-gray-600 text-sm rounded-full"
            >
              #{tag.name}
            </span>
          ))}
        </div>
      )}

      {/* FAQ Accordion */}
      {post.faqItems && post.faqItems.length > 0 && (
        <FaqAccordion items={post.faqItems} />
      )}
    </>
  )

  switch (post.articleType) {
    case 'hub':
      return <HubLayout post={post}>{content}</HubLayout>
    case 'sub-pillar':
      return <SubPillarLayout post={post}>{content}</SubPillarLayout>
    case 'spoke':
      return <SpokeLayout post={post}>{content}</SpokeLayout>
    default:
      return content
  }
}

/**
 * A post that merged posts redirect to is not published (drafted by mistake, or renamed), so every
 * 308 into it now ends on a 404. Nobody would see that until Search Console reports it.
 */
const SURVIVOR_ALERT_EVERY_MS = 5 * 60 * 1000
/** slug -> when this server instance last reported it, and how many reports it held back since. */
const survivorAlerts = new Map<string, { at: number; held: number }>()

function reportMissingSurvivor(slug: string) {
  // Crawlers follow every 308 into a missing survivor: report each slug at most once per 5 minutes
  // per instance (like the CMS auth alert in lib/cms.ts), with a count of the reports held back.
  const now = Date.now()
  const last = survivorAlerts.get(slug)
  if (last && now - last.at < SURVIVOR_ALERT_EVERY_MS) {
    last.held += 1
    return
  }
  survivorAlerts.set(slug, { at: now, held: 0 })
  const merged = Object.entries(redirects).filter(([, to]) => to === slug).map(([from]) => from)
  // One Sentry issue for every missing survivor, not one per slug: a CMS-wide 4xx or a drafting run
  // that hits survivors would otherwise open hundreds of issues and bury the cause. The slug is the
  // endpoint tag, so the issue's tag breakdown lists which survivors are missing.
  captureAPIError(new Error('Blog redirect target is not published: merged posts now 308 into a 404'), {
    endpoint: `/blog/${slug}`,
    method: 'GET',
    statusCode: 404,
    stage: 'redirect-survivor-missing',
    fingerprint: ['blog-redirect-survivor-missing'],
    // getPostBySlug also returns null on a CMS 4xx (e.g. 429), so check the post's status in the CMS first.
    extra: { slug, mergedInto: merged.length, examples: merged.slice(0, 5), heldBackSinceLast: last?.held ?? 0 },
  })
}

export default async function BlogPostPage({ params, searchParams }: Props) {
  const { slug } = await params
  await redirectIfMerged(slug, searchParams)
  const post = await getPostBySlug(slug)

  if (!post) {
    if (survivors.has(slug)) reportMissingSurvivor(slug)
    notFound()
  }

  const contentUpdatedAt = getContentUpdatedAt(post)
  const isPromo = isPromoPost(slug)
  // Where the "Ready to Book…" block goes inside the body (~30% down). null =
  // the article is too short to split, so the full block stays at the end.
  const midCtaIndex = getMidArticleInsertIndex(post.content)
  // 50/50 test (price-bar-arm.ts): only the price arm loads live prices, so
  // the control arm costs nothing extra. null = control arm, an airport we
  // don't sell, nothing priced, the search failed, or it timed out with no
  // recent price on this instance: today's layout.
  const prices = await loadBlogPrices(post)

  return (
    <>
    <Navbar forceSolid />
    {/* Article JSON-LD */}
    <script
      type="application/ld+json"
      dangerouslySetInnerHTML={{
        __html: JSON.stringify({
          '@context': 'https://schema.org',
          '@type': 'Article',
          headline: post.title,
          description: post.excerpt,
          image: post.featuredImage?.url,
          datePublished: post.publishedAt,
          // Keep dateModified consistent with the visible "Updated" badge —
          // Payload's updatedAt bumps on non-content saves (see
          // getContentUpdatedAt in @/lib/cms), so it's not a real
          // modification date.
          dateModified: contentUpdatedAt || post.publishedAt,
          author: {
            '@type': post.author?.name ? 'Person' : 'Organization',
            name: post.author?.name || 'Triply Editorial Team',
          },
          publisher: {
            '@type': 'Organization',
            name: 'Triply',
            url: 'https://www.triplypro.com',
          },
          mainEntityOfPage: {
            '@type': 'WebPage',
            '@id': `https://www.triplypro.com/blog/${slug}`,
          },
        }),
      }}
    />
    {/* BreadcrumbList and FAQPage JSON-LD are emitted by ArticleBreadcrumbs and FaqAccordion components */}
    <main className="min-h-screen bg-white pt-20">
      {/* Back Link */}
      <div className="bg-gray-50 border-b">
        <div className="container mx-auto px-4 py-4">
          <Link
            href="/blog"
            className="inline-flex items-center text-gray-600 hover:text-coral transition-colors"
          >
            <ArrowLeft className="w-4 h-4 mr-2" />
            Back to Blog
          </Link>
        </div>
      </div>

      {/* Article Header */}
      <article>
        <header className="py-12 bg-gray-50">
          <div className="container mx-auto px-4 max-w-3xl">
            {post.category && (
              <span className="inline-block px-3 py-1 bg-coral/10 text-coral text-sm font-medium rounded-full mb-4">
                {post.category.name}
              </span>
            )}

            <h1 className="text-3xl md:text-4xl lg:text-5xl font-heading font-bold text-navy mb-6">
              {post.title}
            </h1>

            <p className="text-xl text-gray-600 mb-6">
              {post.excerpt}
            </p>

            <div className="flex items-center gap-4 text-sm text-gray-500">
              <span className="font-medium text-navy">
                {post.author?.name || 'Triply Editorial Team'}
              </span>
              {post.publishedAt && (
                <>
                  <span>•</span>
                  <time dateTime={post.publishedAt}>
                    {format(new Date(post.publishedAt), 'MMMM d, yyyy')}
                  </time>
                </>
              )}
              {contentUpdatedAt && (
                <>
                  <span>•</span>
                  <span>
                    Updated{' '}
                    <time dateTime={contentUpdatedAt}>
                      {format(new Date(contentUpdatedAt), 'MMMM yyyy')}
                    </time>
                  </span>
                </>
              )}
            </div>

            {/* Promo-code posts: the welcome-code signup goes to the top — the reader
                searched for a code, and this is the real one we have. */}
            {isPromo && (
              <ArticleEmailCapture airportCode={post.airportCode} slug={slug} placement="promo" />
            )}
          </div>
        </header>

        {/* Featured Image */}
        {post.featuredImage?.url && (
          <div className="relative w-full h-64 md:h-96 lg:h-[500px]">
            <Image
              src={post.featuredImage.url}
              alt={post.featuredImage.alt || post.title}
              fill
              className="object-cover"
              priority
            />
          </div>
        )}

        {/* Booking prompt — airport preselected, reader just picks dates */}
        <ArticleBookingPrompt airportCode={post.airportCode} />

        {/* Article Content with Layout (holds the mid-article CTA) */}
        <div className="container mx-auto px-4 py-12">
          <div className="max-w-3xl mx-auto">
            <ArticleContent post={post} midCtaIndex={midCtaIndex} prices={prices} />

            {/* Email capture — where a reader who finished the article but
                did not book lands. One per article, after the body/FAQ and
                before the end-of-page booking CTA — except promo-code posts,
                which show it at the top instead. */}
            {!isPromo && (
              <ArticleEmailCapture airportCode={post.airportCode} slug={slug} placement="end" />
            )}
          </div>
        </div>

        {/* End-of-page CTA — compact once the full block already ran
            mid-article; the full block only lands here on articles too short
            to split. */}
        {midCtaIndex === null ? (
          <div className="container mx-auto px-4 pb-12">
            <div className="max-w-3xl mx-auto">
              {/* Too short to split: the live price card (price arm) takes the end slot instead. */}
              <PriceOrCta prices={prices} airportCode={post.airportCode} placement="end-of-article" />
            </div>
          </div>
        ) : (
          <section className="bg-coral/5 py-6">
            <div className="container mx-auto px-4 text-center">
              <ArticleCtaInline airportCode={post.airportCode} placement="end-of-article-inline" />
            </div>
          </section>
        )}
      </article>
    </main>
    <Footer />
    {/* Exposure for the 50/50 test, once per page view on both arms (price-bar-arm.ts). */}
    <BlogPriceShown
      arm={priceBarArm(post.id)}
      airportCode={getSellableAirportCode(post.airportCode)}
      pricesShown={prices !== null}
      postId={post.id}
    />
    {/* After the footer: its spacer (shown with the bar) keeps the footer's last row clear. */}
    {prices && (
      <BlogPriceBar
        airportCode={prices.airportCode}
        fromPrice={prices.fromPrice}
        fromUsdLabel={prices.fromUsdLabel}
      />
    )}
    </>
  )
}
