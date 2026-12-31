import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'

process.env.ANTHROPIC_API_KEY ||= 'test-dummy'
process.env.PAYLOAD_API_KEY ||= 'test-dummy'
process.env.PAYLOAD_CMS_URL ||= 'http://cms.invalid'
const { decodeEntities, plainFaqText, mergeFaqs } = await import('./faq-text.js')
const { WriteResultSchema } = await import('./claude.js')
const { applyRecommendations, editIsLive } = await import('./perf-apply.js')
const { createPost, updatePost } = await import('./payload.js')
const { factSentences, factsDiff } = await import('./stamp.js')
const { lintArticle } = await import('./lint.js')
const { Rec } = await import('./perf-recommend.js')
const { applyEdit, checkEdit, EditSchema } = await import('./apply-edit.js')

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
  for (const s of ['&#00;', '&#55357;', '&#xd83d;', '&#127;', '&#129;', '&#x9d;']) assert.equal(decodeEntities(s), s)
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

test('codes 128 to 159 read as browsers read them', () => {
  assert.equal(decodeEntities('The lot&#146;s &#147;best&#148; rate &#150; $9 &#x97; &#128;8'), 'The lot\u2019s \u201cbest\u201d rate \u2013 $9 \u2014 \u20ac8')
})

test('real tags are removed and their words kept; a bare "<" is not a tag', () => {
  assert.equal(plainFaqText('See <a href="https://x.test/?a=1&amp;b=2">our <strong>JFK</strong> page</a>.'), 'See our JFK page.')
  assert.equal(plainFaqText('<p>Yes.</p><p>It is<br/>free.</p>'), 'Yes. It is free.')
  for (const s of ['Lots <1 mile away cost $9; >5 miles, less', 'x < y']) assert.equal(plainFaqText(s), s)
  // Words that only look like a tag stay on the page, escaped.
  assert.equal(plainFaqText('Stays <a mile away> are fine'), 'Stays &lt;a mile away> are fine')
  // A tag written in codes is still a tag; so is one with a bare attribute.
  assert.equal(plainFaqText('&lt;a href=&quot;/parking/jfk&quot;&gt;JFK lots&lt;/a&gt;'), 'JFK lots')
  assert.equal(plainFaqText('<a href="/x" download>Map</a> <font color="red">now</font>'), 'Map now')
  // Never turned into an empty required field.
  assert.equal(plainFaqText('<br>'), '&lt;br>')
})

test('cleaning twice changes nothing more', () => {
  for (const s of ['&lt;/script&gt;', '&amp;lt;b&amp;gt;', '<<b>b>', '<p>A &amp;amp; B</p>', '&#146;', '<br>', '&lt;br&gt;', '&lt;p&gt;A&lt;/p&gt;', '<b>&lt;</b>b>', 'Lot is &lt;1 mile', '<a mile away>', '</script>']) {
    const once = plainFaqText(s)
    assert.equal(plainFaqText(once), once, s)
  }
})

test('an encoded </script> is saved so it cannot end the JSON-LD script', async (t) => {
  const sent: { faqItems: unknown }[] = []
  t.mock.method(globalThis, 'fetch', async (_url: string, init: RequestInit) => {
    sent.push(JSON.parse(String(init.body)))
    return new Response(JSON.stringify({ doc: { id: 1 } }), { status: 200 })
  })
  const faqItems = [{ question: 'Q?', answer: 'a &lt;/script&gt; b' }]
  await createPost({ title: 'T', faqItems })
  await updatePost('1', { faqItems })
  assert.deepEqual(sent.map((b) => b.faqItems), Array(2).fill([{ question: 'Q?', answer: 'a &lt;/script> b' }]))
})

test('factSentences keeps "<1 mile"', () => {
  assert.deepEqual(factSentences('Lots <1 mile away cost $9; >5 miles cost $7.'), ['lots <1 mile away cost $9; >5 miles cost $7'])
})

const livePost = (faqItems: { question: string; answer: string }[]) => ({
  id: 1, slug: 'jfk-lots', title: 'JFK lots', faqItems,
  content: { root: { type: 'root', children: [{ type: 'paragraph', children: [{ type: 'text', text: 'Body.' }] }] } },
})

