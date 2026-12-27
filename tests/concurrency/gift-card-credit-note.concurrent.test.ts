import './scratch-database-setup' // FIRST: refuses to load unless the scratch DB was verified
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test, { mock } from 'node:test'
import { config } from 'dotenv'

import { INTEGRATION_PLUGIN_SETTING_KEYS } from '../../lib/integration-plugin-keys.ts'

/**
 * A GIFT CARD LINE ON A CREDIT NOTE OF AN EU IOSS / VOEC / DDP ORDER, against a real PostgreSQL (scratch database). The posted invoice kept the card on No VAT (`gift-card-no-tax`); the credit note
 * must do the same. No Xero call is made: the queue writes a row and nothing posts.
 *
 * Refunds go through the real `createRefund` (by hand, the chargeback's whole-order reversal, rate 182) and through the shop refund import (`syncWcRefund`). Only the treatment's own refusal of an unclear match is run over rows inserted
 * directly, since the writer refuses such a line first.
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
  mock.module('../../lib/auth/server.ts', { namedExports: { ...realAuth, requireInternalUser: async () => ({ user: { id: 'gift-cn-test' } }), requireAuth: async () => ({ user: { id: 'gift-cn-test' } }), requirePermission: async () => ({ user: { id: 'gift-cn-test' } }), requireFreshPermission: async () => ({ user: { id: 'gift-cn-test' } }), freshAuthFailureResult: () => null } })
  const [{ db }, actions, bypass, { getBaseCurrencyCode }] = await Promise.all([
    import('../../lib/db/index.ts'), import('../../app/actions/sales.ts'), import('../../lib/internal-action-bypass.ts'), import('../../lib/base-currency.ts'),
  ])
  return { db, createRefund: actions.createRefund, bypass: bypass.INTERNAL_ACTION_BYPASS, baseCurrency: await getBaseCurrencyCode() }
}
type Deps = Awaited<ReturnType<typeof loadDepsOnce>>
type Db = Deps['db']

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
  await db.accountingToken.create({ data: { connector: 'xero', accessToken: 'test', expiresAt: new Date(now.getTime() + 3_600_000), tenantId: 'tenant-eu-vat-cn-test' } })
  await db.$transaction(async (tx) => {
    await replaceXeroTaxRateList(tx, {
      tenantId: 'tenant-eu-vat-cn-test',
      fetchedAt: now,
      rows: Object.entries(rates).map(([taxType, effectiveRate]) => ({ taxType, name: taxType, status: 'ACTIVE' as const, reportTaxType: null, effectiveRate, displayTaxRate: effectiveRate, components: [], canApply: { assets: false, equity: false, expenses: false, liabilities: false, revenue: true } })),
    })
    await tx.setting.upsert({ where: { key: TAX_RATE_DRIFT_LAST_CHECKED_SETTING }, create: { key: TAX_RATE_DRIFT_LAST_CHECKED_SETTING, value: now.toISOString() }, update: { value: now.toISOString() } })
  })
}

const REGIMES = { IOSS: { account: '821' }, VOEC: { account: '821' }, DDP: { account: '232' } } as const
type Regime = keyof typeof REGIMES
type Fixture = { orderId: string; rateId: string; productId: string | null; goods: string; card: string; card2: string | null; fee: string | null; externalOrderId: number; invoiceId: string }
type Line = { lineId: string | null; productId: string | null; description: string; qty: number; totalBase: number; lineKind: 'sale' | 'shipping'; chargedTaxForeign?: number }

/**
 * Goods 100.00 (VAT 19.00), a gift card 50.00 (no tax, no rate), shipping 10.00 (VAT 1.90); total 180.90. The posted invoice carries the card as `gift-card-no-tax` unless `invoice` says there is none or gives other card lines.
 */
