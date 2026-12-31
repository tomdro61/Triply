/**
 * faq-text.ts — FAQ questions and answers are plain text, not HTML: FaqAccordion prints them as is and puts them in the
 * FAQPage JSON-LD. The model sometimes returns HTML codes in them ("it&#39;s", "&quot;Full&quot;"), and html-to-lexical's
 * decoding (#66) covers the body only, so readers saw the codes on 20 holiday posts (Oct 2026). Cleaned where every
 * writer meets, createPost / updatePost in payload.ts. Also cleaned earlier where something reads the text before the
 * save (the new-article lint) or compares it after (apply-edit, perf-apply).
 */
import { z } from 'zod'

const NAMED: Record<string, string> = { amp: '&', quot: '"', apos: "'", lt: '<', gt: '>', nbsp: '\u00a0', ndash: '–', mdash: '—', lsquo: '‘', rsquo: '’', ldquo: '“', rdquo: '”', hellip: '…' }
const CODE = /&(?:(amp|quot|apos|lt|gt|nbsp|ndash|mdash|lsquo|rsquo|ldquo|rdquo|hellip)|#(\d{2,6})|#x([0-9a-f]{2,5}));/gi

// A control character or half a surrogate pair is not text (Postgres refuses NUL): leave the code as written.
const fromCode = (n: number, code: string) => (n < 32 || (n >= 0xd800 && n <= 0xdfff) ? code : String.fromCodePoint(n))

/** "Park &amp;amp; Fly" → "Park & Fly". Repeats until stable, because a code can be encoded more than once. */
export function decodeEntities(text: string): string {
  let out = text
  for (let i = 0; i < 20; i++) {
    const next = out.replace(CODE, (code, name?: string, dec?: string, hex?: string) =>
      name ? NAMED[name.toLowerCase()] : fromCode(dec ? parseInt(dec, 10) : parseInt(hex ?? '', 16), code))
    if (next === out) break
    out = next
  }
  return out
}

/**
 * FAQ text with its codes decoded, except a "<" that would open a tag: FaqAccordion writes the text inside a <script>
 * (JSON-LD), where "</script>" would end it. "<1 mile" is fine.
 */
export const plainFaqText = (text: string): string => decodeEntities(text).replace(/<(?=[a-z/!?])/gi, '&lt;')

/** A plain-text FAQ field, cleaned when it is parsed. */
export const faqText = z.string().transform(plainFaqText)

/** Existing FAQs followed by new ones, cleaned as the save will clean them, so a post-save comparison matches. */
export function mergeFaqs<T extends { question: string; answer: string }>(existing: T[], added: { question: string; answer: string }[]) {
  const clean = <F extends { question: string; answer: string }>(f: F): F => ({ ...f, question: plainFaqText(f.question), answer: plainFaqText(f.answer) })
  return [...existing.map(clean), ...added.map(({ question, answer }) => clean({ question, answer }))]
}

/** A post's fields with its FAQ text cleaned; everything else, and a post without FAQs, passes through. */
export function withPlainFaqs(data: Record<string, unknown>): Record<string, unknown> {
  if (!Array.isArray(data.faqItems)) return data
  const clean = (v: unknown) => (typeof v === 'string' ? plainFaqText(v) : v)
  return { ...data, faqItems: data.faqItems.map((f) => (f && typeof f === 'object' ? { ...f, question: clean(f.question), answer: clean(f.answer) } : f)) }
}
