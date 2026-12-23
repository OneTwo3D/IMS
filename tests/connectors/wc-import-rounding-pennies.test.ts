import assert from 'node:assert/strict'
import test, { mock } from 'node:test'

import { toDecimal } from '@/lib/domain/math/decimal'
import { ORDER_186232, ORDER_186236, ORDER_186243, wcRoundingPayload, type RoundingOrder } from '../fixtures/wc-rounding-orders'

/**
 * A WooCommerce order a few pennies of rounding out is imported, and its invoice is made to total the order: the allowance rules, then the invoice through the REAL
 * sync processor and invoice connector with only the Xero transport and its lookups doubled (Xero is never contacted).
 */
const sent: Array<{ url: string; body: Record<string, unknown> }> = []
const RATES: Record<string, number> = { OUTPUT2: 20, NONE: 0 }
const rateOf = (taxType: string): number | null => RATES[taxType] ?? null
let roundingAccount = '860'
let ratesKnown = true
let storedCredit = '0'

mock.module('@/lib/base-currency', { namedExports: { getBaseCurrencyCode: async () => 'GBP', resolveBaseCurrencyCode: async () => 'GBP' } })
const reply = () => ({ ok: true, status: 200, data: { Invoices: [{ InvoiceID: 'x-1', Status: 'AUTHORISED' }] } })
mock.module('@/lib/connectors/xero/api', {
  namedExports: {
    xeroGet: async () => ({ ok: true, status: 200, data: { Invoices: [], CreditNotes: [] } }),
    xeroPost: async (path: string, body: Record<string, unknown>) => { sent.push({ url: path, body }); return reply() },
    xeroPut: async (path: string, body: Record<string, unknown>) => { sent.push({ url: path, body }); return reply() },
  },
})
mock.module('@/lib/connectors/xero/contacts', { namedExports: { findOrCreateContact: async () => ({ success: true, contactId: 'contact-1' }) } })
mock.module('@/lib/connectors/xero/items', { namedExports: { findOrCreateItem: async (code: string) => ({ success: true, itemId: `item-${code}`, isTracked: false }) } })
mock.module('@/lib/connectors/xero/tax-rate-lookup', { namedExports: { loadStoredXeroRateOf: async () => ({ ok: true, rateOf: (t: string) => (ratesKnown ? rateOf(t) : null) }) } })

const permissive = new Proxy({}, {
  get: (_t, method: string) => async () => (method === 'findMany' ? [] : method === 'count' ? 0 : method === 'updateMany' ? { count: 1 } : method === 'findUnique' || method === 'findFirst' ? null : {}),
})
const dbDouble: Record<string, unknown> = new Proxy({}, {
  get: (_t, key: string) => {
    if (key === 'then') return undefined
    if (key === '$transaction') return async (arg: unknown) => (typeof arg === 'function' ? (arg as (tx: unknown) => unknown)(dbDouble) : [])
    if (key === '$executeRaw' || key === '$executeRawUnsafe') return async () => 1
    if (key === '$queryRaw' || key === '$queryRawUnsafe') return async () => []
    if (key === 'setting') return { findUnique: async (a: { where: { key: string } }) => (a.where.key === 'xero_store_credit_settlement_enabled' ? { key: a.where.key, value: 'true' } : null), findMany: async () => [] }
    if (key === 'salesOrder') return { findUnique: async () => ({ id: 'so-1', customerId: 'cust-1', status: 'PROCESSING', currency: 'GBP', storeCreditForeign: toDecimal(storedCredit), storeCreditAssessment: 'ASSESSED' }), update: async () => ({}) }
    return permissive
  },
})
mock.module('@/lib/db', { namedExports: { db: dbDouble, POST_REMOTE_PERSIST_TX_OPTIONS: { maxWait: 11_000, timeout: 15_000 } } })
mock.module('@/lib/connectors/xero/invoice-number-claim', { namedExports: { lookupXeroInvoiceNumberClaim: async () => ({ ok: true, claims: [], tenantId: 'tenant-A' }) } })

