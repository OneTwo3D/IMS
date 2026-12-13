import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test, { mock } from 'node:test'
import { config } from 'dotenv'

/**
 * The accounting-retry path of a restocking refund (app/actions/sales.ts retryRefundAccounting) offers the units it booked back to waiting
 * backorders only through the physical-return proof, and it hands that proof the QUANTITIES it booked (in component units) and the refund id, so the
 * proof is quantity-aware. The real retryRefundAccounting runs here; the refund-service retry (which would post accounting) and the allocator
 * are replaced by stubs, and the stub allocator records exactly what the action passed.
 *
 * Gated on RUN_DB_RETENTION_TESTS (npm run test:db). Scratch database only; no network.
 */
const skip = process.env.RUN_DB_RETENTION_TESTS !== '1'

type AllocatorCall = { orderId: string; warehouseId: string | null; productIds: string[]; quantities: Array<[string, number | string]>; refundId: string | undefined }
const allocatorCalls: AllocatorCall[] = []

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any
let stubbedRetry: (refundId: string) => Promise<Any> = async () => ({ success: false, error: 'not stubbed' })

async function load() {
  config({ path: '.env.local', quiet: true })
  config({ quiet: true })
  if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL is required when RUN_DB_RETENTION_TESTS=1')
  mock.module('next/cache', { namedExports: { revalidatePath: () => undefined, revalidateTag: () => undefined, unstable_cache: (fn: unknown) => fn } })
  const realAuth = await import('../../lib/auth/server')
  mock.module('../../lib/auth/server.ts', { namedExports: { ...realAuth, requirePermission: async () => ({ user: { id: 'retry-proof-test' } }), requireFreshPermission: async () => ({ user: { id: 'retry-proof-test' } }), freshAuthFailureResult: () => null } })
  const realRefundService = await import('../../lib/domain/sales/refund-service')
  mock.module('../../lib/domain/sales/refund-service.ts', { namedExports: { ...realRefundService, retrySalesOrderRefundAccounting: async (_db: unknown, params: { refundId: string }) => stubbedRetry(params.refundId) } })
  mock.module('../../lib/fulfillment/return-backorder-allocation.ts', {
    namedExports: {
      allocateBackordersForRefundReturn: async (params: { orderId: string; warehouseId: string | null; productIds: readonly string[]; quantities?: ReadonlyMap<string, number | string>; refundId?: string }) => {
        allocatorCalls.push({ orderId: params.orderId, warehouseId: params.warehouseId, productIds: [...params.productIds], quantities: [...(params.quantities ?? new Map())], refundId: params.refundId })
        return { allocatedFor: [], held: [] }
      },
    },
  })
  const { db } = await import('../../lib/db')
  const { Prisma } = await import('../../app/generated/prisma/client')
  const actions = await import('../../app/actions/sales')
  return { db: db as Any, Prisma, retryRefundAccounting: actions.retryRefundAccounting as (refundId: string) => Promise<{ success: boolean; error?: string }> }
}

test('[db] retryRefundAccounting offers the booked units to backorders with the booked QUANTITIES (component units) and the refund id', { skip }, async (t) => {
  const env = await load()
  const { db, Prisma } = env
  const D = (v: string) => new Prisma.Decimal(v)
  const sfx = randomUUID().slice(0, 8)
  const warehouse = await db.warehouse.create({ data: { code: `RTP-${sfx}`, name: `retry proof ${sfx}`, type: 'STANDARD', active: true }, select: { id: true } })
  const product = await db.product.create({ data: { sku: `RTP-${sfx}`, name: `retry proof ${sfx}`, type: 'SIMPLE' }, select: { id: true } })
  const order = await db.salesOrder.create({
    data: { orderNumber: `RTP-${sfx}`, status: 'PROCESSING', currency: 'GBP', fxRateToBase: D('1'), subtotalForeign: D('1'), totalForeign: D('1'), subtotalBase: D('1'), taxBase: D('0'), totalBase: D('1'), customerEmail: `rtp-${sfx}@example.test`, customerName: 'Retry proof' },
    select: { id: true },
  })
  const refund = await db.salesOrderRefund.create({
    data: { orderId: order.id, creditNoteNumber: `CN-RTP-${sfx}`, totalForeign: D('10'), totalBase: D('10'), returnWarehouseId: warehouse.id, accountingRetryRequired: true, lines: { create: [{ productId: product.id, description: 'l', qty: D('3'), unitPriceBase: D('10'), totalBase: D('10') }] } },
    select: { id: true },
  })
  t.after(async () => {
    await db.activityLog.deleteMany({ where: { OR: [{ entityId: order.id }, { entityId: product.id }] } })
    await db.salesOrderRefundLine.deleteMany({ where: { refundId: refund.id } })
    await db.salesOrderRefund.deleteMany({ where: { id: refund.id } })
    await db.salesOrder.deleteMany({ where: { id: order.id } })
    await db.product.deleteMany({ where: { id: product.id } })
    await db.warehouse.deleteMany({ where: { id: warehouse.id } })
  })
  // The retry books 2 units of the product (a kit refund would book its components: the quantities are what was BOOKED, not the refund line qty of 3).
  stubbedRetry = async (refundId) => ({ success: true, refundId, orderId: order.id, refundOrderRef: `RTP-${sfx}`, accountingSyncs: [], returnedRows: [{ productId: product.id, sku: `RTP-${sfx}`, qty: 2 }, { productId: product.id, sku: `RTP-${sfx}`, qty: 1 }] })
  allocatorCalls.length = 0
  const result = await env.retryRefundAccounting(refund.id)
  assert.equal(result.success, true, result.error)
  assert.equal(allocatorCalls.length, 1, 'the retry offers the booked units to backorders exactly once')
  const call = allocatorCalls[0]
  assert.equal(call.refundId, refund.id, 'the refund being judged is passed, so it does not count its own units against the log')
  assert.equal(call.orderId, order.id)
  assert.equal(call.warehouseId, warehouse.id, 'the refund\'s own return warehouse')
  assert.deepEqual(call.productIds, [product.id])
  assert.deepEqual(call.quantities, [[product.id, 3]], 'quantities are the booked units summed per product, not absent (presence-only proof)')
})
