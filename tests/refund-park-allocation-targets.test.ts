import assert from 'node:assert/strict'
import test, { mock } from 'node:test'

import * as identityRule from '@/lib/domain/sales/refund-posted-tax-identity'

/**
 * o3d-w00 (Codex r2 #3): what the exception inbox OFFERS as places the refunded money can have come
 * from. The loader used to expose `SalesOrder.lines` and nothing else, so a refund that included postage
 * could not be described in the Record-manually dialog at all — the operator could only leave the park
 * open forever or push shipping money onto a goods line, which posts to the wrong account at the wrong
 * VAT. The server action accepting a shipping allocation is only half the remedy; if the row never
 * appears on screen the remedy still cannot be performed.
 *
 * Also pins what each target has LEFT to refund (Codex r2 #2), because offering the original amount
 * after part of it has already been credited invites an allocation the action will refuse.
 */

/**
 * A COHERENT order: £10 @ 20% + £20 @ 0% goods + £5 shipping at the 20% order default = £38.00 gross.
 *
 * Codex r4 #1: every line carries its OWN money — the net it was sold at and the VAT taken on it — so
 * the rate it was CHARGED at is a fact the order records, not something read back out of a mutable tax
 * table. `rate` stays on the taxRate object because the real row has one; the test below moves it away
 * from the money to prove the loader does not read it.
 */
const ORDER = {
  id: 'so-1',
  orderNumber: 'SO-1001',
  currency: 'GBP',
  taxRateName: 'UK Standard Rate',
  shippingForeign: 5,
  shippingService: 'Royal Mail',
  // Codex r5 #1: IMS stores no shipping-VAT column, so what SHIPPING was charged is the VAT the order
  // records over and above its lines — 3.00 total less the 2.00 on the widget = 1.00 on 5.00 of
  // postage, i.e. 20%. `discountAmount` is part of it: an order-level discount's VAT comes off the same
  // total. The order's header rate is deliberately NOT in this fixture — production must not read it.
  taxForeign: 3,
  discountAmount: 0,
  // Codex r6 #3: this park is a WooCommerce refund, so the order it belongs to was written by the
  // WooCommerce importer — which sums the component VAT figures and nets nothing off them for an
  // order-level discount. The link is how production knows that, and it is created in the same write
  // as the order, so a fixture without it is not an imported order at all.
  shoppingLinks: [{ connector: 'woocommerce' }],
  lines: [
    { id: 'line-1', description: 'Widget', sku: 'WIDGET', totalForeign: 10, taxForeign: 2, taxRate: { name: 'UK Standard Rate', rate: 0.2, reverseCharge: false, accountingTaxType: 'OUTPUT2' as string | null } },
    { id: 'line-2', description: 'Book', sku: 'BOOK', totalForeign: 20, taxForeign: 0, taxRate: { name: 'UK Zero Rate', rate: 0, reverseCharge: false, accountingTaxType: 'ZERORATEDOUTPUT' as string | null } },
  ],
}

/**
 * Codex r3 #1: the rate a target is OFFERED at is the rate its credit note will post at, which comes
 * from the accounting tax code the refund line will carry — so the tax rates IMS knows are part of the
 * fixture. Without them every target would be unpriceable and the dialog would offer nothing.
 */
type TaxRateRow = { name: string; rate: number; accountingTaxType: string | null; active: boolean; usedFor: string }
let TAX_RATES: TaxRateRow[] = []
const DEFAULT_TAX_RATES: TaxRateRow[] = [
  { name: 'UK Standard Rate', rate: 0.2, accountingTaxType: 'OUTPUT2', active: true, usedFor: 'SALES' },
  { name: 'UK Zero Rate', rate: 0, accountingTaxType: 'ZERORATEDOUTPUT', active: true, usedFor: 'SALES' },
]

const PARK = {
  id: 'park-1',
  status: 'QUARANTINED',
  entityId: 'so-1',
  externalId: '7101',
  errorMessage: 'not uniformly taxed — record it manually',
  createdAt: new Date('2026-06-05T10:00:00Z'),
  payload: { id: 7101, amount: '18.00' },
}

/** £2.00 net already credited against line-1, and £1.00 of the postage. */
const PRIOR_REFUND_LINES = [
  { salesOrderLineId: 'line-1', lineKind: 'sale', totalForeign: 2, refund: { orderId: 'so-1' } },
  { salesOrderLineId: null, lineKind: 'shipping', totalForeign: 1, refund: { orderId: 'so-1' } },
]

/** The webshop stamp of the order, where a test gives it one. */
let STAMP: { giftCardProductIds: string[] } | null = null