let doubled = false
async function doubleConnection() {
  if (doubled) return
  doubled = true
  const settings = await import('@/lib/connectors/xero/settings')
  mock.module('@/lib/connectors/xero/settings', { namedExports: { ...settings, getXeroSettings: async () => ({ xero_rounding_difference_account: roundingAccount, xero_store_credit_issued_account: '813', xero_store_credit_sold_account: '814' }) } })
  const auth = await import('@/lib/connectors/xero/auth')
  mock.module('@/lib/connectors/xero/auth', { namedExports: { ...auth, getGrantedScopes: async () => null, getAccessToken: async () => ({ accessToken: 'a', tenantId: 'tenant-A' }) } })
}

const coupons = async (o: RoundingOrder) => {
  const { planWcOrderCoupons } = await import('@/lib/connectors/woocommerce/sync/coupon-classification')
  const wc = wcRoundingPayload(o, { externalId: Number(o.number), wcRateId: 1 })
  const plan = planWcOrderCoupons({ couponLines: wc.coupon_lines as never, orderMeta: wc.meta_data as never, feeLines: wc.fee_lines as never, lineDiscountTotalForeign: toDecimal(0), currency: o.currency, resolveResidual: () => ({ orderLevelDiscount: 0, unallocated: 0 }) })
  return { wc, plan }
}

async function verdict(o: RoundingOrder) {
  const { reconcileWcOrderTotal } = await import('@/lib/connectors/woocommerce/sync/order-import')
  const { wc, plan } = await coupons(o)
  assert.equal(plan.refusal, null)
  return reconcileWcOrderTotal(wc as never, plan, toDecimal(o.total), o.currency)
}

const gbp = (products: Array<[string, string]>, total: string, credits?: Array<[string, string]>): RoundingOrder => ({ number: '1', currency: 'GBP', products, total, ...(credits ? { credits } : {}) })
const three: Array<[string, string]> = [['10.00', '2.00'], ['10.00', '2.00'], ['10.00', '2.00']]

test('the three refused orders are accepted on the rounding allowance', async () => {
  for (const o of [ORDER_186236, ORDER_186232, ORDER_186243]) assert.deepEqual(await verdict(o), { ok: true, rounded: true }, o.number)
})

test('allowance: half a minor unit per rounded line, capped at 3, and nothing beyond it', async () => {
  // Three lines: 1.5p.
  assert.deepEqual(await verdict(gbp(three, '35.99')), { ok: true, rounded: true })
  const above = await verdict(gbp(three, '35.98'))
  assert.equal(above.ok, false)
  assert.equal(!above.ok && above.tolerance.toString(), '0.015', 'the tolerance actually used is reported')
  // Ten lines would give 5p: capped at 3p.
  const ten: Array<[string, string]> = Array.from({ length: 10 }, () => ['1.00', '0.20'])
  assert.deepEqual(await verdict(gbp(ten, '11.97')), { ok: true, rounded: true })
  assert.equal((await verdict(gbp(ten, '11.96'))).ok, false)
  // One line: half a penny, so a whole penny is still refused.
  assert.equal((await verdict(gbp([['10.00', '2.00']], '11.99'))).ok, false)
})

test('an exact order is not marked, and a higher total with no credit is marked only inside the allowance', async () => {
  assert.deepEqual(await verdict(gbp(three, '36.00')), { ok: true, rounded: false })
  assert.deepEqual(await verdict(gbp(three, '36.01')), { ok: true, rounded: true })
  assert.deepEqual(await verdict(gbp(three, '36.02')), { ok: true, rounded: false }, 'above the allowance: left as it was')
})

