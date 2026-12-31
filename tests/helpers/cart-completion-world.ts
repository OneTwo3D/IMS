import { randomUUID } from 'node:crypto'

import type { Prisma } from '@/app/generated/prisma/client'
import { checkoutShop } from './cart-checkout-fixtures'
import { fakePaymentProvider } from './cart-payment-fixtures'
import { quoted, rateCandidate, TEN_PERCENT_COUPON, type QuotedProduct, type QuoteSpec } from './cart-order-fixtures'

/**
 * A SHOP WHOSE CHECKOUTS ARE COMPLETED: `checkoutShop` with the accounting sync on (so that every invoice is really queued and reconciled), the rates
 * and the currency the cases need, and `paid`, a PAID checkout holding the quote a case names, as the payment leaves it.
 */

const SETTINGS: [string, string][] = [
  ['plugin_xero_enabled', 'true'], ['xero_sync_enabled', 'true'], ['xero_sync_sales_invoice', 'submitted'], ['xero_sales_account', '200'],
  ['xero_shipping_account', '260'], ['xero_discount_account', '210'], ['xero_eu_vat_ioss_account', '820'], ['xero_eu_vat_ddp_account', '821'],
  ['xero_eu_fee_account', '232'], ['xero_rounding_difference_account', '860'],
  // A sold gift card is money owed, not a sale.
  ['xero_store_credit_sold_account', '850'],
]

/**
 * The stored Xero tax-rate list (a connected organisation and a list just checked): the zero-rated type a scheme order's invoice is posted on is proven
 * against it before the invoice is queued. Returns what takes it away again.
 */
async function storedXeroList(db: Awaited<ReturnType<typeof checkoutShop>>['db']) {
  const { replaceXeroTaxRateList } = await import('@/lib/connectors/xero/tax-rate-store')
  const { TAX_RATE_DRIFT_LAST_CHECKED_SETTING } = await import('@/lib/connectors/xero/tax-rate-drift-sweeper')
  const now = new Date()
  const tenantId = 'tenant-cart-test'
  const remove = async () => {
    await db.xeroTaxRateList.deleteMany({})
    await db.xeroTaxRate.deleteMany({})
    await db.setting.deleteMany({ where: { key: TAX_RATE_DRIFT_LAST_CHECKED_SETTING } })
    await db.accountingToken.deleteMany({ where: { tenantId } })
  }
  await remove()
  await db.accountingToken.create({ data: { connector: 'xero', accessToken: 'test', expiresAt: new Date(now.getTime() + 3_600_000), tenantId } })
  const type = (taxType: string, effectiveRate: string) => ({ taxType, name: taxType, status: 'ACTIVE' as const, reportTaxType: null, effectiveRate, displayTaxRate: effectiveRate, components: [], canApply: { assets: false, equity: false, expenses: false, liabilities: false, revenue: true } })
  await db.$transaction(async (tx) => {
    await replaceXeroTaxRateList(tx, { tenantId, fetchedAt: now, rows: [type('ZERORATEDOUTPUT', '0.000000'), type('OUTPUT2', '20.000000')] })
    await tx.setting.create({ data: { key: TAX_RATE_DRIFT_LAST_CHECKED_SETTING, value: now.toISOString() } })
  })
  return remove
}