const emptyModel = {
  async findMany() { return [] },
  async findFirst() { return null },
  async findUnique() { return null },
  async count() { return 0 },
  async updateMany() { return { count: 0 } },
  async deleteMany() { return { count: 0 } },
}

mock.module('@/lib/db', {
  namedExports: {
    db: new Proxy({} as Record<string, unknown>, {
      get(_target, property: string) {
        if (property === 'shoppingSyncLog') {
          return { ...emptyModel, async findMany() { return [PARK] }, async count() { return 1 } }
        }
        if (property === 'salesOrder') {
          return { ...emptyModel, async findMany() { return [ORDER] }, async findUnique() { return STAMP ? { euVatRegimeBasis: STAMP, lines: ORDER.lines.map((line) => ({ id: line.id, productId: line.id, taxForeign: line.taxForeign, giftCard: (line as { giftCard?: boolean }).giftCard ?? null })) } : null } }
        }
        if (property === 'salesOrderRefundLine') {
          return {
            ...emptyModel,
            async findMany(args: { where?: { refund?: { orderId?: { in?: string[] } } } }) {
              // Scoped the way production scopes it, so an unscoped query would show up here.
              return (args?.where?.refund?.orderId?.in ?? []).includes('so-1') ? PRIOR_REFUND_LINES : []
            },
          }
        }
        if (property === 'taxRate') {
          return { ...emptyModel, async findMany() { return TAX_RATES } }
        }
        return emptyModel
      },
    }),
  },
})
/** Every question the loader asks of the posted-identity rule. */
const IDENTITY_QUESTIONS: Array<{ label: string; giftCard?: boolean }> = []
mock.module('@/lib/domain/sales/refund-posted-tax-identity', {
  namedExports: {
    ...identityRule,
    resolvePostedRefundTaxIdentity: (input: Parameters<typeof identityRule.resolvePostedRefundTaxIdentity>[0]) => {
      IDENTITY_QUESTIONS.push(input)
      return identityRule.resolvePostedRefundTaxIdentity(input)
    },
  },
})
mock.module('@/lib/accounting', {
  namedExports: { getAccountingSettings: async () => ({ reverseChargeSalesTaxType: '' }) },
})
mock.module('@/lib/auth/server', {
  namedExports: {
    requirePermission: async () => ({ user: { id: 'user-1' } }),
    requireFreshPermission: async () => ({ user: { id: 'user-1' } }),
    freshAuthFailureResult: () => null,
  },
})
mock.module('@/lib/domain/integrations/outbox-admin', {
  namedExports: {
    IntegrationOutboxAdminError: class extends Error {},
    listIntegrationOutboxAdminRows: async () => ({ rows: [], total: 0 }),
    toAdminIntegrationOutboxRow: (row: unknown) => row,
    replayIntegrationOutboxAdminRow: async () => ({ success: true }),
  },
})
mock.module('@/lib/activity-log', { namedExports: { logActivity: async () => {} } })
mock.module('next/cache', { namedExports: { revalidatePath: () => {} } })

test.beforeEach(() => {
  STAMP = null
  IDENTITY_QUESTIONS.length = 0
  TAX_RATES = DEFAULT_TAX_RATES.map((taxRate) => ({ ...taxRate }))
  ORDER.taxForeign = 3
  ORDER.lines[0].taxRate.accountingTaxType = 'OUTPUT2'
  ORDER.lines[0].taxRate.rate = 0.2
  ORDER.lines[1].taxRate.accountingTaxType = 'ZERORATEDOUTPUT'
})

test('the order fixture is a coherent order (o3d-w00)', () => {
  // Its lines carry money, that money adds up to the order it claims to be, and the tax table prices
  // each line's accounting code at the rate the line's OWN money says it was sold at. A fixture where
  // charged and posted can never differ would say nothing about the check that separates them.
  const linesNet = ORDER.lines.reduce((sum, line) => sum + line.totalForeign, 0)
  const linesVat = ORDER.lines.reduce((sum, line) => sum + line.taxForeign, 0)
  assert.equal(linesNet + ORDER.shippingForeign + ORDER.taxForeign, 38, 'net 35.00 + VAT 3.00 = 38.00 gross')
  // And the shipping leg's own rate is a figure the ORDER carries, not one read off the header.
  assert.equal((ORDER.taxForeign - linesVat) / ORDER.shippingForeign, 0.2, '1.00 of VAT on 5.00 of postage')
  for (const line of ORDER.lines) {
    const chargedRate = line.taxForeign / line.totalForeign
    const priced = DEFAULT_TAX_RATES.filter((taxRate) => taxRate.accountingTaxType === line.taxRate.accountingTaxType)
    assert.deepEqual(priced.map((taxRate) => taxRate.rate), [chargedRate], line.description)
    assert.equal(line.taxRate.rate, chargedRate, `${line.description}: the live row agrees with the sale, today`)
  }
})

