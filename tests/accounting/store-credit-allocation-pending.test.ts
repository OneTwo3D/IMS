import assert from 'node:assert/strict'
import test, { mock } from 'node:test'
import { readFileSync } from 'node:fs'

mock.module('@/lib/db', { namedExports: { db: {} } })

/** The durable allocation-pending marker: written before the invoice is sent, cleared only when the allocation is confirmed. */

function fakeWriter(count: number, fail = false) {
  const calls: Array<{ where: unknown; data: unknown }> = []
  return { calls, client: { accountingSyncLog: { updateMany: async (args: { where: unknown; data: unknown }) => { calls.push(args); if (fail) throw new Error('db down'); return { count } } } } as never }
}

test('marking writes the instant on the entry row and reports ok', async () => {
  const { markStoreCreditAllocationPending } = await import('@/lib/connectors/xero/store-credit-allocation-pending')
  const now = new Date('2026-12-07T10:00:00Z')
  const { client, calls } = fakeWriter(1)
  assert.deepEqual(await markStoreCreditAllocationPending('e1', client, now), { ok: true })
  assert.deepEqual(calls, [{ where: { id: 'e1' }, data: { storeCreditAllocationPendingAt: now } }])
})

test('a marker that cannot be written (no row, or a database error) refuses the post: nothing is sent', async () => {
  const { markStoreCreditAllocationPending } = await import('@/lib/connectors/xero/store-credit-allocation-pending')
  for (const w of [fakeWriter(0), fakeWriter(1, true)]) {
    const r = await markStoreCreditAllocationPending('e1', w.client)
    assert.equal(r.ok, false)
    assert.match((r as { error: string }).error, /NOTHING WAS SENT/)
  }
})

test('clearing sets the column to null on the entry row; a failed clear leaves the marker and reports false', async () => {
  const { clearStoreCreditAllocationPending } = await import('@/lib/connectors/xero/store-credit-allocation-pending')
  const ok = fakeWriter(1)
  assert.equal(await clearStoreCreditAllocationPending('e1', ok.client), true)
  assert.deepEqual(ok.calls, [{ where: { id: 'e1' }, data: { storeCreditAllocationPendingAt: null } }])
  const errors = mock.method(console, 'error', () => {})
  assert.equal(await clearStoreCreditAllocationPending('e1', fakeWriter(1, true).client), false)
  errors.mock.restore()
})

test('the processor marks BEFORE the invoice is sent and clears only when every allocation succeeded', () => {
  const src = readFileSync('lib/connectors/xero/sync-processor.ts', 'utf8')
  const prep = src.indexOf('await prepareStoreCreditForPost(')
  const post = src.indexOf('const invoiceResult = await pushSalesInvoice(', prep)
  assert.ok(prep > 0)
  assert.ok(!src.includes('markStoreCreditAllocationPending'), 'the marker is only written by the wrapper around the last-word check, never earlier in the entry')
  assert.match(src.slice(post, post + 4000), /beforePost: withStoreCreditAllocationPendingMarker\(composeFinalBeforePost\(/)
  const settle = src.indexOf('settleStoreCreditAllocations(\n', post)
  const clear = src.indexOf('clearStoreCreditAllocationPending(entryId)', settle)
  assert.ok(post > prep && settle > post && clear > settle, 'mark, then post, then allocate, then clear')
  const guard = src.slice(src.lastIndexOf('if (', clear), clear)
  assert.match(guard, /outcomes\.every\(\(o\) => o\.ok\)/)
})

test('the marker is written only AFTER the last-word check passes: any pre-POST refusal leaves no marker', async () => {
  const { withStoreCreditAllocationPendingMarker } = await import('@/lib/connectors/xero/store-credit-allocation-pending')
  const request = {} as never
  const refused = fakeWriter(1)
  const wrappedRefusal = withStoreCreditAllocationPendingMarker(async () => ({ ok: false, error: 'fence refused' }), 'e1', true, refused.client)
  assert.deepEqual(await wrappedRefusal(request), { ok: false, error: 'fence refused' })
  assert.equal(refused.calls.length, 0, 'a refusal wrote nothing')
  const passed = fakeWriter(1)
  assert.deepEqual(await withStoreCreditAllocationPendingMarker(async () => ({ ok: true }), 'e1', true, passed.client)(request), { ok: true })
  assert.equal(passed.calls.length, 1)
  const noAllocation = fakeWriter(1)
  assert.deepEqual(await withStoreCreditAllocationPendingMarker(async () => ({ ok: true }), 'e1', false, noAllocation.client)(request), { ok: true })
  assert.equal(noAllocation.calls.length, 0, 'no allocation owed, no marker')
  const unwritable = fakeWriter(0)
  const r = await withStoreCreditAllocationPendingMarker(async () => ({ ok: true }), 'e1', true, unwritable.client)(request)
  assert.equal(r.ok, false)
})
