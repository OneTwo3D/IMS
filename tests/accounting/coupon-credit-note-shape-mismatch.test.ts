import assert from 'node:assert/strict'
import test, { mock } from 'node:test'

/**
 * A credit note whose shape does not match the order's invoice is NOT posted, retired or re-armed by IMS: it is refused at the poster (REAL `processClaimedEntry`, transport and database doubled), the row
 * stays failed, and an operator-inbox (refused action) row names the remedy: check Xero, then hand-post or settle the entry. A mismatch never reaches the connector or the pre-write fence.
 */
const sent: string[] = []
mock.module('@/lib/connectors/xero/credit-notes', { namedExports: Object.fromEntries(['pushCreditNote', 'pushPurchaseCreditNote', 'allocatePurchaseCreditNote'].map((n) => [n, async () => { sent.push(n); return { success: true, creditNoteId: 'C-1' } }])) })

const refusals: Array<Record<string, unknown>> = []
const writes: string[] = []
let invoiceStamped = true
const stampedInvoice = () => ({ id: 'inv-row', status: 'SYNCED', externalTransactionId: 'x', abandonedBeforeRemoteCall: null, settlementBasis: null, payload: { lines: [], ...(invoiceStamped ? { _couponDiscountToAccount: true, discountAccountCode: '220' } : {}) } })
const fakeDb = new Proxy({
  salesOrder: { findUnique: async () => ({ storeCreditForeign: null, storeCreditAssessment: null }) },
  salesOrderRefund: { findUnique: async () => ({ orderId: 'so-1', order: { customerId: null } }), updateMany: async () => { writes.push('salesOrderRefund.updateMany'); return { count: 1 } } },
  accountingSyncLog: {
    findFirst: async () => (invoiceStamped ? { id: 'inv-row' } : null),
    findMany: async () => [stampedInvoice()],
    updateMany: async () => { writes.push('accountingSyncLog.updateMany'); return { count: 1 } },
    findUnique: async () => null,
    create: async () => { writes.push('accountingSyncLog.create'); return {} },
  },
  shoppingSyncLog: { findFirst: async () => null, findMany: async () => [] },
  $transaction: async (fn: (tx: unknown) => unknown) => fn(fakeDb),
  $queryRaw: async (strings: unknown, ...values: unknown[]) => {
    // Only the refused-action upsert (a tagged template over refused_actions) is an inbox row; any other raw read (a lock, a lookup) answers an empty row.
    if (Array.isArray(strings) && strings.join('?').includes('refused_actions')) { refusals.push({ sql: strings.join('?'), values }); return [{ id: 'ra-1', attempts: 1 }] }
    return [{ id: 'x', attempts: 1 }]
  },
}, { get: (target, key) => (key in target ? (target as never)[key] : new Proxy({}, { get: () => async () => null })) })
mock.module('@/lib/db', { namedExports: { db: fakeDb, prisma: fakeDb } })

let authDoubled = false
async function doubleScopeRead() {
  if (authDoubled) return
  authDoubled = true
  const actual = await import('@/lib/connectors/xero/auth')
  mock.module('@/lib/connectors/xero/auth', { namedExports: { ...actual, getGrantedScopes: async () => null } })
}
let fenced = 0
const lease = { fenceBeforeRemoteWrite: async () => { fenced += 1; throw new Error('reached the pre-write fence') } } as never
const line = { description: 'Widget', quantity: 1, unitAmount: 10, accountCode: '200', taxType: 'OUTPUT2' }

async function run(payload: Record<string, unknown>) {
  sent.length = 0; refusals.length = 0; writes.length = 0; fenced = 0
  await doubleScopeRead()
  const { processClaimedEntry } = await import('@/lib/connectors/xero/sync-processor')
  try {
    return { result: await processClaimedEntry('entry-1', 'CREDIT_NOTE' as never, 'SalesOrderRefund', 'refund-1', { _postingMode: 'submitted', contactName: 'C', date: '2026-12-06', currency: 'GBP', creditNoteNumber: 'CN-1', lines: [line], ...payload } as never, lease, { attemptRevision: 3 } as never), threw: null as string | null }
  } catch (error) {
    return { result: null, threw: error instanceof Error ? error.message : String(error) }
  }
}

test('a credit note built netted against a new-shape invoice sends nothing, retires and re-arms nothing, and records the hand-post remedy in the inbox', async () => {
  invoiceStamped = true
  const { result, threw } = await run({})
  assert.equal(threw, null)
  assert.equal(result!.success, false)
  assert.match(String(result!.error), /netted into sales, but the order.s invoice carries it on the discount account \(220\)/)
  assert.match(String(result!.error), /Check Xero for credit note CN-1: if it is there, settle this entry as posted; if it is not, raise the credit note in Xero by hand/)
  assert.deepEqual(sent, [], 'nothing reached the connector')
  assert.equal(fenced, 0, 'the pre-write fence was not reached')
  assert.deepEqual(writes, [], 'the row is not retired and the refund is not re-armed')
  assert.equal(refusals.length, 1, 'one operator inbox row')
  assert.match(String(refusals[0]!.sql), /refused_actions/)
  const values = refusals[0]!.values as unknown[]
  assert.ok(values.includes('CREDIT_NOTE_SHAPE_MISMATCH') && values.includes('XERO_COUPON_SHAPE'))
})

test('a stamped credit note against a netted invoice is refused the same way; a matching shape goes past the check', async () => {
  invoiceStamped = false
  const mismatch = await run({ _couponDiscountToAccount: true, discountAccountCode: '220' })
  assert.equal(mismatch.result?.success, false)
  assert.match(String(mismatch.result?.error), /does not carry it/)
  assert.deepEqual(writes, [])
  assert.equal(refusals.length, 1)
  const ok = await run({})
  assert.doesNotMatch(`${ok.threw ?? ''} ${ok.result?.error ?? ''}`, /netted into sales|does not carry it/)
  assert.equal(refusals.length, 0)
})
