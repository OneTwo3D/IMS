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

const SIGNED_IN = { id: 'case-refund-test', email: 'case-refund-test@example.test' }

export function mockRequestEnvironment() {
  const user = async () => ({ user: SIGNED_IN })
  mock.module('next/cache', { namedExports: { revalidatePath: () => undefined, revalidateTag: () => undefined, unstable_cache: (fn: unknown) => fn } })
  mock.module('next/headers', { namedExports: { headers: async () => new Headers(), cookies: async () => ({ get: () => undefined, getAll: () => [], has: () => false }) } })
  mock.module('@/lib/auth/server', { namedExports: { requirePermission: user, requireInternalUser: user, requireRole: user, requireFreshPermission: user, requireAuth: user, freshAuthFailureResult: () => null } })
  mock.module('@/lib/auth', { namedExports: { auth: user } })
}

const REVERSE_CHARGE_SETTING = 'accounting_reverse_charge_sales_tax_type'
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
export type OrderMoney = {
  vat?: number; currency?: string; fx?: number; discount?: number; shipping?: number
  /** A reverse-charge sale: no VAT, and the reverse-charge sales code is configured. */
  reverseCharge?: boolean
  /** The VAT of the second goods line, where it differs from the first. */
  secondRate?: number
  /** A fee line mirrored from the shop, net 4: `DUTY` without VAT, `EU_FEE` with the order's VAT. */
  feeLine?: 'DUTY' | 'EU_FEE'
  /** A one-stop-shop (`IOSS`) or delivered-duty-paid (`EAS`) order, with the accounts and the tax list it is checked against. */
  scheme?: 'IOSS' | 'EAS'
  /** An order with a discount over the whole order carries the split per tax rate (what the importer writes). */
  splitDiscount?: boolean
}

export const REVERSE_CHARGE_CODE = 'ECOUTPUTSERVICES'
export const FEE_NET = 4