test('the Record-manually dialog is offered SHIPPING as well as the order lines (o3d-w00 Codex r2 #3)', async () => {
  const { getExceptionInboxData } = await import('@/app/actions/sync-exceptions')
  const data = await getExceptionInboxData()

  assert.equal(data.refundSyncParks.length, 1)
  const park = data.refundSyncParks[0]
  assert.equal(park.manuallyRecordable, true)
  assert.equal(park.refundGrossForeign, '18.00', 'the figure the allocation is reconciled to')

  const shipping = park.allocationTargets.find((target) => target.kind === 'shipping')
  assert.ok(shipping, 'shipping is an allocation target — without it a postage refund cannot be described')
  assert.equal(shipping?.lineId, null)
  assert.match(shipping?.description ?? '', /Royal Mail/)
  // Posted under the ORDER-DEFAULT identity (what the invoice charged shipping under), not under the
  // zero-rated goods line that happens to be the biggest thing on the order.
  assert.equal(shipping?.vatRate, '0.2')
  // £5.00 charged, £1.00 already credited: £4.00 net left, £4.80 gross — and gross is what the operator
  // enters, so offering the net figure would guarantee a refused allocation.
  assert.equal(shipping?.remainingNetForeign, '4.00')
  assert.equal(shipping?.remainingGrossForeign, '4.80')
})

test('each order line is offered at its OWN rate and its remaining balance (o3d-w00 Codex r2 #2)', async () => {
  const { getExceptionInboxData } = await import('@/app/actions/sync-exceptions')
  const data = await getExceptionInboxData()
  const targets = data.refundSyncParks[0].allocationTargets

  assert.deepEqual(
    targets.filter((target) => target.kind === 'sale').map((target) => ({
      lineId: target.lineId, vatRate: target.vatRate, remainingNetForeign: target.remainingNetForeign, remainingGrossForeign: target.remainingGrossForeign,
    })),
    [
      // £10.00 net at 20%, £2.00 already credited => £8.00 net / £9.60 gross left.
      { lineId: 'line-1', vatRate: '0.2', remainingNetForeign: '8.00', remainingGrossForeign: '9.60' },
      // Zero-rated: gross IS net, so the same figure on both sides — the mixed-rate order that made the
      // automatic conversion impossible in the first place.
      { lineId: 'line-2', vatRate: '0', remainingNetForeign: '20.00', remainingGrossForeign: '20.00' },
    ],
  )
  assert.deepEqual(targets.map((target) => target.unrecordableReason), [null, null, null], 'every target is allocatable')
})

test('a target whose POSTED VAT identity cannot be established is offered as unrecordable (o3d-w00 Codex r3 #1)', async () => {
  // The dialog's rate is the rate the CREDIT NOTE will post at, not the line's nominal one. Strip
  // line-2's accounting tax code and it falls back to the order default (OUTPUT2, 20%) while still
  // showing 0% on the invoice — so an operator entering £20 gross would settle a park with a £24 credit
  // note. The row says so, with the fix, instead of quietly offering a rate that will not be used.
  ORDER.lines[1].taxRate.accountingTaxType = null
  const { getExceptionInboxData } = await import('@/app/actions/sync-exceptions')
  const data = await getExceptionInboxData()
  const targets = data.refundSyncParks[0].allocationTargets

  const book = targets.find((target) => target.lineId === 'line-2')
  assert.match(book?.unrecordableReason ?? '', /Book was charged at 0%/)
  assert.match(book?.unrecordableReason ?? '', /Settings → Tax Rates/)
  // The other targets are untouched — one broken mapping does not close the whole dialog.
  assert.equal(targets.find((target) => target.lineId === 'line-1')?.unrecordableReason, null)
  assert.equal(targets.find((target) => target.kind === 'shipping')?.unrecordableReason, null)
})

