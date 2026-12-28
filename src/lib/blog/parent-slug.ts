import { resolveBlogSlug } from '@/lib/blog/blog-redirects.mjs'
import blogRedirectMap from '@/config/blog-redirects.json'

const redirects: Record<string, string> = blogRedirectMap

/**
 * The live slug of a post's parent or hub (CMS `parentSlug` / `hubSlug`): the survivor when that
 * post was merged (src/config/blog-redirects.json), otherwise the slug as stored. Returns null when
 * there is no parent, or when it resolves to the post itself (its parent was merged into it), so a
 * page never lists itself as its own parent.
 */
export function liveParentSlug(slug: string | null | undefined, selfSlug: string): string | null {
  if (!slug) return null
  const live = resolveBlogSlug(slug, redirects)
  return live === selfSlug ? null : live
}
