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
  const mark = src.indexOf('markStoreCreditAllocationPending(input.entryId)')
  const prep = src.indexOf('await prepareStoreCreditForPost(', mark)
  const post = src.indexOf('const invoiceResult = await pushSalesInvoice(', prep)
  assert.ok(mark > 0 && prep > mark, 'the marker is written inside prepareStoreCreditForPost, which the entry calls before the post')
  const settle = src.indexOf('settleStoreCreditAllocations(\n', post)
  const clear = src.indexOf('clearStoreCreditAllocationPending(entryId)', settle)
  assert.ok(post > prep && settle > post && clear > settle, 'mark, then post, then allocate, then clear')
  const guard = src.slice(src.lastIndexOf('if (', clear), clear)
  assert.match(guard, /outcomes\.every\(\(o\) => o\.ok\)/)
})
