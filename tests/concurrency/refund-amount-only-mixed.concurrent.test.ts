import './scratch-database-setup' // FIRST: refuses to load unless the scratch DB was verified (o3d-yvn8)
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test, { mock } from 'node:test'
import { config } from 'dotenv'

import { INTEGRATION_PLUGIN_SETTING_KEYS } from '../../lib/integration-plugin-keys.ts'

/**
 * AMOUNT-ONLY GOODS LINES THROUGH THE REAL WRITER (syncWcRefund -> createRefund -> createSalesOrderRefund), against a real PostgreSQL (scratch database).
 * An amount-only goods line is money returned on a goods line with NO quantity (a partial-price refund). Beside a quantity line, a shipping line or a fee line it is its own refund line, linked to its ORDER line, qty 0, with its stated net and VAT. The sync's mapping is unit-tested against a double; these tests drive the same shapes through the real writer and read the rows it leaves:
 *   - the posted-VAT check refuses a stated VAT the line's rate cannot explain, and nothing is recorded;
 *   - the per-target cap holds the line to the net it has left across ALL the order's refunds, also on a line a quantity refund already part-refunded;
 *   - a mixed refund on EAS rate 182 is recorded and held with the Sales Invoices switch on, and refused by the per-line fence with it off;
 *   - a foreign-currency order keeps the net, the VAT and the base figure of the line; an IOSS (scheme) order freezes the scheme posting type on it;
 *   - a refund parked PENDING (its amount does not reconcile) is applied by the next delivery, and the one after that is already applied;
 *   - the credit note carries the line as quantity 1, with no ItemCode, on the line's own tax code;
 *   - with refunds returning stock in transit, the amount-only line adds no return expectation line and no COGS snapshot.
 */
const RUN = process.env.RUN_DB_CONCURRENCY_TESTS === '1'
const skip = !RUN && 'set RUN_DB_CONCURRENCY_TESTS=1'

let depsPromise: ReturnType<typeof loadDepsOnce> | undefined
function loadDeps() { depsPromise ??= loadDepsOnce(); return depsPromise }
async function loadDepsOnce() {
  config({ path: '.env.local', quiet: true })
  config({ quiet: true })
  mock.module('../../lib/domain/sales/post-refund-release.ts', { namedExports: { releaseReservationsAfterRefund: async () => undefined } })
  mock.module('next/headers', { namedExports: { headers: async () => new Headers(), cookies: async () => ({ get: () => undefined, getAll: () => [], has: () => false }) } })
  mock.module('next/cache', { namedExports: { revalidatePath: () => {}, revalidateTag: () => {}, unstable_cache: (fn: unknown) => fn } })
  const realAuth = await import('../../lib/auth/server.ts')
  mock.module('../../lib/auth/server.ts', { namedExports: { ...realAuth, requirePermission: async () => ({ user: { id: 'amount-only-test' } }), requireFreshPermission: async () => ({ user: { id: 'amount-only-test' } }), freshAuthFailureResult: () => null } })
  const [{ db }, actions, bypass, { getBaseCurrencyCode }] = await Promise.all([
    import('../../lib/db/index.ts'), import('../../app/actions/sales.ts'), import('../../lib/internal-action-bypass.ts'), import('../../lib/base-currency.ts'),
  ])
  return { db, createRefund: actions.createRefund, bypass: bypass.INTERNAL_ACTION_BYPASS, baseCurrency: await getBaseCurrencyCode() }
}
type Deps = Awaited<ReturnType<typeof loadDepsOnce>>
type Db = Deps['db']

const TRANSIT_SWITCH = 'refund_returns_in_transit_enabled'

/** Xero active, sync on, credit notes posting, every account configured; the Sales Invoices switch as asked. Returns what to put back. */
async function configure(db: Db, switchOn: boolean, extra: Record<string, string> = {}): Promise<() => Promise<void>> {
  const entries: Array<[string, string]> = Object.entries({
    [INTEGRATION_PLUGIN_SETTING_KEYS.xero]: 'true', xero_sync_enabled: 'true', xero_sync_credit_note: 'draft', xero_sync_sales_invoice: switchOn ? 'draft' : 'off',
    xero_sales_account: '200', xero_shipping_account: '260', xero_discount_account: '270', xero_eu_vat_ioss_account: '821', xero_eu_vat_ddp_account: '232', xero_eu_fee_account: '232', xero_rounding_difference_account: '860',
    ...extra,
  })
  const before = new Map((await db.setting.findMany({ where: { key: { in: entries.map(([k]) => k) } } })).map((row) => [row.key, row.value]))
  for (const [key, value] of entries) await db.setting.upsert({ where: { key }, create: { key, value }, update: { value } })
  return async () => {
    for (const [key] of entries) {
      const previous = before.get(key)
      if (previous === undefined) await db.setting.deleteMany({ where: { key } })
      else await db.setting.update({ where: { key }, data: { value: previous } })
    }
  }
}

/** The stored Xero tax-rate list the treatment proves the scheme posting type against. */
async function seedXeroList(db: Db, rates: Record<string, string>) {
  const { replaceXeroTaxRateList } = await import('../../lib/connectors/xero/tax-rate-store.ts')
  const { TAX_RATE_DRIFT_LAST_CHECKED_SETTING } = await import('../../lib/connectors/xero/tax-rate-drift-sweeper.ts')
  const now = new Date()
  await db.accountingToken.deleteMany({ where: { connector: 'xero' } })
  await db.accountingToken.create({ data: { connector: 'xero', accessToken: 'test', expiresAt: new Date(now.getTime() + 3_600_000), tenantId: 'tenant-amount-only-test' } })
  await db.$transaction(async (tx) => {
    await replaceXeroTaxRateList(tx, {
      tenantId: 'tenant-amount-only-test',
      fetchedAt: now,
      rows: Object.entries(rates).map(([taxType, effectiveRate]) => ({ taxType, name: taxType, status: 'ACTIVE' as const, reportTaxType: null, effectiveRate, displayTaxRate: effectiveRate, components: [], canApply: { assets: false, equity: false, expenses: false, liabilities: false, revenue: true } })),
    })
    await tx.setting.upsert({ where: { key: TAX_RATE_DRIFT_LAST_CHECKED_SETTING }, create: { key: TAX_RATE_DRIFT_LAST_CHECKED_SETTING, value: now.toISOString() }, update: { value: now.toISOString() } })
  })
}

