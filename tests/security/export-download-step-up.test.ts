import assert from 'node:assert/strict'
import test from 'node:test'

import { fetchExportWithStepUp } from '@/lib/export/fetch-export-with-step-up'

const stale = () => new Response(JSON.stringify({ error: 'Fresh authentication required', code: 'fresh_auth_required' }), { status: 403 })
const file = () => new Response('a,b', { headers: { 'Content-Disposition': 'attachment; filename="contacts-2026-01-01.csv"' } })

test('a stale sign-in prompts, then downloads once confirmed', async () => {
  const responses = [stale(), file()]
  const result = await fetchExportWithStepUp('/api/export/contacts', { fetchImpl: async () => responses.shift()!, promptReauth: async () => true })
  assert.equal(result.status, 'ok')
  assert.equal(result.status === 'ok' && result.filename, 'contacts-2026-01-01.csv')
})

test('cancelling the prompt downloads nothing and reports no error', async () => {
  let calls = 0
  const result = await fetchExportWithStepUp('/x', { fetchImpl: async () => { calls += 1; return stale() }, promptReauth: async () => false })
  assert.equal(result.status, 'cancelled')
  assert.equal(calls, 1)
})

test('a refusal is reported with its message, without prompting', async () => {
  const result = await fetchExportWithStepUp('/x', {
    fetchImpl: async () => new Response(JSON.stringify({ error: 'Forbidden' }), { status: 403 }),
    promptReauth: async () => { throw new Error('must not prompt') },
  })
  assert.deepEqual(result, { status: 'error', error: 'Forbidden' })
})
