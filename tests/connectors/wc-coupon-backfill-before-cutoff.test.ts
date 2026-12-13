import assert from 'node:assert/strict'
import test, { mock } from 'node:test'

/**
 * A queued (PENDING) row created BEFORE the writer-side cut-off is never delivered by IMS, so it cannot post a
 * snapshot of the old amount. It used to be counted as live work, which made the order decline for ever (the row
 * never drains). It is now counted apart and recorded; a row that may still be delivered keeps blocking.
 *
 * The seam is replaced so a cut-off is in force; the count double evaluates the `NOT` clause the real seam returns.
 */
const FLOOR = new Date('2026-12-01T00:00:00.000Z')

mock.module('@/lib/domain/sales/allocation-service', { namedExports: { lockSalesOrder: async () => {} } })
mock.module('@/lib/domain/accounting/xero-producer-seam', {
  namedExports: {
    xeroCutoffFloor: () => FLOOR,
    xeroNotNeverDeliverablePendingWhere: (floor: Date | null) =>
      floor ? { NOT: { status: 'PENDING', createdAt: { lt: floor } } } : {},
  },
})

type Row = { referenceType: string; referenceId: string; type: string; status: string; createdAt: Date }
const BATCH_REF = 'A1-2026-07-01-abcd1234'
const activity: Array<{ description?: string; metadata: Record<string, unknown> }> = []
let rows: Row[] = []
let discountAmount = 10

const tx = {
  salesOrder: {
    findUnique: async () => ({
      id: 'order-1',
      currency: 'GBP',
      discountAmount,
      discountModel: null,
      accountingInvoiceId: null,
      revenueDeferredBatchRef: BATCH_REF,
      unearnedRevenueAmount: 90,
      refundStatus: 'NONE',
      refunds: [],
      lines: [{ discountAmount: 10 }],
      shoppingLinks: [{ createdAt: new Date('2026-05-01T00:00:00.000Z') }],
    }),
    updateMany: async ({ data }: { data: { discountAmount: number } }) => {
      discountAmount = data.discountAmount
      return { count: 1 }
    },
  },
  shoppingSyncLog: { findMany: async () => [] },
  salesOrderRefund: { findMany: async () => [] },
  accountingEvent: { findMany: async () => [], count: async () => 0 },
  accountingSyncLog: {
    count: async ({ where }: { where: { referenceType: string; referenceId: string | { in: string[] }; type: string | { in: string[] }; status: { in: string[] }; NOT?: { status: string; createdAt: { lt: Date } }; payload?: unknown } }) => {
      // The parallel-phase draft stamp filter: no row here carries the stamp.
      if (where.payload !== undefined) return 0
      const refs = typeof where.referenceId === 'string' ? [where.referenceId] : where.referenceId.in
      const types = typeof where.type === 'string' ? [where.type] : where.type.in
      return rows.filter(
        (row) =>
          row.referenceType === where.referenceType &&
          refs.includes(row.referenceId) &&
          types.includes(row.type) &&
          where.status.in.includes(row.status) &&
          !(where.NOT && row.status === where.NOT.status && row.createdAt < where.NOT.createdAt.lt),
      ).length
    },
    findMany: async () => [],
  },
  activityLog: {
    create: async ({ data }: { data: { description?: string; metadata: Record<string, unknown> } }) => {
      activity.push(data)
      return { id: 'log-1' }
    },
  },
} as never

const entry = {
  orderId: 'order-1',
  orderNumber: 'WC-1001',
  externalOrderNumber: '1001',
  currency: 'GBP',
  storedOrderDiscount: 10,
  lineDiscountTotal: 10,
  importedAt: '2026-05-01T00:00:00.000Z',
  keptOrderLevel: 0,
  clearedBy: 10,
  partial: false,
  accountingInvoiceId: null,
  postedInvoiceExternalIds: [] as string[],
  revenueDeferredBatchRef: BATCH_REF,
  refunds: { disposition: 'NONE' as const, refundIds: [] as string[], postedCreditNoteExternalIds: [] as string[], unresolvedRefundParkExternalIds: [] as string[] },
  nearCutoff: false,
}

function reset(initial: Row[]) {
  rows = initial
  discountAmount = 10
  activity.length = 0
}