async function priceOrder(w: World, money: OrderMoney): Promise<() => Promise<void>> {
  const { db, rig } = w
  const D = (value: number) => new rig.Prisma.Decimal(value.toFixed(4))
  const vat = money.reverseCharge ? 0 : money.vat ?? 0
  const fx = money.fx ?? 1
  const suffix = randomUUID().slice(0, 8)
  const rateRow = (value: number, label: string) => db.taxRate.create({ data: { name: `case VAT ${label}${suffix}`, rate: D(value), usedFor: 'SALES', accountingTaxType: `CASE_${label}${suffix}`, reverseCharge: money.reverseCharge ?? false, active: true } })
  const rate = await rateRow(vat, '')
  const second = money.secondRate === undefined ? null : await rateRow(money.secondRate, 'B_')
  const lines = await db.salesOrderLine.findMany({ where: { orderId: w.s.orderId } })
  let net = 0
  let tax = 0
  const groups: Array<{ rate: typeof rate; value: number; net: number }> = []
  for (const line of lines) {
    const mine = Number(line.qty) * 10
    const mineRate = second && line.id === w.lines[1] ? second : rate
    const value = mineRate === rate ? vat : money.secondRate!
    net += mine
    tax += mine * value
    groups.push({ rate: mineRate, value, net: mine })
    await db.salesOrderLine.update({
      where: { id: line.id },
      data: { taxRateId: mineRate.id, unitPriceBase: D(10 / fx), totalBase: D(mine / fx), taxForeign: D(mine * value), taxBase: D((mine * value) / fx) },
    })
  }
  if (money.feeLine) {
    const value = money.feeLine === 'DUTY' ? 0 : vat
    tax += FEE_NET * value
    net += FEE_NET
    await db.salesOrderLine.create({
      data: {
        orderId: w.s.orderId, description: money.feeLine === 'DUTY' ? 'Import Duty' : 'EU Customs Fee', qty: D(1), unitPriceForeign: D(FEE_NET), unitPriceBase: D(FEE_NET / fx),
        totalForeign: D(FEE_NET), totalBase: D(FEE_NET / fx), taxRateId: money.feeLine === 'DUTY' ? null : rate.id, taxForeign: D(FEE_NET * value), taxBase: D((FEE_NET * value) / fx),
        wclcFeeKind: money.feeLine === 'DUTY' ? 'duty_fee' : 'uhf', externalFeeItemId: 7,
      },
    })
  }
  const shipping = money.shipping ?? 0
  const discount = money.discount ?? 0
  const goods = groups.reduce((sum, group) => sum + group.net, 0)
  // The lines carry their VAT before the discount; the order's VAT is after it. With a split per rate the discount comes off
  // the goods in proportion, each share with the VAT of its line; without one the whole discount carries the order's own rate.
  const shares = groups.map((group) => ({ ...group, off: (discount * group.net) / goods }))
  const taxAfter = tax + shipping * vat - (money.splitDiscount ? shares.reduce((sum, group) => sum + group.off * group.value, 0) : discount * vat)
  // A reverse-charge sale posts under the configured code, which must be a rate IMS knows to be 0 %.
  const swap = money.reverseCharge ? await db.taxRate.create({ data: { name: `case RC ${suffix}`, rate: D(0), usedFor: 'SALES', accountingTaxType: REVERSE_CHARGE_CODE, active: true } }) : null
  // The invoice as it was posted: an import duty line carries no VAT, which only the posted record says.
  const invoiceId = money.feeLine === 'DUTY' ? `INV-DUTY-${suffix}` : null
  if (invoiceId) {
    await db.salesOrder.update({ where: { id: w.s.orderId }, data: { accountingInvoiceId: invoiceId } })
    const posted = await db.salesOrderLine.findMany({ where: { orderId: w.s.orderId } })
    await db.accountingSyncLog.create({
      data: {
        connector: 'xero', type: 'SALES_INVOICE', status: 'SYNCED', externalTransactionId: invoiceId, referenceType: 'SalesOrder', referenceId: w.s.orderId,
        payload: {
          lines: posted.map((line) => ({
            description: line.description, quantity: Number(line.qty), unitAmount: Number(line.unitPriceForeign), accountCode: '200',
            ...(line.taxRateId ? { taxType: rate.accountingTaxType, taxRateId: rate.id } : { taxType: 'NONE', noTaxKind: 'fee-no-tax' }),
          })),
        },
      },
    })
  }
  const total = net + shipping - discount + taxAfter
  const split = money.splitDiscount ? shares.map((group) => ({
    taxRateId: group.rate.id, accountingTaxType: group.rate.accountingTaxType, reverseCharge: money.reverseCharge ?? false, rate: group.value,
    netForeign: group.off, taxForeign: group.off * group.value, netBase: group.off / fx, taxBase: (group.off * group.value) / fx,
  })) : null
  await db.salesOrder.update({
    where: { id: w.s.orderId },
    data: {
      currency: money.currency ?? 'GBP', fxRateToBase: D(fx), pricesIncludeVat: false, taxRateName: rate.name, taxRatePercent: D(vat),
      subtotalForeign: D(net), subtotalBase: D(net / fx), discountAmount: D(discount), shippingForeign: D(shipping), shippingBase: D(shipping / fx),
      taxForeign: D(taxAfter), taxBase: D(taxAfter / fx), totalForeign: D(total), totalBase: D(total / fx),
      ...(split ? { discountTaxSplit: split } : {}),
    },
  })
  return async () => {
    if (invoiceId) await db.accountingSyncLog.deleteMany({ where: { referenceId: w.s.orderId, type: 'SALES_INVOICE' } })
    if (swap) await db.taxRate.delete({ where: { id: swap.id } })
    await db.taxRate.updateMany({ where: { id: { in: [rate.id, ...(second ? [second.id] : [])] } }, data: { active: false } })
  }
}