async function seed(deps: Deps, opts: { regime?: Regime | 'none'; invoice?: 'none' | Array<Record<string, unknown>>; untaxedFee?: boolean; /** The card line matched no product (no IMS product for the item). */ unlinkedCard?: boolean; /** A discount over the whole order (10.00). */ discount?: boolean; /** A second gift card line, 25.00. */ twoCards?: boolean; /** The order is the gift card alone, 50.00. */ cardsOnly?: boolean; /** The order has no gift card line. */ noCard?: boolean; /** The packing fee's shop SKU is the card's. */ feeSharesCardSku?: boolean; /** The order's currency and its rate to the base currency. */ money?: { currency: string; fx: string } } = {}): Promise<Fixture> {
  const { db } = deps
  const { Prisma } = await import('../../app/generated/prisma/client.ts')
  const d = (value: string) => new Prisma.Decimal(value)
  const suffix = randomUUID().slice(0, 8)
  const regime = opts.regime ?? 'IOSS'
  const scheme = regime !== 'none'
  const rate = await db.taxRate.create({
    data: { name: `GC VAT ${suffix}`, rate: d('0.19'), usedFor: 'SALES', accountingTaxType: `GC_CHARGED_${suffix}`, countryCode: 'DE', taxCategory: 'STANDARD', active: true, ...(scheme ? { reportingCategory: 'IOSS', schemePostingTaxType: 'TAX131' } : {}) },
  })
  const product = opts.unlinkedCard ? null : await db.product.create({ data: { sku: `GIFT-${suffix}`, name: 'Gift card', type: 'NON_INVENTORY' }, select: { id: true } })
  const cardSku = `GIFT-${suffix}`
  const line = (description: string, sku: string | null, net: string, tax: string, taxRateId: string | null, externalLineItemId: number) => ({
    description, sku, externalLineItemId, qty: d('1'), unitPriceForeign: d(net), unitPriceBase: d(net), taxForeign: d(tax), taxBase: d(tax), totalForeign: d(net), totalBase: d(net), taxRateId,
  })
  const feeNet = opts.untaxedFee ? 5 : 0
  const second = opts.twoCards ? 25 : 0
  const off = opts.discount ? 10 : 0
  const total = String(180.9 + feeNet + second - off)
  const invoiceId = `INV-GC-${suffix}`
  const order = await db.salesOrder.create({
    data: {
      orderNumber: `GC-${suffix}`, status: 'SHIPPED', currency: deps.baseCurrency, fxRateToBase: d('1'), pricesIncludeVat: false, taxRateName: rate.name, taxRatePercent: d('0.19'), accountingInvoiceId: invoiceId,
      subtotalForeign: d(String(160 + feeNet + second)), subtotalBase: d(String(160 + feeNet + second)), ...(off ? { discountAmount: d(String(off)) } : {}), taxForeign: d('20.90'), taxBase: d('20.90'), totalForeign: d(total), totalBase: d(total), shippingForeign: d('10'), shippingBase: d('10'),
      ...(scheme
        ? { euVatRegime: regime, euVatLineAccount: REGIMES[regime].account, euVatRegimeStampedAt: new Date(), euVatRegimeBasis: { version: 1, outcome: 'SCHEME', scheme: { imsRateIds: [rate.id], schemePostingTaxType: 'TAX131' }, warnings: [] } }
        : { euVatRegimeStampedAt: new Date(), euVatRegimeBasis: { version: 1, outcome: 'SKIP', skipReason: 'no_scheme_vat', warnings: [] } }),
      lines: { create: [line('Widget', 'WIDGET', '100.00', '19.00', rate.id, 501), { ...line('Gift card', cardSku, '50.00', '0', null, 502), productId: product?.id ?? null }, ...(opts.untaxedFee ? [line('Packing fee', null, '5.00', '0', null, 503)] : []), ...(opts.twoCards ? [{ ...line('Second gift card', cardSku, '25.00', '0', null, 504), productId: product?.id ?? null }] : [])] },
    },
    select: { id: true, lines: { select: { id: true, description: true } } },
  })
  const lineId = (description: string) => order.lines.find((l) => l.description === description)?.id ?? null
  if (opts.feeSharesCardSku) await db.salesOrderLine.updateMany({ where: { orderId: order.id, description: 'Packing fee' }, data: { sku: cardSku } })
  if (opts.money) await db.salesOrder.update({ where: { id: order.id }, data: { currency: opts.money.currency, fxRateToBase: d(opts.money.fx) } })
  if (opts.cardsOnly) {
    await db.salesOrderLine.deleteMany({ where: { orderId: order.id, description: { not: 'Gift card' } } })
    await db.salesOrder.update({ where: { id: order.id }, data: { subtotalForeign: d('50'), subtotalBase: d('50'), taxForeign: d('0'), taxBase: d('0'), totalForeign: d('50'), totalBase: d('50'), shippingForeign: d('0'), shippingBase: d('0') } })
  }
  if (opts.noCard) {
    await db.salesOrderLine.deleteMany({ where: { orderId: order.id, description: 'Gift card' } })
    await db.salesOrder.update({ where: { id: order.id }, data: { subtotalForeign: d(String(110 + feeNet)), subtotalBase: d(String(110 + feeNet)), totalForeign: d(String(130.9 + feeNet)), totalBase: d(String(130.9 + feeNet)) } })
  }
  const externalOrderId = 7_000_000 + Math.floor(Math.random() * 1_000_000)
  await db.shoppingOrderLink.create({ data: { orderId: order.id, connector: 'woocommerce', externalOrderId: String(externalOrderId) } })
  // A scheme invoice keeps the goods and shipping on the zero-rated type beside a VAT line; an ordinary one posts them on their rate's own code.
  const goodsCode = scheme ? 'TAX131' : rate.accountingTaxType!
  const bound = scheme ? {} : { taxRateId: rate.id }
  const onInvoice = (l: object) => { const { description } = l as { description?: string }; return !(opts.noCard && description === 'Gift card') && !(opts.cardsOnly && description !== 'Gift card') }
  if (opts.invoice !== 'none') {
    const posted = (description: string, unitAmount: number, accountCode: string, taxType: string, noTaxKind?: string, itemCode?: string) => ({ ...(itemCode ? { itemCode } : {}), description, quantity: 1, unitAmount, accountCode, taxType, ...(noTaxKind ? { noTaxKind } : {}) })
    await db.accountingSyncLog.create({
      data: {
        connector: 'xero', type: 'SALES_INVOICE', status: 'SYNCED', externalTransactionId: invoiceId, referenceType: 'SalesOrder', referenceId: order.id,
        payload: {
          currency: opts.money?.currency ?? deps.baseCurrency, lineAmountsIncludeTax: false, _euVatTreatment: { applied: true, route: scheme ? 'scheme' : 'none', regime: scheme ? regime : null },
          lines: [
            { ...posted('Widget', 100, '200', goodsCode, undefined, 'WIDGET'), ...bound },
            ...(opts.invoice?.map((l) => ({ ...l, itemCode: cardSku })) ?? [posted('Gift card', 50, '200', 'NONE', 'gift-card-no-tax', opts.unlinkedCard ? undefined : cardSku)]),
            ...(opts.untaxedFee ? [posted('Packing fee', 5, '200', 'NONE', 'fee-no-tax')] : []),
            ...(opts.twoCards ? [posted('Second gift card', 25, '200', 'NONE', 'gift-card-no-tax', cardSku)] : []),
            posted('Shipping', 10, '260', goodsCode),
            ...(scheme ? [posted('VAT collected', 20.9, REGIMES[regime].account, 'NONE', 'eu-vat-recovery')] : []),
          ].filter(onInvoice),
        },
      },
    })
  }
  return { orderId: order.id, rateId: rate.id, productId: product?.id ?? null, goods: lineId('Widget')!, card: lineId('Gift card')!, invoiceId, card2: lineId('Second gift card'), fee: lineId('Packing fee'), externalOrderId }
}