test('with store credit the smallest credit must be at least ten times the gap', async () => {
  // A 0.01 credit (as if already inside the lines) stays exact.
  const tiny = await verdict(gbp(three, '35.98', [['0.01', '0.00']]))
  assert.equal(tiny.ok, false)
  assert.equal(!tiny.ok && tiny.tolerance.toString(), '0.0025')
  assert.deepEqual(await verdict(gbp(three, '35.91', [['0.08', '0.01']])), { ok: true, rounded: false }, '0.09 credit and no gap')
  assert.deepEqual(await verdict(gbp(three, '35.92', [['0.08', '0.01']])), { ok: false, difference: toDecimal('-0.01'), tolerance: toDecimal('0.0025') })
  assert.deepEqual(await verdict(gbp(three, '35.91', [['0.08', '0.02']])), { ok: true, rounded: true }, '0.10 credit, gap 0.01')
  // Several credits: the smallest decides.
  assert.equal((await verdict(gbp(three, '30.97', [['4.17', '0.83'], ['0.02', '0.00']]))).ok, false)
  assert.deepEqual(await verdict(gbp(three, '29.99', [['4.17', '0.83'], ['0.83', '0.17']])), { ok: true, rounded: true })
})

test('a currency without decimals uses whole units', async () => {
  const yen: Array<[string, string]> = [['1000', '100'], ['1000', '100'], ['1000', '100']]
  const jpy = (total: string): RoundingOrder => ({ number: '2', currency: 'JPY', products: yen, total })
  assert.deepEqual(await verdict(jpy('3300')), { ok: true, rounded: false })
  assert.deepEqual(await verdict(jpy('3299')), { ok: true, rounded: true })
  assert.equal((await verdict(jpy('3298'))).ok, false)
})

/** The invoice the import builds for the order (the real `buildWcInvoiceCore`), from hand-made mapped lines on a 20% rate. */
async function invoiceFor(o: RoundingOrder, extra: { settled?: boolean; pinned?: boolean } = {}) {
  const { buildWcInvoiceCore, wcPinnedLedgerTotal } = await import('@/lib/connectors/woocommerce/sync/order-import')
  const { wc, plan } = await coupons(o)
  const lines = [...o.products, ...(o.fee ? [o.fee] : [])]
  const mappedLines = lines.map(([net], i) => ({ productId: null, sku: `S${i}`, description: `Line ${i + 1}`, qty: 1, unitPriceForeign: Number(net), discountAmount: 0 }))
  const core = buildWcInvoiceCore({
    wcOrder: wc as never, mappedLines: mappedLines as never, lineRateIds: lines.map(() => null), ratesNow: new Map() as never,
    invoiceTaxTypes: { lines: lines.map(() => ({ type: 'OUTPUT2' })), shipping: { type: 'OUTPUT2' }, discount: { type: 'OUTPUT2' } } as never,
    shippingRateId: null, orderDefaultTaxRateId: null, settings: { salesAccount: '200', shippingAccount: '260' },
    amounts: { lineAmountsIncludeTax: false, shippingAmount: o.shipping ? Number(o.shipping[0]) : undefined, orderLevelDiscountAmount: undefined },
    documentTotalsToTheOrder: true, hasStoreCredit: plan.storeCreditForeign.gt(0), storeCreditSettled: extra.settled, unreconciledReason: null,
    ...(extra.pinned === false ? {} : { pinnedLedgerTotal: wcPinnedLedgerTotal(toDecimal(o.total), plan.storeCreditForeign) }),
  })
  return { contactName: 'C', date: '2026-11-02', currency: o.currency, currencyRateToBase: o.currency === 'GBP' ? 1 : 0.85, invoiceNumber: 'INV-1', ...core }
}

type Wire = { Quantity: number; UnitAmount: number; TaxType?: string; Description?: string; AccountCode?: string }

