/**
 * Refunds requested from a return case, through the app's own refund action. The caller imports
 * './scratch-database-setup' first and calls `mockRequestEnvironment()` at the top of its file.
 */
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mock } from 'node:test'

import { INTEGRATION_PLUGIN_SETTING_KEYS } from '../../lib/integration-plugin-keys.ts'
import { withWorld, type World, type WorldOptions } from './return-case-goods-in-fixtures'

export const RUN = process.env.RUN_DB_CONCURRENCY_TESTS === '1'

export function mockRequestEnvironment() {
  const user = async () => ({ user: { id: 'case-refund-test', email: 'case-refund-test@example.test' } })
  mock.module('next/cache', { namedExports: { revalidatePath: () => undefined, revalidateTag: () => undefined, unstable_cache: (fn: unknown) => fn } })
  mock.module('next/headers', { namedExports: { headers: async () => new Headers(), cookies: async () => ({ get: () => undefined, getAll: () => [], has: () => false }) } })
  mock.module('@/lib/auth/server', { namedExports: { requirePermission: user, requireInternalUser: user, requireRole: user, requireFreshPermission: user, requireAuth: user, freshAuthFailureResult: () => null } })
  mock.module('@/lib/auth', { namedExports: { auth: user } })
}

const SETTINGS: Record<string, string> = {
  [INTEGRATION_PLUGIN_SETTING_KEYS.xero]: 'true', xero_sync_enabled: 'true', xero_sync_credit_note: 'draft',
  xero_sales_account: '4000', xero_shipping_account: '4010', xero_discount_account: '4020', xero_inventory_account: '1200',
  xero_allocated_inventory_account: '1210', xero_unearned_revenue_account: '2100', xero_cogs_account: '5000', xero_transit_account: '1250',
}

export type CaseRefundWorld = World & {
  open: (kind: 'CANCEL' | 'RETURN', qty: number, extra?: { amounts?: Array<{ kind: 'SHIPPING' | 'FEE' | 'GOODWILL'; agreedNet: number; salesOrderLineId?: string | null }> }) => Promise<string>
  request: (caseId: string, how?: Record<string, unknown>) => Promise<{ refundId: string; replayed: boolean; warning?: string }>
  /** Sets the goodwill of a case directly, past the cap on what all cases may claim. */
  stated: (caseId: string, net: number) => Promise<void>
  refunds: () => Promise<Array<{ id: string; paymentState: string | null; settledAt: Date | null; totalForeign: unknown; lines: Array<{ qty: unknown; paidForQty: unknown; totalForeign: unknown; lineKind: string | null; returnCaseLineId: string | null }> }>>
  /** Journal lines of refunds and their reversals, by account. */
  refundNet: (code: string) => Promise<number>
}

/** VAT on the order (a fraction, 0 when not given) and its currency (its rate to the base currency). Prices are 10 a unit, VAT excluded. */
export type OrderMoney = { vat?: number; currency?: string; fx?: number; discount?: number; shipping?: number }

async function priceOrder(w: World, money: OrderMoney): Promise<() => Promise<void>> {
  const { db, rig } = w
  const D = (value: number) => new rig.Prisma.Decimal(value.toFixed(4))
  const vat = money.vat ?? 0
  const fx = money.fx ?? 1
  const suffix = randomUUID().slice(0, 8)
  const rate = await db.taxRate.create({ data: { name: `case VAT ${suffix}`, rate: D(vat), usedFor: 'SALES', accountingTaxType: `CASE_${suffix}`, active: true } })
  const lines = await db.salesOrderLine.findMany({ where: { orderId: w.s.orderId } })
  let net = 0
  for (const line of lines) {
    const mine = Number(line.qty) * 10
    net += mine
    await db.salesOrderLine.update({
      where: { id: line.id },
      data: { taxRateId: rate.id, unitPriceBase: D(10 / fx), totalBase: D(mine / fx), taxForeign: D(mine * vat), taxBase: D((mine * vat) / fx) },
    })
  }
  const shipping = money.shipping ?? 0
  const taxable = net + shipping - (money.discount ?? 0)
  await db.salesOrder.update({
    where: { id: w.s.orderId },
    data: {
      currency: money.currency ?? 'GBP', fxRateToBase: D(fx), pricesIncludeVat: false, taxRateName: rate.name, taxRatePercent: D(vat),
      subtotalForeign: D(net), subtotalBase: D(net / fx), discountAmount: D(money.discount ?? 0), shippingForeign: D(shipping), shippingBase: D(shipping / fx),
      taxForeign: D(taxable * vat), taxBase: D((taxable * vat) / fx), totalForeign: D(taxable * (1 + vat)), totalBase: D((taxable * (1 + vat)) / fx),
    },
  })
  return async () => { await db.taxRate.update({ where: { id: rate.id }, data: { active: false } }) }
}