test('a target whose line was charged at a rate its code no longer carries is unrecordable (o3d-w00 Codex r4 #1)', async () => {
  // An admin edits UK Standard Rate from 20% to 5%. The live row the widget points at moves with it;
  // the widget's own money does not, because 2.00 of VAT on 10.00 of goods is what the customer paid.
  // The dialog must not offer the widget at 5% (the operator would enter a gross that converts to a net
  // whose credit note restates the VAT), and must not offer it at 20% either (that is not what the
  // credit note will post at). It says so, with the fix.
  TAX_RATES = TAX_RATES.map((taxRate) => taxRate.name === 'UK Standard Rate' ? { ...taxRate, rate: 0.05 } : taxRate)
  ORDER.lines[0].taxRate.rate = 0.05
  const { getExceptionInboxData } = await import('@/app/actions/sync-exceptions')
  const data = await getExceptionInboxData()
  const targets = data.refundSyncParks[0].allocationTargets

  const widget = targets.find((target) => target.lineId === 'line-1')
  assert.match(widget?.unrecordableReason ?? '', /Widget was charged at 20% but/)
  assert.match(widget?.unrecordableReason ?? '', /OUTPUT2, which is 5%/)
  // The rate SHOWN on a refused row is what the customer was charged, read off the line's own money —
  // not the live rate, which is neither what was paid nor what would be posted.
  assert.equal(widget?.vatRate, '0.2')
  // Shipping goes the same way, from the VAT the order records over and above its lines.
  assert.match(targets.find((target) => target.kind === 'shipping')?.unrecordableReason ?? '', /Shipping was charged at 20% but/)
  // The zero-rated line is untouched: one edited rate does not close the whole dialog.
  assert.equal(targets.find((target) => target.lineId === 'line-2')?.unrecordableReason, null)
})

test('shipping taxed unlike the goods is offered at ITS OWN rate, not the order header (o3d-w00 Codex r5 #1)', async () => {
  // The SAME order, delivered free of VAT: 10.00 @ 20% + 20.00 @ 0% goods + 5.00 of zero-rated postage,
  // so the order carries 2.00 of VAT and comes to 37.00 gross. Its header rate is still 20% — that is
  // what an order-level default IS — and shipping still posts under the order-default identity, OUTPUT2
  // at 20%. Reading the header made those two agree and offered the postage at 20%: an operator
  // entering the 4.80 gross the row showed would have raised a credit note restating 0.80 of VAT the
  // customer never paid, on a park that reconciled to the penny.
  ORDER.taxForeign = 2
  const linesVat = ORDER.lines.reduce((sum, line) => sum + line.taxForeign, 0)
  assert.equal(ORDER.taxForeign - linesVat, 0, 'the postage bore no VAT — the whole 2.00 is the widget\'s')

  const { getExceptionInboxData } = await import('@/app/actions/sync-exceptions')
  const data = await getExceptionInboxData()
  const shipping = data.refundSyncParks[0].allocationTargets.find((target) => target.kind === 'shipping')

  assert.match(shipping?.unrecordableReason ?? '', /Shipping was charged at 0% but/)
  assert.match(shipping?.unrecordableReason ?? '', /OUTPUT2, which is 20%/)
  // The rate SHOWN is what the order says the postage bore, so the refused row still reads truthfully.
  assert.equal(shipping?.vatRate, '0')
  assert.equal(shipping?.remainingGrossForeign, '4.00', 'no VAT on it, so gross IS net')
  // One refused target does not close the dialog: the goods lines are unaffected.
  assert.deepEqual(
    data.refundSyncParks[0].allocationTargets.filter((target) => target.kind === 'sale').map((target) => target.unrecordableReason),
    [null, null],
  )
})

test('shipping is unrecordable when the order-default rate is deactivated (o3d-w00 Codex r3 #1)', async () => {
  // Shipping posts under the ACTIVE TaxRate named on the order; deactivate it and there is no identity
  // to post under. The goods lines carry their own codes and stay allocatable.
  TAX_RATES = TAX_RATES.map((taxRate) => taxRate.name === 'UK Standard Rate' ? { ...taxRate, active: false } : taxRate)
  const { getExceptionInboxData } = await import('@/app/actions/sync-exceptions')
  const data = await getExceptionInboxData()
  const targets = data.refundSyncParks[0].allocationTargets

  const shipping = targets.find((target) => target.kind === 'shipping')
  assert.match(shipping?.unrecordableReason ?? '', /order's default VAT identity/)
  assert.equal(targets.find((target) => target.lineId === 'line-1')?.unrecordableReason, null, 'its own code still resolves')
})

test('a gift card line is asked about as a gift card, as when the refund is recorded', async () => {
  STAMP = { giftCardProductIds: ['line-2'] }
  // The line's own mark, which a line the webshop sold as a card carries with the stamp.
  Object.assign(ORDER.lines.find((line) => line.id === 'line-2')!, { giftCard: true })
  const { getExceptionInboxData } = await import('@/app/actions/sync-exceptions')
  await getExceptionInboxData()
  assert.deepEqual(IDENTITY_QUESTIONS.filter((q) => q.label !== 'Shipping').map((q) => [q.label, q.giftCard]), [['Widget', false], ['Book', true]])
})
