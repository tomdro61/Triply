import { ArticleBreadcrumbs } from './ArticleBreadcrumbs'
import { RelatedArticles } from './RelatedArticles'
import { getRelatedPosts, getPostBySlug } from '@/lib/cms'
import { liveParentSlug } from '@/lib/blog/parent-slug'

interface SubPillarLayoutProps {
  post: any
  children: React.ReactNode
}

export async function SubPillarLayout({ post, children }: SubPillarLayoutProps) {
  // The hub goes through the redirect map (a merged hub would be a crumb to a 308, then vanish).
  const hubSlug = liveParentSlug(post.hubSlug, post.slug)
  const hubPost = hubSlug ? await getPostBySlug(hubSlug) : null

  const relatedPosts = post.airportCode
    ? await getRelatedPosts(post.airportCode, post.slug, 6)
    : []

  const spokes = relatedPosts.filter(
    // A spoke whose parent was merged into this post counts as this post's spoke.
    (p: any) => p.articleType === 'spoke' && p.parentSlug && liveParentSlug(p.parentSlug, p.slug) === post.slug
  )

  const breadcrumbs = []
  if (hubPost) {
    breadcrumbs.push({ label: hubPost.title, href: `/blog/${hubPost.slug}` })
  }
  breadcrumbs.push({ label: post.title })

  return (
    <>
      <ArticleBreadcrumbs items={breadcrumbs} />
      {children}

      {spokes.length > 0 && (
        <RelatedArticles posts={spokes} title="Related Topics" />
      )}
    </>
  )
}
