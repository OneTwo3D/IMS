import assert from 'node:assert/strict'
import test from 'node:test'
import { deriveSearchView, type SearchSettled } from '../../lib/shell/search-view.ts'
import { normaliseContactsSearchParam } from '../../app/(dashboard)/sales/contacts/search-param.ts'

const group = { key: 'orders' as const, title: 'Sales orders', moreHref: '/sales?q=abc', hits: [{ id: '1', label: 'SO-1', detail: '', href: '/sales/1' }] }
const settled: SearchSettled = { q: 'abc', groups: [group] }

test('results are shown only for the query they answer', () => {
  const same = deriveSearchView('abc', 3, settled)
  assert.equal(same.groups.length, 1)
  assert.equal(same.loading, false)
})

test('an edited query hides the earlier results and shows loading during the debounce', () => {
  const view = deriveSearchView('abd', 3, settled)
  assert.deepEqual(view.groups, [])
  assert.equal(view.loading, true)
})

test('dropping below the minimum clears results and loading (nothing stuck)', () => {
  const view = deriveSearchView('ab', 3, settled)
  assert.deepEqual(view.groups, [])
  assert.equal(view.loading, false)
  assert.equal(view.searchable, false)
  // and typing the original query again does not resurrect the old answer once a new one is pending
  assert.equal(deriveSearchView('abc', 3, { q: 'xyz', groups: [group] }).groups.length, 0)
})

test('no answer yet means loading, an empty answer means no results', () => {
  assert.equal(deriveSearchView('abc', 3, null).loading, true)
  const empty = deriveSearchView('abc', 3, { q: 'abc', groups: [] })
  assert.equal(empty.loading, false)
  assert.deepEqual(empty.groups, [])
})

test('contacts ?search= is trimmed, collapsed, capped and tolerates arrays or nothing', () => {
  assert.equal(normaliseContactsSearchParam('  ann   lee '), 'ann lee')
  assert.equal(normaliseContactsSearchParam(['a@x.test', 'b']), 'a@x.test')
  assert.equal(normaliseContactsSearchParam(undefined), '')
  assert.equal(normaliseContactsSearchParam('x'.repeat(200)).length, 80)
})

test('a rate-limited or failed answer is an error for its query, never an empty result', async () => {
  const { deriveSearchView, settleFromResponse } = await import('../../lib/shell/search-view.ts')
  const busy = settleFromResponse('abc', 429, null)
  assert.deepEqual(busy, { q: 'abc', groups: [], error: 'busy' })
  assert.equal(settleFromResponse('abc', 500, null).error, 'failed')
  assert.equal(settleFromResponse('abc', 200, null).error, 'failed')
  assert.equal(settleFromResponse('abc', 200, []).error, undefined)
  assert.equal(deriveSearchView('abc', 3, busy).error, 'busy')
  // The error answers only the query it was for.
  assert.equal(deriveSearchView('abcd', 3, busy).error, null)
  assert.equal(deriveSearchView('abcd', 3, busy).loading, true)
})

test('a 401 is an expired session, not a retryable failure; a 429 carries its Retry-After (capped)', async () => {
  const { settleFromResponse, searchErrorView } = await import('../../lib/shell/search-view.ts')
  assert.equal(settleFromResponse('abc', 401, null).error, 'expired')
  assert.equal(settleFromResponse('abc', 429, null, '7').retryAfterSeconds, 7)
  assert.equal(settleFromResponse('abc', 429, null, '9999').retryAfterSeconds, 60)
  assert.equal(settleFromResponse('abc', 429, null, 'soon').retryAfterSeconds, undefined)
  assert.equal(settleFromResponse('abc', 429, null).retryAfterSeconds, undefined)
  const expired = searchErrorView('expired')
  assert.match(expired.text, /signed out or need to finish signing in/)
  assert.equal(expired.canRetry, false)
  assert.equal(expired.signIn, true)
})

test('the error view: busy is amber with a retry, failed is red with a retry, and the texts differ', async () => {
  const { searchErrorView } = await import('../../lib/shell/search-view.ts')
  const busy = searchErrorView('busy')
  assert.deepEqual([busy.tone, busy.canRetry], ['warning', true])
  assert.match(busy.text, /busy/)
  const failed = searchErrorView('failed')
  assert.deepEqual([failed.tone, failed.canRetry], ['danger', true])
  assert.notEqual(busy.text, failed.text)
})

test('automatic retries of a busy answer: exactly two per query, with the Retry-After wait or 5 s', async () => {
  const { autoRetryDelayMs } = await import('../../lib/shell/search-view.ts')
  assert.equal(autoRetryDelayMs(0, 7), 7000)
  assert.equal(autoRetryDelayMs(1, undefined), 5000)
  assert.equal(autoRetryDelayMs(2, 7), null)
})