type Fixture = Awaited<ReturnType<typeof seed>>

/**
 * One SHIPPED order at ONE VAT rate (`rate`, default 20%), in the base currency or in `foreign` (a currency code and its rate to base: base = foreign / fx):
 *   Widget  qty 2 x 50.00 net, VAT 20.00  (WooCommerce line 501), shipped 2 from a cost layer at 30.00 a unit;
 *   Gadget  qty 1 x 40.00 net, VAT  8.00  (WooCommerce line 502);
 *   shipping 10.00 net, VAT 2.00.
 * At 20% the order is net 150.00, VAT 30.00, gross 180.00. `stamp` 'IOSS' makes it an EU scheme order stamped on account 821.
 * Amounts are in the order's currency; every VAT figure is rate x net, so the writer's posted-VAT check finds them consistent.
 */
async function seed(deps: Deps, opts: { rate?: string; foreign?: { code: string; fx: string }; stamp?: 'IOSS'; schemeRate?: boolean; journaled?: boolean } = {}) {
  const { db } = deps
  const { Prisma } = await import('../../app/generated/prisma/client.ts')
  const D = (v: string | number) => new Prisma.Decimal(v)
  const suffix = randomUUID().slice(0, 8)
  const rateText = opts.rate ?? '0.2'
  const fx = D(opts.foreign?.fx ?? '1')
  const base = (foreign: string) => D(foreign).div(fx).toDecimalPlaces(4)
  const taxOf = (net: string) => D(net).mul(D(rateText)).toDecimalPlaces(4).toString()
  const rate = await db.taxRate.create({
    data: {
      name: `AO VAT ${suffix}`, rate: D(rateText), usedFor: 'SALES', accountingTaxType: `AO_OUT_${suffix}`, countryCode: 'DE', taxCategory: 'STANDARD', active: true,
      ...(opts.schemeRate ? { reportingCategory: 'IOSS', schemePostingTaxType: 'TAX131' } : {}),
    },
  })
  const product = await db.product.create({ data: { sku: `AO-${suffix}`, name: `ao ${suffix}`, type: 'SIMPLE' }, select: { id: true } })
  const gadget = await db.product.create({ data: { sku: `AOG-${suffix}`, name: `ao gadget ${suffix}`, type: 'SIMPLE' }, select: { id: true } })
  const main = await db.warehouse.create({ data: { code: `AM${suffix}`, name: `ao main ${suffix}` }, select: { id: true } })
  const returns = await db.warehouse.create({ data: { code: `AR${suffix}`, name: `ao returns ${suffix}` }, select: { id: true } })
  const layer = await db.costLayer.create({ data: { productId: product.id, warehouseId: main.id, receivedQty: D('2'), remainingQty: D('0'), unitCostBase: D('30') }, select: { id: true } })
  const gadgetLayer = await db.costLayer.create({ data: { productId: gadget.id, warehouseId: main.id, receivedQty: D('1'), remainingQty: D('0'), unitCostBase: D('12') }, select: { id: true } })
  const line = (description: string, qty: string, unitNet: string, externalLineItemId: number, productId: string) => {
    const net = D(unitNet).mul(D(qty)).toString()
    return {
      description, productId, qty: D(qty), unitPriceForeign: D(unitNet), unitPriceBase: base(unitNet), taxForeign: D(taxOf(net)), taxBase: base(taxOf(net)),
      totalForeign: D(net), totalBase: base(net), taxRateId: rate.id, externalLineItemId,
    }
  }
  const stampData = opts.stamp === 'IOSS'
    ? { euVatRegime: 'IOSS' as const, euVatLineAccount: '821', euVatRegimeStampedAt: new Date(), euVatRegimeBasis: { version: 1, outcome: 'SCHEME', scheme: { imsRateIds: [rate.id], schemePostingTaxType: 'TAX131' }, warnings: [] } }
    : {}
  const order = await db.salesOrder.create({
    data: {
      orderNumber: `AO-${suffix}`, status: 'SHIPPED', currency: opts.foreign?.code ?? deps.baseCurrency, fxRateToBase: fx, pricesIncludeVat: false, taxRateName: rate.name, taxRatePercent: D(rateText),
      subtotalForeign: D('150'), subtotalBase: base('150'), taxForeign: D(taxOf('150')), taxBase: base(taxOf('150')), totalForeign: D('150').add(D(taxOf('150'))), totalBase: base(D('150').add(D(taxOf('150'))).toString()),
      shippingForeign: D('10'), shippingBase: base('10'),
      ...stampData,
      lines: { create: [line('Widget', '2', '50', 501, product.id), line('Gadget', '1', '40', 502, gadget.id)] },
    },
    select: { id: true, lines: { select: { id: true, description: true } } },
  })
  const widget = order.lines.find((l) => l.description === 'Widget')!.id
  const gadgetLine = order.lines.find((l) => l.description === 'Gadget')!.id
  await db.shipment.create({
    data: {
      orderId: order.id, warehouseId: main.id, status: 'SHIPPED', shippedAt: new Date(),
      // `journaled`: the batch already costed this shipment, so a refund of its stock owes a COGS reversal and its accounting staging follows.
      ...(opts.journaled ? { shipmentJournalDate: new Date('2026-01-02T00:00:00.000Z'), cogsRelievedFromInventoryAt: new Date('2026-01-02T00:00:00.000Z') } : {}),
      lines: { create: [
        { lineId: widget, productId: product.id, qty: D('2'), costLayerSnapshot: [{ costLayerId: layer.id, qty: '2', unitCostBase: '30' }] },
        { lineId: gadgetLine, productId: gadget.id, qty: D('1'), costLayerSnapshot: [{ costLayerId: gadgetLayer.id, qty: '1', unitCostBase: '12' }] },
      ] },
    },
  })
  await db.stockLevel.create({ data: { productId: product.id, warehouseId: main.id, quantity: D('0'), reservedQty: D('0') } })
  await db.stockLevel.create({ data: { productId: gadget.id, warehouseId: main.id, quantity: D('0'), reservedQty: D('0') } })
  const externalOrderId = nextExternalOrderId++
  await db.shoppingOrderLink.create({ data: { orderId: order.id, connector: 'woocommerce', externalOrderId: String(externalOrderId) } })
  return { rate, orderId: order.id, widget, gadget: gadgetLine, productId: product.id, gadgetProductId: gadget.id, mainId: main.id, returnsId: returns.id, externalOrderId, suffix }
}