test('apply-edit: a live FAQ kept as is, but for its codes, is not new material', () => {
  const live = livePost([{ question: 'Rate?', answer: 'It&#39;s $99/day.' }]) as unknown as Parameters<typeof applyEdit>[0]
  const edit = EditSchema.parse({ fields: { faqItems: [{ question: 'Rate?', answer: "It's $99/day." }, { question: 'New?', answer: 'Yes.' }] } }) as Parameters<typeof applyEdit>[1]
  const res = applyEdit(live, edit)
  assert.equal(res.fieldText.includes('$99'), false)
  assert.ok(res.fieldText.includes('New?'))
  // $99 is not a known rate, but it was already live: the edit is not blocked for it.
  assert.equal(JSON.stringify(checkEdit(live, res, edit, new Set([1000])).blockers).includes('99'), false)
})

test('apply-edit: an old claim in a live FAQ with codes does not block resending it clean', () => {
  const blockersFor = (question: string, answer: string) => {
    const live = livePost([{ question, answer }]) as unknown as Parameters<typeof applyEdit>[0]
    const edit = EditSchema.parse({ fields: { faqItems: [{ question, answer }, { question: 'New?', answer: 'Yes.' }] } }) as Parameters<typeof applyEdit>[1]
    return checkEdit(live, applyEdit(live, edit), edit, new Set([1000])).blockers.filter((b) => JSON.stringify(b).includes('saving'))
  }
  assert.deepEqual(blockersFor("What's the deal?", 'Save up to 60% off.'), [])
  assert.deepEqual(blockersFor('What&#39;s the deal?', 'Save up to 60% off.'), [])
  // The claim is still caught when it is new.
  const live = livePost(plain) as unknown as Parameters<typeof applyEdit>[0]
  const edit = EditSchema.parse({ fields: { faqItems: [...plain, { question: "What's the deal?", answer: 'Save up to 60% off.' }] } }) as Parameters<typeof applyEdit>[1]
  assert.ok(JSON.stringify(checkEdit(live, applyEdit(live, edit), edit, new Set([1000])).blockers).includes('saving'))
})

test('applyRecommendations saves the merged FAQs clean, old ones included', async (t) => {
  const patched: Record<string, unknown>[] = []
  t.mock.method(Math, 'random', () => 0.99) // never flags a spot audit, so no audit file
  t.mock.method(console, 'log', () => {})
  t.mock.method(console, 'warn', () => {})
  // The perf record lives in memory: nothing is read from or written to data/.
  let record = JSON.stringify({ slug: 'jfk-lots', snapshots: [], changes: [] })
  const { existsSync, readFileSync, writeFileSync } = fs
  const mine = (p: unknown) => String(p).includes('jfk-lots')
  t.mock.method(fs, 'existsSync', (p: string) => mine(p) || existsSync(p))
  t.mock.method(fs, 'readFileSync', (p: string, o: 'utf-8') => (mine(p) ? record : readFileSync(p, o)))
  t.mock.method(fs, 'writeFileSync', (p: string, body: string) => { if (mine(p)) record = body; else writeFileSync(p, body) })
  t.mock.method(globalThis, 'fetch', async (_url: string, init?: RequestInit) => {
    if (init?.method === 'PATCH') { patched.push(JSON.parse(String(init.body))); return new Response('{}', { status: 400 }) }
    // The save went through although its answer was an error: the re-read shows the clean FAQs. updatePost cleans too,
    // so only this comparison shows whether the merge itself was clean.
    const faqItems = patched.length ? (patched[0].faqItems as typeof plain) : coded
    return new Response(JSON.stringify({ docs: [livePost(faqItems)] }), { status: 200 })
  })
  const rec = Rec.parse({ type: 'faq-additions', tier: 'A', rationale: 'r', confidence: 'high', autoApply: true, faqItems: [{ question: 'New?', answer: 'It&#39;s free.' }] })
  const out = await applyRecommendations('jfk-lots', [rec] as Parameters<typeof applyRecommendations>[1], true)
  assert.equal(out.applied, 1)
  assert.deepEqual(patched[0].faqItems, [...plain, { question: 'New?', answer: "It's free." }])
  // The rollback copy keeps the live text exactly as it was.
  assert.deepEqual(JSON.parse(record).changes[0].preEdit.faqItems, coded)
})