async function cleanup(db: Db, fx: Fixture) {
  const refunds = await db.salesOrderRefund.findMany({ where: { orderId: fx.orderId }, select: { id: true } })
  const ids = refunds.map((r) => r.id)
  await db.accountingSyncLog.deleteMany({ where: { referenceId: { in: [...ids, fx.orderId] } } })
  await db.accountingEvent.deleteMany({ where: { sourceEntityId: { in: [...ids, fx.orderId] } } })
  await db.salesOrderRefundLine.deleteMany({ where: { refund: { orderId: fx.orderId } } })
  await db.salesOrderRefund.deleteMany({ where: { orderId: fx.orderId } })
  await db.activityLog.deleteMany({ where: { entityId: fx.orderId } })
  await db.shoppingSyncLog.deleteMany({ where: { entityId: fx.orderId } })
  await db.shoppingOrderLink.deleteMany({ where: { orderId: fx.orderId } })
  await db.salesOrderLine.deleteMany({ where: { orderId: fx.orderId } })
  await db.salesOrder.deleteMany({ where: { id: fx.orderId } })
  await db.taxRate.deleteMany({ where: { id: fx.rateId } })
  if (fx.productId) await db.product.deleteMany({ where: { id: fx.productId } })
}

/** The settings, the stored Xero list and the token for one test, all put back after it. */
async function arrange(t: { after: (fn: () => Promise<void>) => void }, opts: Parameters<typeof seed>[1] = {}) {
  const deps = await loadDeps()
  const restore = await configure(deps.db, true, { eu_vat_refund182_hold_threshold: '0' })
  const fx = await seed(deps, opts)
  t.after(async () => {
    await cleanup(deps.db, fx)
    await deps.db.xeroTaxRateList.deleteMany({ where: { connector: 'xero', tenantId: 'tenant-eu-vat-cn-test' } })
    await deps.db.xeroTaxRate.deleteMany({ where: { connector: 'xero' } })
    await deps.db.setting.deleteMany({ where: { key: 'xero_tax_rate_drift_last_checked_at' } })
    await deps.db.accountingToken.deleteMany({ where: { connector: 'xero', tenantId: 'tenant-eu-vat-cn-test' } })
    await restore()
  })
  await seedXeroList(deps.db, { TAX131: '0.000000' })
  return { deps, fx }
}

const item = (lineId: string | null, description: string, net: number, tax: number, lineKind: 'sale' | 'shipping' = 'sale'): Line => ({ lineId, productId: null, description, qty: 0, totalBase: net, lineKind, chargedTaxForeign: tax })
const card = (fx: Fixture, net = 50) => item(fx.card, 'Gift card', net, 0)
const goods = (fx: Fixture) => item(fx.goods, 'Widget', 100, 19)
const shipping = () => item(null, 'Shipping', 10, 1.9, 'shipping')
const wooRefundId = () => 3_000_000 + Math.floor(Math.random() * 6_000_000)

/** A storefront refund the EAS plugin priced on rate 182 (`tax` is the VAT it states), through the real `createRefund`. Returns the queued credit note. */
async function refundAndRead(deps: Deps, fx: Fixture, lines: Line[], stated: number, tax: number) {
  const result = await deps.createRefund(fx.orderId, lines, 'gift card test', undefined, { internalBypassToken: deps.bypass, externalRefundId: wooRefundId(), statedGrossForeign: stated, eas182StatedTaxForeign: tax })
  assert.equal(result.success, true, result.error)
  const refund = await deps.db.salesOrderRefund.findFirstOrThrow({ where: { orderId: fx.orderId }, select: { id: true } })
  const row = await deps.db.accountingSyncLog.findFirst({ where: { type: 'CREDIT_NOTE', referenceId: refund.id }, select: { payload: true } })
  assert.ok(row?.payload, 'a credit note row was queued')
  return row.payload as Record<string, unknown>
}