async function cleanup(db: Db, fx: Fixture | undefined) {
  if (!fx) return
  const refunds = await db.salesOrderRefund.findMany({ where: { orderId: fx.orderId }, select: { id: true } })
  const ids = refunds.map((r) => r.id)
  await db.accountingSyncLog.deleteMany({ where: { referenceId: { in: [...ids, fx.orderId] } } }).catch(() => {})
  await db.accountingEvent.deleteMany({ where: { sourceEntityId: { in: ids } } }).catch(() => {})
  // The refund's COGS reversal and its in-transit return leave subledger rows keyed by the refund id.
  await db.cogsSubledgerMovement.deleteMany({ where: { sourceRef: { in: ids } } }).catch(() => {})
  await db.transitSubledgerMovement.deleteMany({ where: { sourceRef: { in: ids } } }).catch(() => {})
  await db.returnExpectationLine.deleteMany({ where: { expectation: { orderId: fx.orderId } } }).catch(() => {})
  await db.returnExpectation.deleteMany({ where: { orderId: fx.orderId } }).catch(() => {})
  await db.salesOrderRefundLine.deleteMany({ where: { refund: { orderId: fx.orderId } } }).catch(() => {})
  await db.salesOrderRefund.deleteMany({ where: { orderId: fx.orderId } }).catch(() => {})
  await db.integrationOutbox.deleteMany({ where: { operation: 'refund.reservation-release', payloadJson: { path: ['orderId'], equals: fx.orderId } } }).catch(() => {})
  await db.shoppingSyncLog.deleteMany({ where: { OR: [{ entityId: fx.orderId }, { externalId: { in: ids } }] } }).catch(() => {})
  await db.shoppingOrderLink.deleteMany({ where: { orderId: fx.orderId } }).catch(() => {})
  await db.activityLog.deleteMany({ where: { entityId: { in: [fx.orderId, ...ids] } } }).catch(() => {})
  const products = { in: [fx.productId, fx.gadgetProductId] }
  await db.stockMovement.deleteMany({ where: { productId: products } }).catch(() => {})
  await db.costLayerSourceLine.deleteMany({ where: { costLayer: { productId: products } } }).catch(() => {})
  await db.costLayer.deleteMany({ where: { productId: products } }).catch(() => {})
  await db.shipmentLine.deleteMany({ where: { shipment: { orderId: fx.orderId } } }).catch(() => {})
  await db.shipment.deleteMany({ where: { orderId: fx.orderId } }).catch(() => {})
  await db.orderAllocation.deleteMany({ where: { orderId: fx.orderId } }).catch(() => {})
  await db.salesOrderLine.deleteMany({ where: { orderId: fx.orderId } }).catch(() => {})
  await db.salesOrder.deleteMany({ where: { id: fx.orderId } }).catch(() => {})
  await db.stockLevel.deleteMany({ where: { productId: products } }).catch(() => {})
  await db.warehouse.deleteMany({ where: { id: { in: [fx.mainId, fx.returnsId] } } }).catch(() => {})
  await db.product.deleteMany({ where: { id: { in: [fx.productId, fx.gadgetProductId] } } }).catch(() => {})
  await db.taxRate.deleteMany({ where: { id: fx.rate.id } }).catch(() => {})
  await db.xeroTaxRateList.deleteMany({ where: { connector: 'xero' } }).catch(() => {})
  await db.xeroTaxRate.deleteMany({ where: { connector: 'xero' } }).catch(() => {})
  await db.setting.deleteMany({ where: { key: 'xero_tax_rate_drift_last_checked_at' } }).catch(() => {})
  await db.accountingToken.deleteMany({ where: { connector: 'xero', tenantId: 'tenant-amount-only-test' } }).catch(() => {})
}

// Counters from a random start: ids never collide inside this run (a random draw per call could), and a collision with another run is as unlikely as before.
let nextExternalOrderId = 7_000_000 + Math.floor(Math.random() * 1_000_000)
let nextWooRefundId = 3_000_000 + Math.floor(Math.random() * 3_000_000)
const wooRefundId = () => nextWooRefundId++
const money = (n: number) => n.toFixed(2)