export async function withCaseRefunds(options: WorldOptions & OrderMoney, body: (world: CaseRefundWorld) => Promise<void>) {
  await withWorld({ ...options, caseKind: 'none' }, async (w) => {
    const { db } = w
    const before = new Map((await db.setting.findMany({ where: { key: { in: Object.keys(SETTINGS) } } })).map((row) => [row.key, row.value]))
    for (const [key, value] of Object.entries(SETTINGS)) await db.setting.upsert({ where: { key }, create: { key, value }, update: { value } })
    const retireRate = await priceOrder(w, options)
    const [refund, service] = await Promise.all([import('@/lib/domain/returns/case-refund'), import('@/lib/domain/returns/service')])
    const world = Object.assign(w, {
      open: async (kind: 'CANCEL' | 'RETURN', qty: number, extra: Parameters<CaseRefundWorld['open']>[2] = {}) => {
        const opened = await service.openReturnCase(
          { orderId: w.s.orderId, kind: 'UNKNOWN', idempotencyKey: randomUUID(), lines: qty > 0 ? [{ salesOrderLineId: w.lines[0]!, qty }] : [], amounts: extra.amounts },
          'SUPPORT', new Date(), db,
        )
        const rows = await db.returnCaseLine.findMany({ where: { caseId: opened.id }, select: { id: true } })
        await service.approveReturnCase(opened.id, { actorId: null, lines: rows.map((row) => ({ caseLineId: row.id, route: kind })) }, new Date(), db)
        return opened.id
      },
      // Cases can no longer claim more money between them than the order has. Orders where they already do are set up here.
      stated: async (caseId: string, net: number) => {
        const changed = await db.returnCaseAmount.updateMany({ where: { caseId, kind: 'GOODWILL' }, data: { agreedNet: net } })
        if (changed.count === 0) await db.returnCaseAmount.create({ data: { caseId, kind: 'GOODWILL', agreedNet: net } })
      },
      request: (caseId: string, how: Record<string, unknown> = {}) => refund.requestCaseRefund({ caseId, idempotencyKey: randomUUID(), actorId: null, ...how }),
      refunds: () => db.salesOrderRefund.findMany({
        where: { orderId: w.s.orderId, deletedAt: null }, orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
        select: { id: true, paymentState: true, settledAt: true, totalForeign: true, lines: { orderBy: { totalForeign: 'desc' }, select: { qty: true, paidForQty: true, totalForeign: true, lineKind: true, returnCaseLineId: true } } },
      }),
      refundNet: async (code: string) => {
        const ids = (await db.salesOrderRefund.findMany({ where: { orderId: w.s.orderId }, select: { id: true } })).map((row) => row.id)
        const rows = await db.accountingSyncLog.findMany({ where: { referenceId: { in: ids }, type: { not: 'CREDIT_NOTE' }, status: { notIn: ['CANCELLED', 'FAILED'] } }, select: { payload: true } })
        return rows.flatMap((row) => (row.payload as { lines?: Array<{ accountCode: string; debit?: number; credit?: number }> }).lines ?? [])
          .reduce((sum, line) => sum + (line.accountCode === code ? (line.debit ?? 0) - (line.credit ?? 0) : 0), 0)
      },
    })
    try {
      await body(world as CaseRefundWorld)
    } finally {
      await retireRate()
      for (const key of Object.keys(SETTINGS)) {
        const previous = before.get(key)
        if (previous === undefined) await db.setting.deleteMany({ where: { key } })
        else await db.setting.update({ where: { key }, data: { value: previous } })
      }
    }
  })
}

const r2 = (value: number) => Math.round(value * 100) / 100 + 0 // (never -0)
const n = (value: unknown) => Number(value ?? 0)

/**
 * What a finished order must show: `sent` units left stock at 4 each, `kept` money (order currency, at rate `fx`) stayed, the rest went back.
 * Sales are the invoice, what the batch and refund journals moved, and the credit notes. Figures are DR less CR in the base currency.
 */
export async function assertFinished(w: CaseRefundWorld, expected: { sent: number; kept: number; fx?: number }, label: string) {
  const books = await w.finish()
  const credited = (await w.db.salesOrderRefund.findMany({ where: { orderId: w.s.orderId, deletedAt: null, creditNoteNumber: { not: null } }, select: { totalBase: true } }))
    .reduce((sum, row) => sum + n(row.totalBase), 0)
  const cost = 4 * expected.sent
  const fx = expected.fx ?? 1
  const net = async (batch: number, code: string) => r2(batch + await w.refundNet(code))
  assert.deepEqual(
    { allocated: await net(books.allocated, '1210'), unearned: await net(books.unearned, '2100'), sales: r2(await net(books.sales, '4000') + credited - 50 / fx), cogs: await net(books.cogs, '5000'), inventory: await net(books.inventory, '1200'), layers: books.layerChange, reserved: (await w.stock()).reserved },
    { allocated: 0, unearned: 0, sales: r2(-expected.kept / fx), cogs: cost, inventory: r2(-cost), layers: r2(-cost), reserved: 0 },
    label,
  )
}
