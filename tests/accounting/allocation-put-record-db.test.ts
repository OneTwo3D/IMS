/**
 * The pre-PUT record of a purchase credit-note allocation (allocationPutSentAt), against a real scratch database:
 *  - recordAllocationPutSent writes the column only while the caller still holds the row's claim (heldClaimWhere), and reports whether it did;
 *  - it also refuses, writing nothing, once the lease's deadline has passed (the two reads before the PUT take time), whatever the claim says;
 *  - the backfill migration marks exactly the rows already carrying the "Allocation not confirmed" mark, once.
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test, { after, before, mock } from 'node:test'
import { startScratch, type Scratch } from '../first-load/apply-scratch'

mock.module('next/cache', { namedExports: { revalidatePath: () => {}, revalidateTag: () => {} } })
mock.module('@/lib/notifications', { namedExports: { notify: async () => {} } })

let s: Scratch
before(async () => { s = await startScratch('odcpe') })
after(async () => { await s?.stop() })

async function row(over: Record<string, unknown> = {}) {
  return s.db.accountingSyncLog.create({
    data: { connector: 'xero', type: 'PURCHASE_CREDIT_NOTE_ALLOCATION', status: 'PENDING', referenceType: 'SupplierCreditNote', referenceId: `scn-${Math.random()}`, payload: {}, ...over } as never,
  })
}
const sentAt = async (id: string) => (await s.db.accountingSyncLog.findUniqueOrThrow({ where: { id }, select: { allocationPutSentAt: true } })).allocationPutSentAt

test('the record is written while the claim is held, and not when it has moved or the row is not processing', async () => {
  const { recordAllocationPutSent } = await import('@/lib/connectors/xero/sync-processor')
  const claimedAt = new Date('2026-12-14T10:00:00.000Z')
  const held = await row({ status: 'PROCESSING', processingStartedAt: claimedAt })
  assert.equal(await recordAllocationPutSent(s.db, held.id, { heldFrom: () => new Date('2026-12-14T09:00:00.000Z') }), false, 'another worker re-took the row (different claim instant)')
  assert.equal(await sentAt(held.id), null, 'nothing written')
  assert.equal(await recordAllocationPutSent(s.db, held.id, { heldFrom: () => claimedAt }), true)
  assert.ok(await sentAt(held.id), 'written under the held claim')

  const released = await row({ status: 'PENDING', processingStartedAt: claimedAt })
  assert.equal(await recordAllocationPutSent(s.db, released.id, { heldFrom: () => claimedAt }), false, 'a row no longer PROCESSING is not ours')
  assert.equal(await sentAt(released.id), null)
  assert.equal(await recordAllocationPutSent(s.db, 'no-such-row', { heldFrom: () => claimedAt }), false)
})

test('the record is refused, and nothing is written, once the lease deadline has passed', async () => {
  const { recordAllocationPutSent } = await import('@/lib/connectors/xero/sync-processor')
  const claimedAt = new Date('2026-12-14T10:00:00.000Z')
  const held = await row({ status: 'PROCESSING', processingStartedAt: claimedAt })
  const claim = { heldFrom: () => claimedAt, deadlineAt: 1_000_000 }
  assert.equal(await recordAllocationPutSent(s.db, held.id, claim, () => 1_000_000), false, 'the deadline instant itself is expired (the fence uses now() >= deadlineAt)')
  assert.equal(await recordAllocationPutSent(s.db, held.id, claim, () => 2_000_000), false, 'past the deadline')
  assert.equal(await sentAt(held.id), null, 'nothing written for an expired lease even though the claim is still held')
  assert.equal(await recordAllocationPutSent(s.db, held.id, claim, () => 999_999), true, 'one millisecond inside the lease')
  assert.ok(await sentAt(held.id))
})

test('the parallel-draft switch read inside a transaction share-locks the setting row: a concurrent write of the switch waits for the commit', async () => {
  const { isParallelDraftInvoiceEnabledLocked } = await import('@/lib/domain/accounting/parallel-draft-invoice-settings')
  const key = 'xero_parallel_draft_sales_invoices_enabled'
  await s.db.setting.upsert({ where: { key }, create: { key, value: 'false' }, update: { value: 'false' } })
  let writerRefused = false
  const seen = await s.db.$transaction(async (tx) => {
    const on = await isParallelDraftInvoiceEnabledLocked(tx)
    try {
      await s.db.$transaction(async (other) => {
        await other.$executeRaw`SET LOCAL lock_timeout = '300ms'`
        await other.setting.update({ where: { key }, data: { value: 'true' } })
      })
    } catch { writerRefused = true }
    return on
  })
  assert.equal(seen, false)
  assert.equal(writerRefused, true, 'the flip could not commit while the reading transaction held the row')
  await s.db.setting.update({ where: { key }, data: { value: 'true' } })
  assert.equal(await s.db.$transaction((tx) => isParallelDraftInvoiceEnabledLocked(tx)), true, 'after the commit the read sees the flip')
})

test('the backfill marks only allocation rows that carry the "Allocation not confirmed" mark and have no record yet', async () => {
  const marked = await row({ status: 'FAILED', errorMessage: 'Allocation not confirmed: Xero answered OK but its response does not show 5.00 allocated' })
  const other = await row({ status: 'FAILED', errorMessage: 'Xero rate limit' })
  const plain = await row({ status: 'PENDING' })
  const wrongType = await row({ type: 'INVOICE_PAYMENT', status: 'FAILED', errorMessage: 'Allocation not confirmed: x' })
  const already = new Date('2026-12-01T00:00:00.000Z')
  const recorded = await row({ status: 'FAILED', errorMessage: 'Allocation not confirmed: x', allocationPutSentAt: already })
  const migration = readFileSync(new URL('../../prisma/migrations/20261214100000_accounting_sync_log_allocation_put_sent_at_backfill/migration.sql', import.meta.url), 'utf8')
  await s.sql(migration)
  assert.ok(await sentAt(marked.id), 'marked row now has the record')
  for (const untouched of [other, plain, wrongType]) assert.equal(await sentAt(untouched.id), null)
  assert.equal((await sentAt(recorded.id))?.toISOString(), already.toISOString(), 'an existing record is never rewritten')
  const first = await sentAt(marked.id)
  await s.sql(migration)
  assert.equal((await sentAt(marked.id))?.toISOString(), first?.toISOString(), 'idempotent')
})