/** The queued credit note of the order's one refund. */
async function queuedCreditNote(deps: Deps, fx: Fixture) {
  const refund = await deps.db.salesOrderRefund.findFirstOrThrow({ where: { orderId: fx.orderId }, select: { id: true } })
  const row = await deps.db.accountingSyncLog.findFirst({ where: { type: 'CREDIT_NOTE', referenceId: refund.id }, select: { status: true, payload: true } })
  assert.ok(row?.payload, 'a credit note row was queued')
  assert.equal(row.status, 'PENDING', JSON.stringify(row.payload))
  return row.payload as Record<string, unknown>
}
/** An operator states a quantity on every line that names an order line. */
const typed = (fx: Fixture, lines: Line[]): Line[] => lines.map((l) => ({ ...l, qty: l.lineId ? (l.lineId === fx.card ? l.totalBase / 50 : 1) : l.lineKind === 'sale' ? 1 : 0, productId: l.lineId === fx.card || (l.lineId !== null && l.lineId === fx.card2) ? fx.productId : null }))
/** A refund recorded by hand (no options), or the payment poller's whole-order reversal. */
async function byHand(deps: Deps, fx: Fixture, lines: Line[], chargeback = false) {
  const result = await deps.createRefund(fx.orderId, typed(fx, lines), 'gift card test', undefined, chargeback ? { internalBypassToken: deps.bypass, chargeback: true } : undefined)
  assert.equal(result.success, true, result.error)
  return queuedCreditNote(deps, fx)
}
async function refused(deps: Deps, fx: Fixture, lines: Line[]) {
  const result = await deps.createRefund(fx.orderId, typed(fx, lines), 'gift card test')
  assert.equal(result.success, false, 'the refund was recorded')
  assert.equal(await deps.db.salesOrderRefund.count({ where: { orderId: fx.orderId } }), 0)
  return result.error ?? ''
}
/** The same refund as the shop tells it: the refunded order line items by their WooCommerce ids. */
async function fromShop(deps: Deps, fx: Fixture, items: Array<{ itemId: number; name: string; net: number; tax?: number }>) {
  const { syncWcRefund } = await import('../../lib/connectors/woocommerce/sync/refund-sync.ts')
  const id = wooRefundId()
  const outcome = await syncWcRefund(fx.externalOrderId, {
    id, parent_id: fx.externalOrderId, date_created: '2026-11-02T10:00:00', date_created_gmt: '2026-11-02T10:00:00', amount: items.reduce((sum, i) => sum + i.net + (i.tax ?? 0), 0).toFixed(2), reason: 'r', refunded_by: 1, refunded_payment: false, meta_data: [], shipping_lines: [],
    line_items: items.map((i, n) => ({ id: 90 + n, name: i.name, product_id: 1, variation_id: 0, quantity: -1, tax_class: '', subtotal: `-${i.net}`, subtotal_tax: `-${i.tax ?? 0}`, total: `-${i.net}`, total_tax: `-${i.tax ?? 0}`, sku: 's', meta_data: [{ id: 1, key: '_refunded_item_id', value: String(i.itemId) }], refund_total: -i.net })),
  } as never)
  assert.equal(await deps.db.salesOrderRefund.count({ where: { orderId: fx.orderId } }), 1, JSON.stringify(outcome))
  return queuedCreditNote(deps, fx)
}

type DirectLine = { orderLineId: string | null; description: string; net: number; rate: string | null; lineKind?: 'sale' | 'shipping' }

/** Refund rows as the writer records them on a scheme order (every line snapshots the posting type; a gift card line has no rate to freeze), and the treatment run on the payload built for them. */
async function treatDirectly(deps: Deps, fx: Fixture, lines: DirectLine[], opts: { stated: string }) {
  const refund = await deps.db.salesOrderRefund.create({
    data: {
      orderId: fx.orderId, creditNoteNumber: `CN-GC-${randomUUID().slice(0, 8)}`, totalForeign: '1', totalBase: '1', totalsBasis: 'NET', source: 'WOOCOMMERCE_SYNC', statedGrossForeign: opts.stated,
      lines: { create: lines.map((l) => ({ salesOrderLineId: l.orderLineId, description: l.description, qty: 1, unitPriceForeign: String(l.net), unitPriceBase: String(l.net), totalForeign: String(l.net), totalBase: String(l.net), lineKind: l.lineKind ?? 'sale', postingTaxType: 'TAX131', schemeTaxRateValue: l.rate })) },
    },
    select: { id: true, lines: { select: { id: true, description: true } } },
  })
  const { treatCreditNotePayload } = await import('../../lib/domain/sales/eu-vat-credit-note-treatment.ts')
  const payload = {
    creditNoteNumber: 'CN-GC', currency: deps.baseCurrency, lineAmountsIncludeTax: false,
    lines: lines.map((l) => ({ description: l.description, quantity: 1, unitAmount: l.net, accountCode: l.lineKind === 'shipping' ? '260' : '200', taxType: 'PLAIN' })),
  }
  const ids = lines.map((l) => refund.lines.find((row) => row.description === l.description)!.id)
  return treatCreditNotePayload({ refundId: refund.id, orderId: fx.orderId, payload, refundLineIds: ids, connector: 'xero', accounts: { ioss: '821', ddp: '232', fee: '232', rounding: '860' }, now: new Date(), enqueueHeldRow: async () => { throw new Error('nothing here is held') } })
}
type Posted = { description: string; accountCode: string; taxType: string; noTaxKind?: string; unitAmount: number; taxRatePosted?: number }
const shape = (payload: Record<string, unknown>) => (payload.lines as Posted[]).map((l) => [l.description, l.accountCode, l.taxType, l.noTaxKind ?? null, l.unitAmount])
const CARD = (amount = 50) => ['Gift card', '200', 'NONE', 'gift-card-no-tax', amount]
const WIDGET = ['Widget', '200', 'TAX131', null, 100]
const SHIPPING = ['Shipping', '260', 'TAX131', null, 10]
const VAT = (regime: Regime, amount: number) => [`${regime === 'DDP' ? 'DDP import' : regime} VAT refunded`, REGIMES[regime].account, 'NONE', 'eu-vat-recovery', amount]

