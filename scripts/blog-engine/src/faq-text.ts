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

// Codes 128–159 are Windows-1252 punctuation, as browsers read them ("&#146;" is ’). The five it leaves unused are "".
const CP1252 = ['€', '', '‚', 'ƒ', '„', '…', '†', '‡', 'ˆ', '‰', 'Š', '‹', 'Œ', '', 'Ž', '', '', '‘', '’', '“', '”', '•', '–', '—', '˜', '™', 'š', '›', 'œ', '', 'ž', 'Ÿ']
// A control character or half a surrogate pair is not text (Postgres refuses NUL): leave the code as written.
function fromCode(n: number, code: string): string {
  if (n >= 128 && n <= 159) return CP1252[n - 128] || code
  return n < 32 || n === 127 || (n >= 0xd800 && n <= 0xdfff) ? code : String.fromCodePoint(n)
}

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

// A real HTML tag the model wrote: a known name, and attributes only as name=value, so "<a mile away>" is left alone.
const TAG = /<\/?(a|abbr|b|blockquote|br|code|div|em|font|h[1-6]|hr|i|img|li|mark|ol|p|s|section|small|span|strong|sub|sup|table|tbody|td|th|thead|tr|u|ul)(?:\s+[\w:-]+\s*=\s*(?:"[^"]*"|'[^']*'|[^\s"'<>]+)(?:\s+(?:download|hidden|nofollow|reversed))*)*\s*\/?>/gi
const BLOCK = /^(?:blockquote|br|div|h[1-6]|hr|img|li|ol|p|section|table|tbody|td|th|thead|tr|ul)$/i

/** Tags and codes removed until neither is left: a tag may itself be written in codes ("&lt;b&gt;"). Never empty. */
function toPlain(text: string): string {
  let out = text
  for (let i = 0; i < 20; i++) {
    const next = decodeEntities(stripTags(out) || out)
    if (next === out) break
    out = next
  }
  return out
}

/** Tags removed, their words kept: a block tag leaves a space, an inline one nothing. */
function stripTags(text: string): string {
  const out = text.replace(TAG, (_tag, name: string) => (BLOCK.test(name) ? ' ' : ''))
  return out === text ? text : out.replace(/ {2,}/g, ' ').trim()
}

/**
 * FAQ text without tags and with its codes decoded, except a "<" that would open a tag: FaqAccordion writes the text
 * inside a <script> (JSON-LD), where "</script>" would end it. "<1 mile" is fine. Text that is only tags is kept,
 * escaped, so a required field never turns empty.
 */
export const plainFaqText = (text: string): string => toPlain(text).replace(/<(?=[a-z/!?])/gi, '&lt;')

/** A plain-text FAQ field, cleaned when it is parsed. */
export const faqText = z.string().transform(plainFaqText)

/** The key two FAQs share when they read the same once cleaned: a live FAQ may still hold codes a new one doesn't. */
export const faqKey = (f: { question: string; answer: string }): string => `${plainFaqText(f.question)}\u0000${plainFaqText(f.answer)}`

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
