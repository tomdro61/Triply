import test from 'node:test'
import assert from 'node:assert/strict'

process.env.ANTHROPIC_API_KEY ||= 'test-dummy'
process.env.PAYLOAD_API_KEY ||= 'test-dummy'
process.env.PAYLOAD_CMS_URL ||= 'http://cms.invalid'
const { decodeEntities, plainFaqText, mergeFaqs } = await import('./faq-text.js')
const { WriteResultSchema } = await import('./claude.js')
const { editIsLive } = await import('./perf-apply.js')
const { createPost, updatePost } = await import('./payload.js')
const { factsDiff } = await import('./stamp.js')
const { lintArticle } = await import('./lint.js')
const { Rec } = await import('./perf-recommend.js')
const { EditSchema } = await import('./apply-edit.js')

const coded = [{ question: 'Is Park &amp;amp; Ride &quot;Full&quot;?', answer: 'The airport&#39;s lot isn&#x27;t.' }]
const plain = [{ question: 'Is Park & Ride "Full"?', answer: "The airport's lot isn't." }]

test('decodeEntities: named, numeric and repeated codes; plain text is untouched', () => {
  assert.equal(decodeEntities('Park &amp;amp;amp; Fly'), 'Park & Fly')
  assert.equal(decodeEntities('It&rsquo;s &lt;1 mile&nbsp;away'), 'It\u2019s <1 mile\u00a0away')
  for (const s of ['Park & Fly', 'AT&T; ok', '$5 & up', 'lot #39; row 2', '']) assert.equal(decodeEntities(s), s)
})

test('plainFaqText never produces a tag, however it was encoded', () => {
  for (const s of ['&lt;/script&gt;', '&amp;lt;/script&gt;', '&#60;&#47;script>', '</script>', '&lt;!--', '&lt;b&gt;']) assert.doesNotMatch(plainFaqText(s), /<[a-z/!?]/i)
  assert.equal(plainFaqText('Lot is &lt;1 mile &amp; free'), 'Lot is <1 mile & free')
})

test('createPost and updatePost save plain FAQ text and leave the rest alone', async (t) => {
  const sent: { method?: string; body: Record<string, unknown> }[] = []
  t.mock.method(globalThis, 'fetch', async (_url: string, init: RequestInit) => {
    sent.push({ method: init.method, body: JSON.parse(String(init.body)) })
    return new Response(JSON.stringify({ doc: { id: 1 } }), { status: 200 })
  })
  await createPost({ title: 'A &amp; B', faqItems: [{ id: 'x', ...coded[0] }] })
  await updatePost('1', { faqItems: coded })
  await updatePost('1', { title: 'T' })
  assert.deepEqual(sent, [
    { method: 'POST', body: { title: 'A &amp; B', faqItems: [{ id: 'x', ...plain[0] }] } },
    { method: 'PATCH', body: { faqItems: plain } },
    { method: 'PATCH', body: { title: 'T' } },
  ])
})

test('cleaning codes is not a fact change; a new price is', () => {
  assert.equal(factsDiff('The lot&#8217;s open 24 hours, &lt;1 mile away.', 'The lot\u2019s open 24 hours, <1 mile away.').changed, false)
  assert.equal(factsDiff('It&#39;s $18 a day.', "It's $20 a day.").changed, true)
})

test('a price between "<" and ">" in an FAQ still reaches the price check', () => {
  const faqItems = [{ question: 'Q?', answer: 'Lots <1 mile away cost $99/day; lots >5 miles away cost less.' }]
  const r = lintArticle({ title: 'T', html: '<p>x</p>', faqItems, keyword: 'k', slug: 'k', isNew: false, knownPrices: [10] })
  assert.ok(r.errors.some((e) => e.rule === 'unsourced-price' && e.message.includes('99')))
})

test('a new article has plain FAQ text before the lint reads it', () => {
  const r = WriteResultSchema.parse({ title: 'T', html: '<p>x</p>', excerpt: 'e', metaTitle: 'm', metaDescription: 'd', suggestedCategory: 'c', faqItems: coded })
  assert.deepEqual(r.faqItems, plain)
})

test('adding an FAQ to a post whose old FAQs hold codes is recognised as live after the save', () => {
  const merged = mergeFaqs([{ id: 'x', ...coded[0] }], [{ question: 'New?', answer: 'Yes.' }])
  assert.deepEqual(merged, [{ id: 'x', ...plain[0] }, { question: 'New?', answer: 'Yes.' }])
  assert.equal(editIsLive({ faqItems: [...plain, { question: 'New?', answer: 'Yes.' }] }, { faqItems: merged }), true)
})

test('codes that are not text are left as written', () => {
  for (const s of ['&#00;', '&#55357;', '&#xd83d;']) assert.equal(decodeEntities(s), s)
})

test('FAQs added to an existing post are plain text', () => {
  const r = Rec.parse({ type: 'faq-additions', tier: 'A', rationale: 'r', confidence: 'high', autoApply: true, faqItems: coded })
  assert.deepEqual(r.faqItems, plain)
})

test('apply-edit FAQ fields are plain text, and an empty one is still refused', () => {
  assert.deepEqual(EditSchema.parse({ fields: { faqItems: coded } }).fields?.faqItems, plain)
  assert.equal(EditSchema.safeParse({ fields: { faqItems: [{ question: '', answer: 'a' }] } }).success, false)
  assert.equal(EditSchema.safeParse({ fields: { faqItems: [{ ...plain[0], extra: 1 }] } }).success, false)
})
