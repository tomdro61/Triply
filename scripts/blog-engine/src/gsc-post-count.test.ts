import { test } from 'node:test'
import assert from 'node:assert/strict'
import { postKey, countDistinctPosts } from './gsc.js'

test('postKey folds jump links, query strings, host and trailing slash into the post', () => {
  const base = 'https://www.triplypro.com/blog/jfk-long-term-parking'
  assert.equal(postKey(base), 'jfk-long-term-parking')
  assert.equal(postKey(base + '/'), 'jfk-long-term-parking')
  assert.equal(postKey(base + '#quick-answer'), 'jfk-long-term-parking')
  assert.equal(postKey(base + '?utm_source=x#faq'), 'jfk-long-term-parking')
})

test('countDistinctPosts counts posts, not jump-link URLs', () => {
  const urls = [
    'https://www.triplypro.com/blog/a',
    'https://www.triplypro.com/blog/a#quick-answer',
    'https://www.triplypro.com/blog/a#how-much-does-it-cost',
    'https://www.triplypro.com/blog/b?x=1',
    'https://www.triplypro.com/blog/b',
  ]
  assert.equal(countDistinctPosts(urls), 2)
  assert.equal(countDistinctPosts([]), 0)
})