async function postable(payload: Record<string, unknown>, type: string | null) {
  assert.equal((payload._euVatTreatment as { schemePostingTaxType?: unknown } | undefined)?.schemePostingTaxType, type, JSON.stringify(payload))
  const { euCreditNoteSchemePostingRefusal, composeFinalBeforePost } = await import('../../lib/connectors/xero/scheme-posting-check.ts')
  assert.equal(await euCreditNoteSchemePostingRefusal(payload), null)
  assert.deepEqual(await composeFinalBeforePost(null, payload, 'create')({} as never), { ok: true })
}

test('[gift card credit note] IOSS, the card alone: No VAT, no VAT line, no scheme type named, and it may post', { skip }, async (t) => {
  const { deps, fx } = await arrange(t)
  const payload = await refundAndRead(deps, fx, [card(fx)], 50, 0)
  assert.deepEqual(shape(payload), [CARD()])
  await postable(payload, null)
})

test('[gift card credit note] a marker naming NO scheme type posts only a document of gift cards: any other line is refused by the queue check and by the final check', { skip }, async (t) => {
  const { deps, fx } = await arrange(t)
  const good = await refundAndRead(deps, fx, [card(fx)], 50, 0)
  await postable(good, null)
  const lines = good.lines as Array<Record<string, unknown>>
  const other = (patch: Record<string, unknown>) => ({ ...good, lines: [...lines, { description: 'x', quantity: 1, unitAmount: 1, accountCode: '200', ...patch }] })
  const bad: Record<string, Record<string, unknown>> = {
    goods: other({ taxType: 'TAX131' }),
    markedFeeOnly: { ...good, lines: [{ description: 'x', quantity: 1, unitAmount: 1, accountCode: '200', taxType: 'NONE', noTaxKind: 'fee-no-tax' }] },
    vat: other({ taxType: 'NONE', noTaxKind: 'eu-vat-recovery' }),
    rounding: other({ taxType: 'NONE', noTaxKind: 'rounding-difference' }),
    typedCard: other({ taxType: 'TAX131', noTaxKind: 'gift-card-no-tax' }),
    empty: { ...good, lines: [] },
    shipping: { ...good, shippingAmount: 10, shippingAccountCode: '260', shippingTaxType: 'TAX131' },
    discount: { ...good, discountAmount: 1, discountAccountCode: '270' },
    blankType: { ...good, _euVatTreatment: { ...(good._euVatTreatment as object), schemePostingTaxType: '' } },
    noType: { ...good, _euVatTreatment: { ...(good._euVatTreatment as object), schemePostingTaxType: undefined } },
  }
  const { euCreditNoteSchemePostingRefusal, composeFinalBeforePost } = await import('../../lib/connectors/xero/scheme-posting-check.ts')
  for (const [name, payload] of Object.entries(bad)) {
    assert.match((await euCreditNoteSchemePostingRefusal(payload)) ?? '', /names no scheme posting type/, `queue check: ${name}`)
    const final = await composeFinalBeforePost(null, payload, 'create')({} as never)
    assert.match(final.ok ? '' : final.error, /names no scheme posting type/, `final check: ${name}`)
  }
})

test('[gift card credit note] IOSS, part of the card amount', { skip }, async (t) => {
  const { deps, fx } = await arrange(t)
  const payload = await refundAndRead(deps, fx, [card(fx, 20)], 20, 0)
  assert.deepEqual(shape(payload), [CARD(20)])
  await postable(payload, null)
})

for (const regime of ['IOSS', 'VOEC', 'DDP'] as const) {
  test(`[gift card credit note] ${regime}, card and goods: only the goods go on the scheme type, the VAT is the goods' alone`, { skip }, async (t) => {
    const { deps, fx } = await arrange(t, { regime })
    const payload = await refundAndRead(deps, fx, [goods(fx), card(fx)], 169, 19)
    assert.deepEqual(shape(payload), [WIDGET, CARD(), VAT(regime, 19)])
    await postable(payload, 'TAX131')
  })

  test(`[gift card credit note] ${regime}, the chargeback's whole-order reversal matches the invoice`, { skip }, async (t) => {
    const { deps, fx } = await arrange(t, { regime })
    const payload = await byHand(deps, fx, [goods(fx), card(fx), shipping()], true)
    assert.deepEqual(shape(payload), [WIDGET, CARD(), SHIPPING, VAT(regime, 20.9)])
    await postable(payload, 'TAX131')
  })
}

test('[gift card credit note] IOSS, card and shipping', { skip }, async (t) => {
  const { deps, fx } = await arrange(t)
  const payload = await refundAndRead(deps, fx, [card(fx), shipping()], 61.9, 1.9)
  assert.deepEqual(shape(payload), [CARD(), SHIPPING, VAT('IOSS', 1.9)])
  await postable(payload, 'TAX131')
})