type Wc182 = { id: number; total: string }
/** A WooCommerce amount-only goods line on the order's Gadget (WooCommerce line 502): `net` and `tax` returned, quantity 0. */
const amountOnlyGadget = (net: string, tax: string, taxes?: Wc182[]) => ({
  id: 505, name: 'Gadget', product_id: 11, variation_id: 0, quantity: 0, tax_class: '', subtotal: '0', subtotal_tax: '0', total: `-${net}`, total_tax: `-${tax}`, sku: 'GADGET',
  meta_data: [{ id: 2, key: '_refunded_item_id', value: '502' }], refund_total: Number(net) + Number(tax), ...(taxes ? { taxes } : {}),
})
/** A WooCommerce amount-only line on the Widget (WooCommerce line 501). */
const amountOnlyWidget = (net: string, tax: string) => ({ ...amountOnlyGadget(net, tax), id: 506, name: 'Widget', product_id: 10, sku: 'WIDGET', meta_data: [{ id: 3, key: '_refunded_item_id', value: '501' }] })
/** A WooCommerce QUANTITY line: `qty` units of the Widget at 50.00 net + 10.00 VAT a unit. */
const widgetUnits = (qty: number) => ({
  id: 504, name: 'Widget', product_id: 10, variation_id: 0, quantity: -qty, tax_class: '', subtotal: `-${money(50 * qty)}`, subtotal_tax: `-${money(10 * qty)}`, total: `-${money(50 * qty)}`, total_tax: `-${money(10 * qty)}`, sku: 'WIDGET',
  meta_data: [{ id: 1, key: '_refunded_item_id', value: '501' }], refund_total: 60 * qty,
})
const shippingRefund = (net: string, tax: string, taxes: Wc182[] = []) => ({ id: 5, method_title: 'Shipping', method_id: 'flat_rate', total: `-${net}`, total_tax: `-${tax}`, taxes, meta_data: [] })
const wcRefund = (id: number, parent: number, amount: string, parts: { line_items?: unknown[]; shipping_lines?: unknown[] }) => ({
  id, parent_id: parent, date_created: '2026-11-02T10:00:00', date_created_gmt: '2026-11-02T10:00:00', amount, reason: 'r', refunded_by: 1, refunded_payment: false, meta_data: [],
  line_items: parts.line_items ?? [], shipping_lines: parts.shipping_lines ?? [],
})

const refundsOf = (deps: Deps, orderId: string) => deps.db.salesOrderRefund.findMany({ where: { orderId }, select: { id: true, totalForeign: true, totalBase: true, statedGrossForeign: true, eas182StatedTaxForeign: true, eas182HeldAt: true, creditNoteNumber: true, returnInTransit: true } })
const linesOf = (deps: Deps, refundId: string) => deps.db.salesOrderRefundLine.findMany({ where: { refundId }, select: { id: true, salesOrderLineId: true, qty: true, totalForeign: true, totalBase: true, chargedTaxForeign: true, postedTaxRate: true, accountingTaxType: true, postingTaxType: true, schemeTaxRateValue: true, lineKind: true, costLayerSnapshot: true } })
const syncRefund = async (externalOrderId: number, refund: unknown) => (await import('../../lib/connectors/woocommerce/sync/refund-sync.ts')).syncWcRefund(externalOrderId, refund as never)

// ---------------------------------------------------------------------------------------------------------------------------------------------------------------