export async function completionShop() {
  const shop = await checkoutShop()
  const { db, basket, product, stock } = shop

  const before = await db.setting.findMany({ where: { key: { in: SETTINGS.map(([key]) => key) } } })
  for (const [key, value] of SETTINGS) await db.setting.upsert({ where: { key }, create: { key, value }, update: { value } })
  const gb = shop.made.rates[0]!
  // The DE rate is the scheme's: an order to the EU is stamped from it.
  await db.taxRate.update({ where: { id: shop.made.rates[1]! }, data: { reportingCategory: 'IOSS', schemePostingTaxType: 'ZERORATEDOUTPUT', accountingTaxType: 'OUTPUT2' } })
  shop.made.rates.push((await db.taxRate.create({ data: { name: `${shop.RUN} zero`, rate: '0', countryCode: 'gb', taxCategory: 'ZERO', accountingTaxType: 'ZERORATEDOUTPUT', usedFor: 'SALES' }, select: { id: true } })).id)
  const hadEur = await db.currency.findUnique({ where: { code: 'EUR' } })
  if (!hadEur) await db.currency.create({ data: { code: 'EUR', name: 'EUR', symbol: 'EUR' } })
  const removeXeroList = await storedXeroList(db)
  const fx = await db.fxRate.create({ data: { fromCurrency: 'GBP', toCurrency: 'EUR', rate: 1.17, fetchedAt: new Date(), source: 'manual', manualOverride: true }, select: { id: true } })
  const customers: string[] = []
  let skus = 0

  /** A product with `quantity` in the shop's warehouse. */
  async function item(price = '10.00', quantity = 100, data: object = {}): Promise<QuotedProduct> {
    const id = await product(`c${skus++}`, { salesPriceBase: price, ...data })
    if (quantity > 0) await stock(id, quantity)
    return { id, price }
  }
  const rates = () => [rateCandidate('GB', 0.2, { id: gb, name: `${shop.RUN} gb` })]
  const email = () => `c${skus++}-${shop.RUN.toLowerCase()}@example.test`

  /** A PAID checkout of a new basket. */
  async function paid(spec: QuoteSpec, over: Partial<Prisma.CartCheckoutUncheckedCreateInput> & { address?: string } = {}) {
    const { address = email(), ...data } = over
    const made = quoted({ rates: rates(), ...spec })
    made.input.contact.email = address
    const cart = await basket(spec.products.map((p) => ({ productId: p.id, quantity: p.quantity ?? 1 })), { contact: { name: made.input.contact.name, email: address, phone: null } })
    if (made.input.customer.kind === 'customer') await db.cart.update({ where: { id: cart.id }, data: { customerId: made.input.customer.customerId, guestTokenHash: null } })
    const id = `chk-${randomUUID()}`
    const now = new Date()
    const holdsUntil = new Date(now.getTime() + 15 * 60_000)
    await db.cartCheckout.create({ data: {
      id, cartId: cart.id, cartVersion: cart.view.version, status: 'PAID', frozenInput: made.input as never, frozenQuote: made.quote as never, quoteHash: 'x',
      amountDue: made.quote.amountDue, currency: made.quote.currency, holdExpiresAt: holdsUntil, paymentProvider: 'fake', paymentReference: `fake_${id}`, paidAt: now,
      holds: { create: spec.products.filter((p) => !p.virtual).map((p) => ({ productId: p.id, quantity: p.quantity ?? 1, expiresAt: holdsUntil })) },
      ...data,
    } as Prisma.CartCheckoutUncheckedCreateInput })
    return { id, cart, address, ...made }
  }

  /** The fake provider, for checkouts it never started: a capture answers in the checkout's currency. */
  function provider() {
    const fake = fakePaymentProvider()
    fake.capture = async (reference, amount) => {
      const { currency } = await db.cartCheckout.findFirstOrThrow({ where: { paymentReference: reference }, select: { currency: true } })
      return { ok: true, amount, currency }
    }
    return fake
  }

  const orderIds = async () => (await db.salesOrder.findMany({ where: { lines: { some: { productId: { in: shop.made.products } } } }, select: { id: true } })).map((o) => o.id)

  async function cleanUp() {
    const orders = await orderIds()
    await db.cartCheckout.updateMany({ where: { salesOrderId: { in: orders } }, data: { salesOrderId: null } })
    await db.accountingSyncLog.deleteMany({ where: { referenceId: { in: orders } } })
    await db.activityLog.deleteMany({ where: { entityId: { in: orders } } })
    await db.shipment.deleteMany({ where: { orderId: { in: orders } } })
    await db.orderAllocation.deleteMany({ where: { orderId: { in: orders } } })
    await db.payment.deleteMany({ where: { orderId: { in: orders } } })
    await db.salesOrderLine.deleteMany({ where: { orderId: { in: orders } } })
    await db.salesOrder.deleteMany({ where: { id: { in: orders } } })
    await shop.cleanUp()
    await db.customer.deleteMany({ where: { OR: [{ id: { in: customers } }, { email: { endsWith: `${shop.RUN.toLowerCase()}@example.test` } }] } })
    await removeXeroList()
    await db.fxRate.deleteMany({ where: { id: fx.id } })
    if (!hadEur) await db.currency.deleteMany({ where: { code: 'EUR' } })
    await db.setting.deleteMany({ where: { key: { in: SETTINGS.map(([key]) => key) } } })
    if (before.length > 0) await db.setting.createMany({ data: before.map(({ key, value }) => ({ key, value })) })
  }

  return { shop, item, paid, email, rates, provider, coupon: TEN_PERCENT_COUPON, customers, orderIds, cleanUp }
}