const batchRow = (status: string, createdAt: string): Row => ({
  referenceType: 'DailyBatch',
  referenceId: BATCH_REF,
  type: 'DAILY_BATCH_REVENUE_DEFERRAL',
  status,
  createdAt: new Date(createdAt),
})

test('a PENDING batch row created before the cut-off is NOT corrected past: terminal, named decline', async () => {
  const { applyWcCouponCorrection } = await import('@/lib/connectors/woocommerce/sync/coupon-discount-backfill')
  reset([batchRow('PENDING', '2026-11-01T00:00:00.000Z')])

  const result = await applyWcCouponCorrection(tx, entry)

  assert.equal(result.outcome === 'DECLINED' && result.reason, 'PRE_CUTOFF_QUEUED')
  assert.match(result.outcome === 'DECLINED' ? result.detail : '', /NOT CORRECTED, and not waiting on a drain[\s\S]*batch A1-2026-07-01-abcd1234[\s\S]*retire:held-backlog/)
  assert.equal(discountAmount, 10, 'left uncorrected: a lowered cut-off must not post the old amount with no hand-off')
  assert.equal(activity.length, 0)
})

test('a PENDING batch row created after the cut-off still declines', async () => {
  const { applyWcCouponCorrection } = await import('@/lib/connectors/woocommerce/sync/coupon-discount-backfill')
  reset([batchRow('PENDING', '2026-12-02T00:00:00.000Z')])

  const result = await applyWcCouponCorrection(tx, entry)

  assert.equal(result.outcome === 'DECLINED' && result.reason, 'LIVE_BATCH_QUEUED')
  assert.equal(discountAmount, 10)
})

test('a PROCESSING row created before the cut-off still declines (a claim may be in flight)', async () => {
  const { applyWcCouponCorrection } = await import('@/lib/connectors/woocommerce/sync/coupon-discount-backfill')
  reset([batchRow('PROCESSING', '2026-11-01T00:00:00.000Z')])

  const result = await applyWcCouponCorrection(tx, entry)

  assert.equal(result.outcome === 'DECLINED' && result.reason, 'LIVE_BATCH_QUEUED')
})

test('a PENDING invoice row created before the cut-off declines with the same terminal outcome', async () => {
  const { applyWcCouponCorrection } = await import('@/lib/connectors/woocommerce/sync/coupon-discount-backfill')
  reset([
    { referenceType: 'SalesOrder', referenceId: 'order-1', type: 'SALES_INVOICE', status: 'PENDING', createdAt: new Date('2026-11-01T00:00:00.000Z') },
  ])

  const result = await applyWcCouponCorrection(tx, entry)

  assert.equal(result.outcome === 'DECLINED' && result.reason, 'PRE_CUTOFF_QUEUED')
  assert.equal(discountAmount, 10)
})

test('the report decision is a BLOCKED PRE_CUTOFF_QUEUED outcome naming the remedy, not LIVE_BATCH_QUEUED', async () => {
  const { decideWcCouponBackfill } = await import('@/lib/connectors/woocommerce/sync/coupon-discount-backfill')
  const decision = decideWcCouponBackfill(
    {
      orderId: 'order-1', orderNumber: 'WC-1', externalOrderNumber: '1', currency: 'GBP', storedOrderDiscount: 10, lineDiscountTotal: 10,
      accountingInvoiceId: null, postedInvoiceExternalIds: [], discountModel: null, importedAt: new Date('2026-05-01T00:00:00.000Z'),
      alreadyBackfilled: false, liveInvoiceJobs: 0, revenueDeferredBatchRef: BATCH_REF, liveBatchDeferralJobs: 0, neverSentQueuedJobs: 1,
      refunds: { disposition: 'NONE', refundIds: [], postedCreditNoteExternalIds: [], unresolvedRefundParkExternalIds: [] },
    },
    { importedBefore: new Date('2026-06-01T00:00:00.000Z') },
  )
  assert.equal(decision.action, 'BLOCKED')
  assert.equal(decision.action === 'BLOCKED' && decision.reason, 'PRE_CUTOFF_QUEUED')
  assert.match(decision.action === 'BLOCKED' ? decision.detail : '', /retire:held-backlog/)
})