test('[gift card credit note] IOSS, a card beside an untaxed fee: both on No VAT, each naming why, no scheme type named, and it may post', { skip }, async (t) => {
  const { deps, fx } = await arrange(t, { untaxedFee: true })
  const payload = await refundAndRead(deps, fx, [card(fx), item(fx.fee, 'Packing fee', 5, 0)], 55, 0)
  assert.deepEqual(shape(payload), [CARD(), ['Packing fee', '200', 'NONE', 'fee-no-tax', 5]])
  await postable(payload, null)
})

test('[gift card credit note] IOSS, the invoice has the item both as a card and not and nothing tells them apart: refused for a person, never guessed', { skip }, async (t) => {
  const line = (noTaxKind?: string) => ({ itemCode: 'GIFT-50', description: 'Gift card', quantity: 1, unitAmount: 50, accountCode: '200', taxType: noTaxKind ? 'NONE' : 'TAX131', ...(noTaxKind ? { noTaxKind } : {}) })
  const { deps, fx } = await arrange(t, { invoice: [line('gift-card-no-tax'), line()] })
  const outcome = await treatDirectly(deps, fx, [{ orderLineId: fx.card, description: 'Gift card', net: 50, rate: null }], { stated: '50' })
  assert.equal(outcome.kind, 'refused', JSON.stringify(outcome))
  if (outcome.kind !== 'refused') return
  assert.equal(outcome.code, 'hand_post')
  assert.match(outcome.reason, /cannot tell for certain whether a refunded line is one of them/)
})

test('[gift card credit note] IOSS, a card that matched no product is a gift card, not an untaxed fee', { skip }, async (t) => {
  const { deps, fx } = await arrange(t, { unlinkedCard: true })
  const payload = await refundAndRead(deps, fx, [card(fx)], 50, 0)
  assert.deepEqual(shape(payload), [CARD()])
  await postable(payload, null)
})

const PLAIN_WIDGET = (payload: Record<string, unknown>) => ['Widget', '200', (payload.lines as Posted[])[0]!.taxType, null, 100]
const noLeak = (payload: Record<string, unknown>) => assert.equal(payload._euVatTreatment, undefined)

test('[gift card refund] by hand on an EU order: the card alone, part of it, beside goods, beside shipping, and two cards', { skip }, async (t) => {
  for (const [name, opts, lines, expected, type] of [
    ['alone', {}, (fx: Fixture) => [card(fx)], [CARD()], null],
    ['part', {}, (fx: Fixture) => [card(fx, 20)], [CARD()], null],
    ['goods', {}, (fx: Fixture) => [goods(fx), card(fx)], [WIDGET, CARD(), VAT('IOSS', 19)], 'TAX131'],
    ['shipping', {}, (fx: Fixture) => [card(fx), shipping()], [CARD(), SHIPPING, VAT('IOSS', 1.9)], 'TAX131'],
    ['two', { twoCards: true }, (fx: Fixture) => [card(fx), item(fx.card2, 'Second gift card', 25, 0)], [CARD(), ['Second gift card', '200', 'NONE', 'gift-card-no-tax', 25]], null],
  ] as const) {
    await t.test(name, async (t) => {
      const { deps, fx } = await arrange(t, opts)
      const payload = await byHand(deps, fx, lines(fx))
      assert.deepEqual(shape(payload), expected)
      // An operator's part refund is a part of the quantity: 0.4 of the 50.00 card.
      assert.equal((payload.lines as Array<{ quantity: number }>)[0]!.quantity, name === 'part' ? 0.4 : 1)
      await postable(payload, type)
    })
  }
})

test('[gift card refund] an ordinary order: the card is credited on No VAT, goods and shipping keep the codes they were posted on', { skip }, async (t) => {
  await t.test('card alone', async (t) => {
    const { deps, fx } = await arrange(t, { regime: 'none' })
    const payload = await byHand(deps, fx, [card(fx)])
    assert.deepEqual(shape(payload), [CARD()])
    noLeak(payload)
  })
  await t.test('goods only: the payload carries no gift card marker', async (t) => {
    const { deps, fx } = await arrange(t, { regime: 'none' })
    const payload = await byHand(deps, fx, [goods(fx)])
    assert.match((payload.lines as Posted[])[0]!.taxType, /^GC_CHARGED_/)
    assert.deepEqual(shape(payload), [PLAIN_WIDGET(payload)])
  })
  for (const chargeback of [false, true]) {
    await t.test(chargeback ? 'the chargeback\'s whole-order reversal' : 'goods, card and shipping by hand', async (t) => {
      const { deps, fx } = await arrange(t, { regime: 'none' })
      const payload = await byHand(deps, fx, [goods(fx), card(fx), shipping()], chargeback)
      const code = (payload.lines as Posted[])[0]!.taxType
      assert.match(code, /^GC_CHARGED_/)
      assert.deepEqual(shape(payload), [PLAIN_WIDGET(payload), CARD(), ['Shipping', '260', code, null, 10]])
    })
  }
})