/** A one-stop-shop order as the accounts are set up for it: the scheme's accounts, and the tax list the posting type is checked against. */
export async function withScheme(w: CaseRefundWorld, scheme: 'IOSS' | 'EAS', body: () => Promise<void>) {
  const settings = { xero_sync_sales_invoice: 'draft', xero_eu_vat_ioss_account: '821', xero_eu_vat_ddp_account: '232', xero_eu_fee_account: '232', xero_rounding_difference_account: '860' }
  const before = new Map((await w.db.setting.findMany({ where: { key: { in: Object.keys(settings) } } })).map((row) => [row.key, row.value]))
  for (const [key, value] of Object.entries(settings)) await w.db.setting.upsert({ where: { key }, create: { key, value }, update: { value } })
  const { replaceXeroTaxRateList } = await import('@/lib/connectors/xero/tax-rate-store')
  const { TAX_RATE_DRIFT_LAST_CHECKED_SETTING } = await import('@/lib/connectors/xero/tax-rate-drift-sweeper')
  const now = new Date()
  await w.db.accountingToken.deleteMany({ where: { connector: 'xero' } })
  await w.db.accountingToken.create({ data: { connector: 'xero', accessToken: 'test', expiresAt: new Date(now.getTime() + 3_600_000), tenantId: 'tenant-shop-question' } })
  await w.db.$transaction(async (tx) => {
    await replaceXeroTaxRateList(tx, {
      tenantId: 'tenant-shop-question', fetchedAt: now,
      rows: [{ taxType: 'TAX131', name: 'TAX131', status: 'ACTIVE', reportTaxType: null, effectiveRate: '0.000000', displayTaxRate: '0.000000', components: [], canApply: { assets: false, equity: false, expenses: false, liabilities: false, revenue: true } }],
    })
    await tx.setting.upsert({ where: { key: TAX_RATE_DRIFT_LAST_CHECKED_SETTING }, create: { key: TAX_RATE_DRIFT_LAST_CHECKED_SETTING, value: now.toISOString() }, update: { value: now.toISOString() } })
  })
  await w.db.salesOrder.update({ where: { id: w.s.orderId }, data: { euVatRegime: scheme === 'IOSS' ? 'IOSS' : 'DDP', euVatLineAccount: '2200', euVatRegimeStampedAt: now, euVatRegimeBasis: { scheme: { schemePostingTaxType: 'TAX131' } } } })
  try {
    await body()
  } finally {
    await w.db.accountingToken.deleteMany({ where: { connector: 'xero' } })
    // Other tests need an empty Xero tax list, in whatever order the files run.
    await w.db.xeroTaxRate.deleteMany({ where: { tenantId: 'tenant-shop-question' } })
    await w.db.xeroTaxRateList.deleteMany({ where: { tenantId: 'tenant-shop-question' } })
    await w.db.setting.deleteMany({ where: { key: TAX_RATE_DRIFT_LAST_CHECKED_SETTING } })
    for (const key of Object.keys(settings)) {
      const previous = before.get(key)
      if (previous === undefined) await w.db.setting.deleteMany({ where: { key } })
      else await w.db.setting.update({ where: { key }, data: { value: previous } })
    }
  }
}

/**
 * The signed-in user has a row while `run` runs, so what is logged in their name is kept instead of failing its foreign key. A row made here goes
 * again, with those log entries, also when `run` fails: the scratch-database guard refuses the next test file while `users` holds one.
 */
async function withSignedInRow(db: World['db'], run: () => Promise<void>) {
  if (await db.user.findUnique({ where: { id: SIGNED_IN.id }, select: { id: true } })) return run()
  await db.user.create({ data: { ...SIGNED_IN, name: 'staff', passwordHash: 'x' } })
  try {
    await run()
  } finally {
    await db.activityLog.deleteMany({ where: { userId: SIGNED_IN.id } })
    await db.user.delete({ where: { id: SIGNED_IN.id } })
  }
}