test('[amount-only] the posted-VAT check refuses a stated VAT the line\'s rate cannot explain: parked QUARANTINED with the money-already-returned warning, nothing recorded; the right VAT is recorded', { skip }, async (t) => {
  const deps = await loadDeps()
  const restore = await configure(deps.db, false)
  t.after(restore)
  const fx = await seed(deps)
  t.after(async () => { await cleanup(deps.db, fx) })
  // 10.00 net with 5.00 VAT on a 20% line (2.00 is what its rate bears), beside a shipping refund.
  const badId = wooRefundId()
  const bad = await syncRefund(fx.externalOrderId, wcRefund(badId, fx.externalOrderId, '21.00', { line_items: [amountOnlyGadget('10.00', '5.00')], shipping_lines: [shippingRefund('5.00', '1.00')] }))
  assert.equal(bad.outcome, 'quarantined-refusal', bad.error)
  assert.match(bad.error ?? '', /returned 15\.00 of the customer's money[\s\S]*credit note would come to 12\.00/)
  assert.match(bad.error ?? '', /do NOT issue another storefront refund/)
  assert.equal((await refundsOf(deps, fx.orderId)).length, 0, 'nothing recorded')
  const park = await deps.db.shoppingSyncLog.findMany({ where: { entityId: fx.orderId, externalId: String(badId), status: 'QUARANTINED' }, select: { errorMessage: true } })
  assert.equal(park.length, 1, 'one quarantined park')
  // The same refund with the VAT the rate bears is recorded (a delivery with a corrected refund id, as a fresh refund).
  const good = await syncRefund(fx.externalOrderId, wcRefund(wooRefundId(), fx.externalOrderId, '18.00', { line_items: [amountOnlyGadget('10.00', '2.00')], shipping_lines: [shippingRefund('5.00', '1.00')] }))
  assert.equal(good.outcome, 'applied', good.error)
  const refunds = await refundsOf(deps, fx.orderId)
  assert.equal(refunds.length, 1)
  assert.equal(refunds[0]!.totalForeign.toString(), '15')
  const lines = await linesOf(deps, refunds[0]!.id)
  const only = lines.find((l) => l.salesOrderLineId === fx.gadget)
  assert.equal(Number(only?.qty), 0)
  assert.equal(only?.totalForeign.toString(), '10')
  assert.equal(only?.chargedTaxForeign?.toString(), '2')
})

test('[amount-only] the per-target cap: an amount-only line over what the order line has left across ALL its refunds is refused (nothing recorded); the remainder exactly is recorded', { skip }, async (t) => {
  const deps = await loadDeps()
  const restore = await configure(deps.db, false)
  t.after(restore)
  const fx = await seed(deps)
  t.after(async () => { await cleanup(deps.db, fx) })
  // Shipping is refunded 1.00 + 0.20 each time (the order charged 10.00), so only the Gadget's cap can refuse these.
  const refund = (net: string, tax: string) => syncRefund(fx.externalOrderId, wcRefund(wooRefundId(), fx.externalOrderId, money(Number(net) + Number(tax) + 1.2), { line_items: [amountOnlyGadget(net, tax)], shipping_lines: [shippingRefund('1.00', '0.20')] }))
  const first = await refund('30.00', '6.00')
  assert.equal(first.outcome, 'applied', first.error)
  // The Gadget bore 40.00 net: 10.00 is left, 20.00 is over.
  const over = await refund('20.00', '4.00')
  assert.notEqual(over.outcome, 'applied')
  assert.equal(over.outcome, 'quarantined-refusal', over.error)
  assert.match(over.error ?? '', /Gadget \(20\.00 net\) is more than it has left to refund \(10\.00 net, after earlier refunds\)/)
  assert.equal((await refundsOf(deps, fx.orderId)).length, 1, 'the over-cap refund recorded nothing')
  const exact = await refund('10.00', '2.00')
  assert.equal(exact.outcome, 'applied', exact.error)
  const refunds = await refundsOf(deps, fx.orderId)
  assert.equal(refunds.length, 2)
  // And now the line is spent: one more cent of net is refused.
  const spent = await refund('0.01', '0.00')
  assert.equal(spent.outcome, 'quarantined-refusal', spent.error)
  assert.match(spent.error ?? '', /Gadget \(0\.01 net\) is more than it has left to refund \(0\.00 net, after earlier refunds\)/)
  assert.equal((await refundsOf(deps, fx.orderId)).length, 2)
})

test('[amount-only] on a line a QUANTITY refund already part-refunded: the cap counts the units refunded, and the amount-only line is bounded by what is left', { skip }, async (t) => {
  const deps = await loadDeps()
  const restore = await configure(deps.db, false)
  t.after(restore)
  const fx = await seed(deps)
  t.after(async () => { await cleanup(deps.db, fx) })
  // 1 of the Widget's 2 units (50.00 net + 10.00 VAT) beside an amount-only refund of the Gadget, so the refund is mixed and enforces the per-target balances.
  const units = await syncRefund(fx.externalOrderId, wcRefund(wooRefundId(), fx.externalOrderId, '72.00', { line_items: [widgetUnits(1), amountOnlyGadget('10.00', '2.00')], shipping_lines: [] }))
  assert.equal(units.outcome, 'applied', units.error)
  // 50.00 of net is left on the Widget: an amount-only 30.00 + 6.00 VAT beside a shipping refund fits.
  const partial = await syncRefund(fx.externalOrderId, wcRefund(wooRefundId(), fx.externalOrderId, '42.00', { line_items: [amountOnlyWidget('30.00', '6.00')], shipping_lines: [shippingRefund('5.00', '1.00')] }))
  assert.equal(partial.outcome, 'applied', partial.error)
  // 20.00 is left: 25.00 is refused, 20.00 is recorded.
  const over = await syncRefund(fx.externalOrderId, wcRefund(wooRefundId(), fx.externalOrderId, '36.00', { line_items: [amountOnlyWidget('25.00', '5.00')], shipping_lines: [shippingRefund('5.00', '1.00')] }))
  assert.equal(over.outcome, 'quarantined-refusal', over.error)
  assert.match(over.error ?? '', /Widget \(25\.00 net\) is more than it has left to refund \(20\.00 net, after earlier refunds\)/)
  assert.equal((await refundsOf(deps, fx.orderId)).length, 2)
  const rest = await syncRefund(fx.externalOrderId, wcRefund(wooRefundId(), fx.externalOrderId, '30.00', { line_items: [amountOnlyWidget('20.00', '4.00')], shipping_lines: [shippingRefund('5.00', '1.00')] }))
  assert.equal(rest.outcome, 'applied', rest.error)
  const widgetNet = (await deps.db.salesOrderRefundLine.findMany({ where: { salesOrderLineId: fx.widget, refund: { orderId: fx.orderId } }, select: { totalForeign: true } })).reduce((sum, l) => sum + Number(l.totalForeign), 0)
  assert.equal(widgetNet, 100, 'the Widget\'s whole net is now refunded: 50 (unit) + 30 + 20')
})

// ---------------------------------------------------------------------------------------------------------------------------------------------------------------

const COUNT = 'eu_vat_refund182_held_count'
const THRESHOLD = 'eu_vat_refund182_hold_threshold'

test('[amount-only] a MIXED refund on EAS rate 182 (EAS re-prices 19% VAT to 20%): recorded and held with the Sales Invoices switch ON, the line carrying its stated VAT; with the switch OFF the per-line fence refuses it and nothing is recorded', { skip }, async (t) => {
  const deps = await loadDeps()
  const restoreOn = await configure(deps.db, true, { [COUNT]: '0', [THRESHOLD]: '10' })
  t.after(restoreOn)
  const on = await seed(deps, { rate: '0.19', stamp: 'IOSS', schemeRate: true })
  const off = await seed(deps, { rate: '0.19', stamp: 'IOSS', schemeRate: true })
  t.after(async () => { await cleanup(deps.db, on); await cleanup(deps.db, off) })
  await seedXeroList(deps.db, { TAX131: '0.000000' })
  // 10.00 + 2.00 VAT on the Gadget (19% would bear 1.90) beside shipping 5.00 + 1.00 (19% would bear 0.95), all booked on rate 182.
  const mixed = (parent: number) => wcRefund(wooRefundId(), parent, '18.00', { line_items: [amountOnlyGadget('10.00', '2.00', [{ id: 182, total: '-2.00' }])], shipping_lines: [shippingRefund('5.00', '1.00', [{ id: 182, total: '-1.00' }])] })
  const recorded = await syncRefund(on.externalOrderId, mixed(on.externalOrderId))
  assert.notEqual(recorded.outcome, 'quarantined-refusal', recorded.error)
  const refunds = await refundsOf(deps, on.orderId)
  assert.equal(refunds.length, 1, 'recorded: ' + (recorded.error ?? ''))
  assert.equal(refunds[0]!.statedGrossForeign?.toString(), '18')
  assert.equal(refunds[0]!.eas182StatedTaxForeign?.toString(), '3', 'the 182 tax is summed across the amount-only line and the shipping line')
  assert.ok(refunds[0]!.eas182HeldAt, 'held (the first of the first N)')
  const gadget = (await linesOf(deps, refunds[0]!.id)).find((l) => l.salesOrderLineId === on.gadget)
  assert.equal(Number(gadget?.qty), 0)
  assert.equal(gadget?.totalForeign.toString(), '10')
  assert.equal(gadget?.chargedTaxForeign?.toString(), '2', 'the stated VAT, not the 19% the line bore')
  // Switch OFF: the 182 figure is not honoured and the old per-line fence meets the re-priced VAT.
  const restoreOff = await configure(deps.db, false, { [COUNT]: '0', [THRESHOLD]: '10' })
  const refused = await syncRefund(off.externalOrderId, mixed(off.externalOrderId))
  await restoreOff()
  assert.equal(refused.outcome, 'quarantined-refusal', refused.error)
  assert.match(refused.error ?? '', /credit note would come to/, 'refused by the posted-VAT fence, which the rate-182 route replaces only with the switch on')
  assert.equal((await refundsOf(deps, off.orderId)).length, 0, 'not recorded with the switch off')
  assert.equal((await deps.db.setting.findUnique({ where: { key: COUNT } }))?.value, '1', 'only the recorded refund was counted')
})

test('[amount-only] a FOREIGN-currency order: the line keeps its net and VAT in the order currency and its base figure at the order\'s rate; the refund totals reconcile', { skip }, async (t) => {
  const deps = await loadDeps()
  const restore = await configure(deps.db, false)
  t.after(restore)
  const foreignCode = deps.baseCurrency === 'EUR' ? 'USD' : 'EUR'
  const fx = await seed(deps, { foreign: { code: foreignCode, fx: '1.25' } })
  t.after(async () => { await cleanup(deps.db, fx) })
  const outcome = await syncRefund(fx.externalOrderId, wcRefund(wooRefundId(), fx.externalOrderId, '13.20', { line_items: [amountOnlyGadget('10.00', '2.00')], shipping_lines: [shippingRefund('1.00', '0.20')] }))
  assert.equal(outcome.outcome, 'applied', outcome.error)
  const refunds = await refundsOf(deps, fx.orderId)
  assert.equal(refunds.length, 1)
  assert.equal(refunds[0]!.totalForeign.toString(), '11')
  assert.equal(refunds[0]!.totalBase.toString(), '8.8', '11.00 / 1.25')
  const gadget = (await linesOf(deps, refunds[0]!.id)).find((l) => l.salesOrderLineId === fx.gadget)
  assert.equal(gadget?.totalForeign.toString(), '10')
  assert.equal(gadget?.totalBase.toString(), '8', '10.00 / 1.25')
  assert.equal(gadget?.chargedTaxForeign?.toString(), '2')
  // The Xero credit note carries the FOREIGN amount (10.00), the order's currency, not the base 8.00; the rate to base rides beside it.
  const cn = await deps.db.accountingSyncLog.findFirst({ where: { type: 'CREDIT_NOTE', referenceId: refunds[0]!.id }, select: { payload: true } })
  const cnLine = (cn?.payload as { lines: Array<{ refundLineId?: string; unitAmount: number; quantity: number }>; currency: string }).lines.find((l) => l.refundLineId === gadget?.id)
  assert.equal(cnLine?.unitAmount, 10)
  assert.equal(cnLine?.quantity, 1)
  // The cap is held in the order's currency: the Gadget bore 40.00, so 30.00 + 6.00 more fits and 30.01 does not.
  const fits = await syncRefund(fx.externalOrderId, wcRefund(wooRefundId(), fx.externalOrderId, '37.20', { line_items: [amountOnlyGadget('30.00', '6.00')], shipping_lines: [shippingRefund('1.00', '0.20')] }))
  assert.equal(fits.outcome, 'applied', fits.error)
  const over = await syncRefund(fx.externalOrderId, wcRefund(wooRefundId(), fx.externalOrderId, '1.21', { line_items: [amountOnlyGadget('0.01', '0.00')], shipping_lines: [shippingRefund('1.00', '0.20')] }))
  assert.equal(over.outcome, 'quarantined-refusal', over.error)
  assert.match(over.error ?? '', /Gadget \(0\.01 net\) is more than it has left to refund/)
})

test('[amount-only] an IOSS (scheme) order, Sales Invoices switch on, tax on its own rate (not 182): recorded; the line freezes the scheme posting type and rate, and the credit note books the VAT on the stamped account and totals the refund', { skip }, async (t) => {
  const deps = await loadDeps()
  const restore = await configure(deps.db, true, { [COUNT]: '0', [THRESHOLD]: '0' })
  t.after(restore)
  const fx = await seed(deps, { rate: '0.19', stamp: 'IOSS', schemeRate: true })
  t.after(async () => { await cleanup(deps.db, fx) })
  await seedXeroList(deps.db, { TAX131: '0.000000' })
  const outcome = await syncRefund(fx.externalOrderId, wcRefund(wooRefundId(), fx.externalOrderId, '17.85', { line_items: [amountOnlyGadget('10.00', '1.90')], shipping_lines: [shippingRefund('5.00', '0.95')] }))
  assert.equal(outcome.outcome, 'applied', outcome.error)
  const refunds = await refundsOf(deps, fx.orderId)
  assert.equal(refunds.length, 1)
  assert.equal(refunds[0]!.eas182HeldAt, null, 'not a rate-182 refund: no hold')
  const gadget = (await linesOf(deps, refunds[0]!.id)).find((l) => l.salesOrderLineId === fx.gadget)
  assert.equal(Number(gadget?.qty), 0)
  assert.equal(gadget?.postingTaxType, 'TAX131', 'the scheme posting type is snapshotted on the line')
  assert.equal(Number(gadget?.schemeTaxRateValue), 0.19)
  const row = await deps.db.accountingSyncLog.findFirst({ where: { type: 'CREDIT_NOTE', referenceId: refunds[0]!.id }, select: { payload: true } })
  const lines = (row?.payload as { lines: Array<{ description: string; quantity: number; unitAmount: number; accountCode: string; taxType: string; itemCode?: string }> }).lines
  const gadgetLine = lines.find((l) => l.description === 'Gadget')
  assert.deepEqual([gadgetLine?.quantity, gadgetLine?.unitAmount, gadgetLine?.taxType, gadgetLine && 'itemCode' in gadgetLine], [1, 10, 'TAX131', false])
  assert.equal(lines.at(-1)?.accountCode, '821', 'the VAT is booked on the stamped account')
  assert.equal(lines.at(-1)?.unitAmount, 2.85, 'one VAT line: 1.90 + 0.95')
  assert.equal(lines.reduce((sum, l) => sum + l.unitAmount * l.quantity, 0).toFixed(2), '17.85', 'the credit note totals the refund')
})

test('[amount-only] a refund parked PENDING (its amount does not reconcile) is applied by the NEXT delivery, which clears the park; a further delivery is already applied and adds nothing', { skip }, async (t) => {
  const deps = await loadDeps()
  const restore = await configure(deps.db, false)
  t.after(restore)
  const fx = await seed(deps)
  t.after(async () => { await cleanup(deps.db, fx) })
  const id = wooRefundId()
  const parts = { line_items: [amountOnlyGadget('10.00', '2.00')], shipping_lines: [shippingRefund('5.00', '1.00')] }
  // First delivery: the storefront total (19.00) is a pound more than the lines it carries (18.00).
  const first = await syncRefund(fx.externalOrderId, wcRefund(id, fx.externalOrderId, '19.00', parts))
  assert.equal(first.outcome, 'retryable-failure', first.error)
  assert.match(first.error ?? '', /amount mismatch: mapped 18\.00 but refund total is 19\.00/)
  assert.equal((await refundsOf(deps, fx.orderId)).length, 0)
  const actionable = () => deps.db.shoppingSyncLog.findMany({ where: { entityId: fx.orderId, externalId: String(id), status: { in: ['PENDING', 'FAILED', 'QUARANTINED'] } }, select: { status: true } })
  assert.deepEqual((await actionable()).map((r) => r.status), ['PENDING'], 'parked PENDING, the one status the sweep re-attempts')
  // The next delivery (the sweep) carries the reconciled refund: applied, the park cleared.
  const second = await syncRefund(fx.externalOrderId, wcRefund(id, fx.externalOrderId, '18.00', parts))
  assert.equal(second.outcome, 'applied', second.error)
  assert.equal((await refundsOf(deps, fx.orderId)).length, 1)
  assert.equal((await actionable()).length, 0, 'no actionable park is left')
  // And once more: already applied, no second refund, no new park.
  const third = await syncRefund(fx.externalOrderId, wcRefund(id, fx.externalOrderId, '18.00', parts))
  assert.equal(third.outcome, 'already-applied', third.error)
  assert.equal((await refundsOf(deps, fx.orderId)).length, 1)
  assert.equal((await actionable()).length, 0)
})

test('[amount-only] the credit note carries the line as Quantity 1 with NO ItemCode on the line\'s own tax code, and the credit note totals the refund', { skip }, async (t) => {
  const deps = await loadDeps()
  const restore = await configure(deps.db, false)
  t.after(restore)
  const fx = await seed(deps)
  t.after(async () => { await cleanup(deps.db, fx) })
  // A mixed refund: 1 Widget unit (a quantity line), an amount-only Gadget line, and shipping.
  const outcome = await syncRefund(fx.externalOrderId, wcRefund(wooRefundId(), fx.externalOrderId, '78.00', { line_items: [widgetUnits(1), amountOnlyGadget('10.00', '2.00')], shipping_lines: [shippingRefund('5.00', '1.00')] }))
  assert.equal(outcome.outcome, 'applied', outcome.error)
  const refunds = await refundsOf(deps, fx.orderId)
  assert.equal(refunds.length, 1)
  const row = await deps.db.accountingSyncLog.findFirst({ where: { type: 'CREDIT_NOTE', referenceId: refunds[0]!.id }, select: { payload: true } })
  const lines = (row?.payload as { lines: Array<{ description: string; quantity: number; unitAmount: number; accountCode: string; taxType: string; itemCode?: string; refundLineId?: string }> }).lines
  const refundLines = await linesOf(deps, refunds[0]!.id)
  const amountOnly = lines.find((l) => l.refundLineId === refundLines.find((r) => r.salesOrderLineId === fx.gadget)?.id)
  assert.ok(amountOnly, 'the amount-only refund line is on the credit note')
  assert.equal(amountOnly.quantity, 1, 'a money-only line is Quantity 1 (its refund qty is 0)')
  assert.equal(amountOnly.unitAmount, 10)
  // The payload builder sets no itemCode on any line today; this guards against one being introduced (an ItemCode would make Xero treat the line as stock).
  for (const l of lines) assert.equal('itemCode' in l, false, `no ItemCode on "${l.description}"`)
  assert.equal(amountOnly.taxType, fx.rate.accountingTaxType, 'the tax code of the line\'s own rate')
  assert.equal(lines.reduce((sum, l) => sum + l.unitAmount * l.quantity, 0).toFixed(2), '65.00', 'net of the credit note: 50 + 10 + 5')
})

test('[amount-only] with refunds returning stock IN TRANSIT: the quantity line gets the return expectation and its cost snapshot; the amount-only line gets no expectation line and no COGS snapshot, and no stock moves at refund time', { skip }, async (t) => {
  const deps = await loadDeps()
  // Accounting staging must follow the refund (a costed shipment, Xero on, the COGS and stock accounts mapped) or no refund line is ever given a COGS snapshot and the assertions below could not fail.
  const restoreAccounts = await configure(deps.db, false, { xero_cogs_account: '500', xero_inventory_account: '630', xero_transit_account: '631' })
  t.after(restoreAccounts)
  const fx = await seed(deps, { journaled: true })
  const switchBefore = await deps.db.setting.findUnique({ where: { key: TRANSIT_SWITCH } })
  await deps.db.setting.upsert({ where: { key: TRANSIT_SWITCH }, create: { key: TRANSIT_SWITCH, value: 'true' }, update: { value: 'true' } })
  t.after(async () => {
    if (switchBefore) await deps.db.setting.update({ where: { key: TRANSIT_SWITCH }, data: { value: switchBefore.value } })
    else await deps.db.setting.deleteMany({ where: { key: TRANSIT_SWITCH } })
    await cleanup(deps.db, fx)
  })
  // The storefront refund the sync would hand over: 1 Widget unit (50.00 + 10.00 VAT) and an amount-only Gadget line (10.00 + 2.00 VAT), a return warehouse named.
  const result = await deps.createRefund(
    fx.orderId,
    [
      { lineId: fx.widget, productId: fx.productId, description: 'Widget', qty: 1, totalForeign: 50, totalBase: 50, lineKind: 'sale', chargedTaxForeign: 10 },
      { lineId: fx.gadget, productId: fx.gadgetProductId, description: 'Gadget', qty: 0, totalForeign: 10, totalBase: 10, lineKind: 'sale', chargedTaxForeign: 2 },
    ],
    'WooCommerce refund',
    fx.returnsId,
    { internalBypassToken: deps.bypass, externalRefundId: wooRefundId(), statedGrossForeign: 72, enforcePerTargetBalances: true },
  )
  assert.equal(result.success, true, result.success ? '' : result.error)
  const refunds = await refundsOf(deps, fx.orderId)
  assert.equal(refunds.length, 1)
  assert.equal(refunds[0]!.returnInTransit, true, 'the units are held in transit')
  const lines = await linesOf(deps, refunds[0]!.id)
  const qtyLine = lines.find((l) => l.salesOrderLineId === fx.widget)!
  const moneyLine = lines.find((l) => l.salesOrderLineId === fx.gadget)!
  const expectations = await deps.db.returnExpectation.findMany({ where: { orderId: fx.orderId }, include: { lines: true } })
  assert.equal(expectations.length, 1, 'one return expectation for the refund')
  assert.deepEqual(expectations[0]!.lines.map((l) => l.refundLineId), [qtyLine.id], 'only the quantity line is expected back')
  assert.equal(expectations[0]!.lines[0]!.qty.toString(), '1')
  assert.equal(await deps.db.returnExpectationLine.count({ where: { refundLineId: moneyLine.id } }), 0, 'no expectation line for the amount-only line')
  assert.equal(Number(expectations[0]!.lines[0]!.transitValueBase), 30, 'the quantity line is valued at the dispatch cost (30.00 a unit) while in transit')
  assert.ok(Array.isArray(expectations[0]!.lines[0]!.costSnapshot) && expectations[0]!.lines[0]!.costSnapshot.length > 0, 'and carries its cost snapshot')
  assert.ok(Array.isArray(qtyLine.costLayerSnapshot) && qtyLine.costLayerSnapshot.length > 0, 'the quantity line records the cost of the units (staging ran)')
  assert.deepEqual(moneyLine.costLayerSnapshot, [], 'the amount-only line, though its order line was shipped and costed, snapshots no cost: staging ran and found no units')
  assert.equal(Number(moneyLine.qty), 0)
  assert.equal(await deps.db.stockMovement.count({ where: { productId: { in: [fx.productId, fx.gadgetProductId] } } }), 0, 'no stock moves at refund time for either product: the Widget unit is in transit (not restocked) and the amount-only Gadget line returns no units')
  const cogs = await deps.db.accountingSyncLog.findMany({ where: { type: 'COGS_REVERSAL', referenceId: refunds[0]!.id }, select: { payload: true } })
  assert.ok(cogs.length > 0, 'a COGS reversal was staged (the precondition of the snapshot assertions)')
  const cogsLines = (cogs[0]!.payload as { lines: Array<{ debit?: number; credit?: number; accountCode: string }> }).lines
  assert.deepEqual(cogsLines.map((l) => [l.accountCode, l.debit ?? l.credit]), [['631', 30], ['500', 30]], 'DR Stock in Transit / CR COGS for the Widget unit only: the Gadget\'s 12.00 is not reversed')
  assert.equal(await deps.db.stockLevel.count({ where: { productId: fx.productId, warehouseId: fx.returnsId } }), 0, 'nothing is restocked at refund time: it is in transit')
})