test('[gift card refund] from the shop, on an ordinary order and on an EU order', { skip }, async (t) => {
  for (const regime of ['none', 'IOSS'] as const) {
    await t.test(`${regime}: the card`, async (t) => {
      const { deps, fx } = await arrange(t, { regime })
      assert.deepEqual(shape(await fromShop(deps, fx, [{ itemId: 502, name: 'Gift card', net: 50 }])), [CARD()])
    })
    await t.test(`${regime}: goods and card`, async (t) => {
      const { deps, fx } = await arrange(t, { regime })
      const payload = await fromShop(deps, fx, [{ itemId: 501, name: 'Widget', net: 100, tax: 19 }, { itemId: 502, name: 'Gift card', net: 50 }])
      assert.deepEqual(shape(payload), regime === 'IOSS' ? [WIDGET, CARD(), VAT('IOSS', 19)] : [PLAIN_WIDGET(payload), CARD()])
    })
  }
})

test('[gift card refund] nothing to prove it a gift card (no invoice of IMS\'s, or the invoice has the item both ways): refused as before, without telling anyone to give the card a VAT rate', { skip }, async (t) => {
  const line = (noTaxKind?: string) => ({ itemCode: 'GIFT-50', description: 'Gift card', quantity: 1, unitAmount: 50, accountCode: '200', taxType: noTaxKind ? 'NONE' : 'TAX131', ...(noTaxKind ? { noTaxKind } : {}) })
  for (const [name, invoice] of [['no invoice', 'none'], ['both ways', [line('gift-card-no-tax'), line()]]] as const) {
    await t.test(name, async (t) => {
      const { deps, fx } = await arrange(t, { invoice: invoice as 'none' })
      if (name === 'no invoice') await deps.db.salesOrder.update({ where: { id: fx.orderId }, data: { accountingInvoiceId: null } })
      const error = await refused(deps, fx, [card(fx)])
      assert.match(error, /Do not set a VAT rate on a gift card/)
      // An invoice has posted in one case and not in the other: waiting for it is advised only where it has not.
      if (name === 'no invoice') assert.match(error, /after the invoice has posted/)
      else assert.doesNotMatch(error, /after the invoice has posted/)
      assert.doesNotMatch(error, /Set this line's tax rate/)
    })
  }
})

test('[gift card refund] from the shop with no invoice to prove the card: parked as before, with advice that does not put a VAT rate on the card', { skip }, async (t) => {
  const { deps, fx } = await arrange(t, { regime: 'none', invoice: 'none' })
  const { syncWcRefund } = await import('../../lib/connectors/woocommerce/sync/refund-sync.ts')
  const id = wooRefundId()
  const outcome = await syncWcRefund(fx.externalOrderId, {
    id, parent_id: fx.externalOrderId, date_created: '2026-11-02T10:00:00', date_created_gmt: '2026-11-02T10:00:00', amount: '50.00', reason: 'r', refunded_by: 1, refunded_payment: false, meta_data: [], shipping_lines: [],
    line_items: [{ id: 90, name: 'Gift card', product_id: 1, variation_id: 0, quantity: -1, tax_class: '', subtotal: '-50', subtotal_tax: '0', total: '-50', total_tax: '0', sku: 's', meta_data: [{ id: 1, key: '_refunded_item_id', value: '502' }], refund_total: -50 }],
  } as never)
  assert.equal(await deps.db.salesOrderRefund.count({ where: { orderId: fx.orderId } }), 0)
  assert.match(outcome.error ?? '', /Do not set a VAT rate on/, JSON.stringify(outcome))
})

test('[gift card refund] a discount over the whole order: a part refund that includes the card is refused (its share is unknown), a refund of every line is recorded', { skip }, async (t) => {
  await t.test('part', async (t) => {
    const { deps, fx } = await arrange(t, { regime: 'none', discount: true })
    assert.match(await refused(deps, fx, [card(fx)]), /cannot tell how much of it belongs to the gift card/)
  })
  await t.test('every line', async (t) => {
    const { deps, fx } = await arrange(t, { regime: 'none', discount: true })
    const payload = await byHand(deps, fx, [goods(fx), card(fx)])
    assert.deepEqual(shape(payload).slice(0, 2), [PLAIN_WIDGET(payload), CARD()])
    // The whole 10.00 discount comes back, on the discount account at the code the goods were posted on.
    const code = (payload.lines as Posted[])[0]!.taxType
    assert.deepEqual(shape(payload).slice(2), [['Order discount', '270', code, null, -10]])
  })
})

test('[gift card refund] a cards-only EU order, a refund of an amount that names no line: No VAT, never the scheme type', { skip }, async (t) => {
  const { deps, fx } = await arrange(t, { cardsOnly: true })
  // An amount with no line is the shop's (or an internal caller's): an operator cannot record one.
  const made = await deps.createRefund(fx.orderId, [{ ...item(null, 'Refund', 20, 0), qty: 0 }], 'gift card test', undefined, { internalBypassToken: deps.bypass, externalRefundId: wooRefundId() })
  assert.equal(made.success, true, made.error)
  const payload = await queuedCreditNote(deps, fx)
  assert.deepEqual(shape(payload), [['Refund', '200', 'NONE', 'gift-card-no-tax', 20]])
  await postable(payload, null)
})

test('[gift card refund] an EU order\'s untaxed fee is still credited automatically once retention has compacted the invoice record', { skip }, async (t) => {
  for (const [name, unlinkedCard] of [['card with an item code', false], ['card without one', true]] as const) {
    await t.test(name, async (t) => {
      const { deps, fx } = await arrange(t, { untaxedFee: true, unlinkedCard })
      const row = await deps.db.accountingSyncLog.findFirstOrThrow({ where: { referenceId: fx.orderId, type: 'SALES_INVOICE' }, select: { id: true, payload: true } })
      const { postedInvoicePayloadProjection } = await import('../../lib/domain/sales/posted-invoice-tax-codes.ts')
      await deps.db.accountingSyncLog.update({ where: { id: row.id }, data: { payload: postedInvoicePayloadProjection(row.payload) as never } })
      const payload = await byHand(deps, fx, [item(fx.fee, 'Packing fee', 5, 0)])
      assert.deepEqual(shape(payload), [['Packing fee', '200', 'NONE', 'fee-no-tax', 5]])
    })
  }
})

test('[gift card refund] an untaxed fee whose shop SKU is the card\'s stays a fee', { skip }, async (t) => {
  const { deps, fx } = await arrange(t, { untaxedFee: true, feeSharesCardSku: true })
  assert.deepEqual(shape(await byHand(deps, fx, [item(fx.fee, 'Packing fee', 5, 0)])), [['Packing fee', '200', 'NONE', 'fee-no-tax', 5]])
})

test('[gift card refund] a discount over the whole order after a goods refund: refused without advising a refund of every line, which is no longer possible', { skip }, async (t) => {
  const { deps, fx } = await arrange(t, { regime: 'none', discount: true })
  await byHand(deps, fx, [goods(fx)])
  const result = await deps.createRefund(fx.orderId, typed(fx, [card(fx)]), 'gift card test')
  assert.equal(result.success, false)
  assert.match(result.error ?? '', /cannot tell how much of it belongs to the gift card/)
  assert.match(result.error ?? '', /by hand in the accounting system \(the gift card on No VAT\)\./)
  assert.doesNotMatch(result.error ?? '', /refund every line/)
})

test('[gift card refund] an order without a gift card, by its posted invoice: refusals read exactly as they did before gift cards', { skip }, async (t) => {
  const { deps, fx } = await arrange(t, { regime: 'none', noCard: true })
  // A line with no rate that the posted invoice says nothing about: the one kind a card could be, on an order whose invoice has none.
  const handling = await deps.db.salesOrderLine.create({ data: { orderId: fx.orderId, description: 'Handling', qty: '1', unitPriceForeign: '5', unitPriceBase: '5', totalForeign: '5', totalBase: '5', taxForeign: '0', taxBase: '0' }, select: { id: true } })
  assert.equal(await refused(deps, fx, [item(handling.id, 'Handling', 5, 0)]), 'The credit note for Handling would be 5.95 including VAT, more than the 5.00 it was paid.')
  const made = await deps.createRefund(fx.orderId, [{ ...item(handling.id, 'Handling', 5, 0), qty: 1 }], 'gift card test', undefined, { internalBypassToken: deps.bypass, externalRefundId: wooRefundId() })
  assert.equal(made.success, false, 'the refund was recorded')
  // The shop path wraps the refusal in its own sentences; the refusal itself is word for word the old one, and nothing speaks of gift cards.
  const refusal = 'Handling carries no VAT rate of its own, so its credit note posts under the order\'s single VAT identity — and this order is not taxed uniformly, so there is no single identity to post it under. Set this line\'s tax rate on the order (or allocate the refund to the lines that do carry one), then record this refund.'
  assert.ok((made.error ?? '').startsWith(`No credit note has been raised: ${refusal} The money has ALREADY been returned`), made.error)
  assert.doesNotMatch(made.error ?? '', /gift card/i)
})

for (const [name, opts] of [['ordinary', { regime: 'none' as const }], ['IOSS', {}], ['IOSS in a foreign currency', { money: { currency: 'USD', fx: '1.25' } }]] as const) {
  test(`[gift card refund] ${name}: goods, then the card, then shipping add up to the invoice on every account and code`, { skip }, async (t) => {
    const { deps, fx } = await arrange(t, opts)
    const usd = 'money' in opts
    const base = (amount: number) => (usd ? amount / 1.25 : amount)
    for (const line of [item(fx.goods, 'Widget', base(100), base(19)), card(fx, 50), item(null, 'Shipping', base(10), base(1.9), 'shipping')]) {
      await byHand(deps, fx, [line])
    }
    const refunds = await deps.db.salesOrderRefund.findMany({ where: { orderId: fx.orderId }, select: { id: true } })
    const notes = await deps.db.accountingSyncLog.findMany({ where: { type: 'CREDIT_NOTE', referenceId: { in: refunds.map((r) => r.id) } }, select: { status: true, payload: true } })
    const invoice = await deps.db.accountingSyncLog.findFirstOrThrow({ where: { type: 'SALES_INVOICE', referenceId: fx.orderId }, select: { payload: true } })
    assert.deepEqual(notes.map((n) => n.status), ['PENDING', 'PENDING', 'PENDING'])
    const sums = (payloads: unknown[]) => {
      const out: Record<string, number> = {}
      for (const payload of payloads) for (const l of (payload as { lines: Array<Posted & { quantity: number }> }).lines) {
        const key = `${l.accountCode}/${l.taxType}`
        out[key] = Math.round(((out[key] ?? 0) + l.quantity * l.unitAmount) * 100) / 100
      }
      return Object.fromEntries(Object.entries(out).sort())
    }
    assert.deepEqual(sums(notes.map((n) => n.payload)), sums([invoice.payload]))
  })
}