export async function withCaseRefunds(options: WorldOptions & OrderMoney, body: (world: CaseRefundWorld) => Promise<void>) {
  await withWorld({ ...options, caseKind: 'none' }, (w) => withSignedInRow(w.db, async () => {
    const { db } = w
    const before = new Map((await db.setting.findMany({ where: { key: { in: Object.keys(SETTINGS) } } })).map((row) => [row.key, row.value]))
    for (const [key, value] of Object.entries(SETTINGS)) await db.setting.upsert({ where: { key }, create: { key, value }, update: { value } })
    const retireRate = await priceOrder(w, options)
    if (options.reverseCharge) await db.setting.upsert({ where: { key: REVERSE_CHARGE_SETTING }, create: { key: REVERSE_CHARGE_SETTING, value: REVERSE_CHARGE_CODE }, update: { value: REVERSE_CHARGE_CODE } })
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
      if (options.scheme) await withScheme(world as CaseRefundWorld, options.scheme, () => body(world as CaseRefundWorld))
      else await body(world as CaseRefundWorld)
    } finally {
      await retireRate()
      if (options.reverseCharge) await db.setting.deleteMany({ where: { key: REVERSE_CHARGE_SETTING } })
      for (const key of Object.keys(SETTINGS)) {
        const previous = before.get(key)
        if (previous === undefined) await db.setting.deleteMany({ where: { key } })
        else await db.setting.update({ where: { key }, data: { value: previous } })
      }
    }
  }))
}

const r2 = (value: number) => Math.round(value * 100) / 100 + 0 // (never -0)
const n = (value: unknown) => Number(value ?? 0)

/**
 * What a finished order must show: `sent` units left stock at 4 each, `kept` money (order currency, at rate `fx`) stayed, the rest went back.
 * Sales are the invoice, what the batch and refund journals moved, and the credit notes. Figures are DR less CR in the base currency.
 */
export async function assertFinished(w: CaseRefundWorld, expected: { sent: number; kept: number; fx?: number; /** The order's net without VAT, order currency. */ invoiced?: number }, label: string) {
  const books = await w.finish()
  const credited = (await w.db.salesOrderRefund.findMany({ where: { orderId: w.s.orderId, deletedAt: null, creditNoteNumber: { not: null } }, select: { totalBase: true } }))
    .reduce((sum, row) => sum + n(row.totalBase), 0)
  const cost = 4 * expected.sent
  const fx = expected.fx ?? 1
  const net = async (batch: number, code: string) => r2(batch + await w.refundNet(code))
  assert.deepEqual(
    { allocated: await net(books.allocated, '1210'), unearned: await net(books.unearned, '2100'), sales: r2(await net(books.sales, '4000') + credited - (expected.invoiced ?? 50) / fx), cogs: await net(books.cogs, '5000'), inventory: await net(books.inventory, '1200'), layers: books.layerChange, reserved: (await w.stock()).reserved },
    { allocated: 0, unearned: 0, sales: r2(-expected.kept / fx), cogs: cost, inventory: r2(-cost), layers: r2(-cost), reserved: 0 },
    label,
  )
}

/**
 * One unit per line at these net prices, the VAT of each line (and of shipping) rounded by itself, as the shop rounds it. `lineTax` is
 * for prices entered with VAT: 24.99 is 20.83 and 4.16.
 */
export async function lineRounded(w: CaseRefundWorld, nets: number[], vat: number, digits: number, shippingNet = 0, lineTax?: number) {
  const round = (value: number) => Number(value.toFixed(digits))
  for (const [index, net] of nets.entries()) {
    const tax = lineTax ?? round(net * vat)
    await w.db.salesOrderLine.update({ where: { id: w.lines[index]! }, data: { unitPriceForeign: net, unitPriceBase: net, totalForeign: net, totalBase: net, taxForeign: tax, taxBase: tax } })
  }
  const net = round(nets.reduce((sum, value) => sum + value, 0))
  const tax = round(nets.reduce((sum, value) => sum + (lineTax ?? round(value * vat)), 0) + round(shippingNet * vat))
  const total = round(net + shippingNet + tax)
  await w.db.salesOrder.update({ where: { id: w.s.orderId }, data: {
    subtotalForeign: net, subtotalBase: net, shippingForeign: shippingNet, shippingBase: shippingNet, taxForeign: tax, taxBase: tax, totalForeign: total, totalBase: total,
  } })
  await w.batch()
  await w.ship(nets.map(() => 1))
  await w.batch()
  return total
}