async function post(type: 'SALES_INVOICE' | 'SALES_INVOICE_UPDATE', payload: Record<string, unknown>) {
  sent.length = 0
  await doubleConnection()
  const { processClaimedEntry } = await import('@/lib/connectors/xero/sync-processor')
  const lease = { fenceBeforeRemoteWrite: async () => ({ ok: true }) } as never
  const result = await processClaimedEntry('entry-1', type as never, 'SalesOrder', 'so-1', { _postingMode: 'submitted', ...(type === 'SALES_INVOICE_UPDATE' ? { accountingInvoiceId: 'x-1' } : {}), ...payload } as never, lease, { attemptRevision: 1 } as never)
  return { result: result as { success: boolean; error?: string }, lines: (sent[0]?.body.LineItems ?? []) as Wire[] }
}

async function documentTotal(lines: Wire[]) {
  const { predictXeroDocumentTotal } = await import('@/lib/connectors/xero/write-path')
  const t = predictXeroDocumentTotal(lines.map((l) => ({ quantity: l.Quantity, unitAmount: l.UnitAmount, taxType: l.TaxType })), false, rateOf)
  assert.ok(t.ok)
  return t.total.toFixed(2)
}
const roundingOf = (lines: Wire[]) => lines.filter((l) => l.Description === 'Rounding adjustment')

test('186232 and 186243: create and update post a rounding line, so the invoice totals what the payment pays', async () => {
  roundingAccount = '860'; ratesKnown = true; storedCredit = '0'
  for (const [o, adjustment] of [[ORDER_186232, -0.03], [ORDER_186243, -0.01]] as const) {
    const payload = await invoiceFor(o)
    for (const type of ['SALES_INVOICE', 'SALES_INVOICE_UPDATE'] as const) {
      const r = await post(type, payload)
      assert.equal(r.result.success, true, r.result.error)
      assert.deepEqual(roundingOf(r.lines).map((l) => [l.UnitAmount, l.AccountCode, l.TaxType]), [[adjustment, '860', 'NONE']], `${o.number} ${type}`)
      assert.equal(await documentTotal(r.lines), o.total)
    }
  }
})

test('186236 with the credit settled: the invoice totals order total plus credit, less any liability line', async () => {
  roundingAccount = '860'; ratesKnown = true; storedCredit = '4.69'
  const payload = await invoiceFor(ORDER_186236, { settled: true })
  assert.equal((payload as { orderTotal?: number }).orderTotal, 95.26)
  // Settled on the liability account: a -4.69 line is added by the processor, so the invoice must total the cash paid.
  const r = await post('SALES_INVOICE', { ...payload, _storeCreditSettlement: { version: 1, credits: [{ code: 'sc0', gross: '4.69', origin: 'issued' }] } })
  assert.equal(r.result.success, true, r.result.error)
  assert.deepEqual(roundingOf(r.lines).map((l) => l.UnitAmount), [0.01])
  assert.equal(await documentTotal(r.lines), ORDER_186236.total)
})

test('fail closed: no rounding account, or tax that cannot be predicted, sends nothing', async () => {
  storedCredit = '0'
  const payload = await invoiceFor(ORDER_186243)
  roundingAccount = ''; ratesKnown = true
  const unmapped = await post('SALES_INVOICE', payload)
  assert.equal(unmapped.result.success, false)
  assert.match(unmapped.result.error ?? '', /no Rounding account is mapped/)
  assert.equal(sent.length, 0)
  roundingAccount = '860'; ratesKnown = false
  const unknown = await post('SALES_INVOICE', payload)
  assert.equal(unknown.result.success, false)
  assert.match(unknown.result.error ?? '', /tax type OUTPUT2 is not known/)
  assert.equal(sent.length, 0)
  ratesKnown = true
})

test('an order not on the allowance builds the payload it always did, and the required figure is not part of the posting key', async () => {
  const plain = await invoiceFor(ORDER_186243, { pinned: false })
  assert.equal('orderTotal' in plain, false)
  assert.equal('orderTotalRequired' in plain, false)
  const { accountingPayloadKey } = await import('@/lib/accounting/payload-key')
  assert.equal(accountingPayloadKey('k', await invoiceFor(ORDER_186243)), accountingPayloadKey('k', plain))
})
