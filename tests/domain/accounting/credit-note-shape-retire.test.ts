import assert from 'node:assert/strict'
import test from 'node:test'

import { retireShapeMismatchedCreditNote } from '@/lib/domain/accounting/credit-note-shape-retire'
import type { HeldClaim } from '@/lib/domain/accounting/sync-claim-fence'
import { resolveOrderCouponShape, couponShapePostingCheck, COUPON_DISCOUNT_PAYLOAD_KEY } from '@/lib/domain/accounting/coupon-discount-shape'

/**
 * The remedy of a shape-mismatched credit note: the claimed row is retired as NEVER SENT (which frees its key: ledgerStanding reads it as proven not posted), the refund is marked retry-required, and a rebuild
 * (the ordinary retry, same key) then sees no prior attempt.
 */
type Row = { id: string; status: string; processingStartedAt: Date | null; attemptRevision: number; externalTransactionId: string | null; createDispatchedAt: Date | null; remoteAttemptedAt: Date | null; abandonedBeforeRemoteCall: boolean | null; errorMessage?: string }
const CLAIM_AT = new Date('2026-12-06T10:00:00Z')
const claim = { heldFrom: () => CLAIM_AT } as unknown as HeldClaim

function fake(row: Row) {
  const refunds: Array<{ id: string; deletedAt: Date | null; accountingRetryRequired?: boolean; accountingWarning?: string }> = [{ id: 'r1', deletedAt: null }, { id: 'r-del', deletedAt: new Date() }]
  return {
    row, refunds,
    client: {
      accountingSyncLog: {
        findUnique: async () => row,
        updateMany: async ({ where, data }: { where: Record<string, unknown>; data: Partial<Row> }) => {
          const ok = where.id === row.id && where.status === row.status && (where.processingStartedAt as Date).getTime() === row.processingStartedAt?.getTime()
            && where.attemptRevision === row.attemptRevision && where.externalTransactionId === null && row.externalTransactionId === null && row.createDispatchedAt === null && row.remoteAttemptedAt === null
          if (ok) Object.assign(row, data)
          return { count: ok ? 1 : 0 }
        },
      },
      salesOrderRefund: {
        updateMany: async ({ where, data }: { where: { id: string; deletedAt: null }; data: { accountingRetryRequired: boolean; accountingWarning: string } }) => {
          const hit = refunds.filter((r) => r.id === where.id && r.deletedAt === null)
          hit.forEach((r) => Object.assign(r, data))
          return { count: hit.length }
        },
      },
    } as never,
  }
}
const base = (): Row => ({ id: 'cn-row', status: 'PROCESSING', processingStartedAt: CLAIM_AT, attemptRevision: 3, externalTransactionId: null, createDispatchedAt: null, remoteAttemptedAt: null, abandonedBeforeRemoteCall: null })

test('a refused, never-sent credit note is retired with the pre-call proof and its refund is armed for the ordinary retry', async () => {
  const f = fake(base())
  assert.equal(await retireShapeMismatchedCreditNote(f.client, { entryId: 'cn-row', claim, attemptRevision: 3, refundId: 'r1', reason: 'shape mismatch' }), true)
  assert.equal(f.row.status, 'CANCELLED')
  assert.equal(f.row.abandonedBeforeRemoteCall, true)
  assert.equal(f.row.processingStartedAt, null)
  assert.equal(f.refunds[0]!.accountingRetryRequired, true)
  assert.equal(f.refunds[0]!.accountingWarning, 'shape mismatch')
})

test('nothing is retired when anything may have left (a document id, a create-dispatch marker or a remote-attempt stamp), when the claim moved, or for a deleted refund (never re-armed)', async () => {
  for (const patch of [{ externalTransactionId: 'x' }, { createDispatchedAt: new Date() }, { remoteAttemptedAt: new Date() }] as Array<Partial<Row>>) {
    const f = fake({ ...base(), ...patch })
    assert.equal(await retireShapeMismatchedCreditNote(f.client, { entryId: 'cn-row', claim, attemptRevision: 3, refundId: 'r1', reason: 'x' }), false)
    assert.equal(f.row.status, 'PROCESSING')
    assert.equal(f.refunds[0]!.accountingRetryRequired, undefined)
  }
  const moved = fake(base())
  assert.equal(await retireShapeMismatchedCreditNote(moved.client, { entryId: 'cn-row', claim, attemptRevision: 4, refundId: 'r1', reason: 'x' }), false)
  const deleted = fake(base())
  assert.equal(await retireShapeMismatchedCreditNote(deleted.client, { entryId: 'cn-row', claim, attemptRevision: 3, refundId: 'r-del', reason: 'x' }), true)
  assert.equal(deleted.refunds[1]!.accountingRetryRequired, undefined)
})

test('MISMATCH, RETIRE, REBUILD: a netted credit note against a stamped invoice is rebuildable; once retired, the rebuilt stamped note passes the same check', async () => {
  const invoice = { id: 'inv', status: 'SYNCED', externalTransactionId: 'x', abandonedBeforeRemoteCall: null, settlementBasis: null, payload: { lines: [], [COUPON_DISCOUNT_PAYLOAD_KEY]: true, discountAccountCode: '220' } }
  const client = {
    accountingSyncLog: { findFirst: async () => ({ id: 'inv' }), findMany: async () => [invoice] },
    shoppingSyncLog: { findFirst: async () => null, findMany: async () => [] },
  } as unknown as Parameters<typeof resolveOrderCouponShape>[0]
  const netted = await couponShapePostingCheck(client, { orderId: 'o1', payload: { lines: [] }, what: 'Credit note CN-1' })
  assert.equal(netted?.rebuildable, true)
  const rebuilt = await couponShapePostingCheck(client, { orderId: 'o1', payload: { lines: [], [COUPON_DISCOUNT_PAYLOAD_KEY]: true, discountAccountCode: '220' }, what: 'Credit note CN-1' })
  assert.equal(rebuilt, null)
  // disagreeing invoice rows are NOT rebuildable: a rebuild cannot say which shape stands
  const both = { ...client, accountingSyncLog: { findFirst: async () => ({ id: 'inv' }), findMany: async () => [invoice, { ...invoice, id: 'inv2', status: 'PENDING', externalTransactionId: null, payload: { lines: [] } }] } } as unknown as Parameters<typeof resolveOrderCouponShape>[0]
  assert.equal((await couponShapePostingCheck(both, { orderId: 'o1', payload: { lines: [] }, what: 'Credit note CN-1' }))?.rebuildable, false)
})
