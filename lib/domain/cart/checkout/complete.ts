import { Prisma } from '@/app/generated/prisma/client'
import { RetiredTaxCodeInPayloadError } from '@/lib/tax/retired-tax-code-guard'
import { resolveSettlementFxRateToBase } from '@/lib/accounting-fx'
import { logActivity, logActivityInTransaction } from '@/lib/activity-log'
import { getBaseCurrencyCode } from '@/lib/base-currency'
import { atMost, TooSlow } from '@/lib/connectors/deadline'
import { upsertCustomer } from '@/lib/connectors/woocommerce/sync/field-mapping'
import { db } from '@/lib/db'
import { EXPORT_SHIPPING_ZERO_RATE_TAX_TYPE, pickExportZeroRate } from '@/lib/tax/export-shipping-zero-rate'
import { B2B_ZERO_RATE_TAX_TYPE } from '@/lib/domain/accounting/eu-vat-treatment'
import { readShopIossNumber } from '@/lib/domain/accounting/shop-ioss-number'
import { warnShopIossNumberMissing } from '@/lib/domain/accounting/shop-ioss-number-missing'
import { readWarrantySettings } from '@/lib/domain/accounting/warranty-coupons'
import { CustomerAnonymisedError, lockCustomerForOrderLink } from '@/lib/domain/erasure/customer-link'
import { readReturnConditionCheckEnabled, sellableWarehouseWhere } from '@/lib/domain/inventory/quarantine-warehouse'
import { toDecimal } from '@/lib/domain/math/decimal'
import { mintCommittedDocumentNumber, retryWhenNumberTaken } from '@/lib/domain/numbering/mint'
import { lockSalesOrder } from '@/lib/domain/sales/allocation-service'
import { allocateNewOrder, createSalesOrderInTx, ORDER_TX_OPTIONS } from '@/lib/domain/sales/order-creation'
import { recordPaidStateChange } from '@/lib/domain/sales/paid-history'
import { SalesInvoiceDoesNotReconcileError, SalesInvoiceExtraNotMappedError, SalesInvoiceReverseChargeSwapNotSetError, SalesInvoiceNotQueuedError, SalesInvoiceTreatmentRefusedError, SalesInvoiceGiftCardError } from '@/lib/domain/sales/sales-invoice-reconciliation'
import { queueSalesInvoiceForOrder } from '@/lib/domain/sales/sales-invoice-queue'
import { INTERNAL_ACTION_BYPASS } from '@/lib/internal-action-bypass'
import { getSalesOrderReference } from '@/lib/sales-order-display'
import { salesOrderDestinationCountry } from '@/lib/tax/export-order-zero-rate'
import { resolveLineTaxRateBatch } from '@/lib/tax/resolve-rate'
import { isStorableText } from '../basket/input'
import { lockCartForPayment } from '../basket/service'
import { paymentProviderById, type PaymentProvider } from '../providers/payment'
import { requireDecimal } from '../quote/money'
import type { CompleteQuote } from '../quote/types'
import { MONEY_MAY_BE_TAKEN, type CheckoutCode, ORDER_GONE_MESSAGE } from './codes'
import { lockHeldProducts } from './holds'
import { checkoutParties, couponCodes, headerTaxRate, orderWriteFromQuote } from './order-from-quote'
import { PROVIDER_TIMEOUT_MS } from './pay'
import { readRegimeAccounts } from './regime-facts'
import { RegimeDisagrees, stampScheme, type RegimeShop } from './stamp-scheme'
import { readFrozenInput, RECOVERY_BACKOFF_MINUTES, type FrozenInput } from './support'

/**
 * A PAID CHECKOUT BECOMES ONE SALES ORDER (docs/cart-engine.md, "Completion"; docs/sales.md, "Webshop orders").
 *
 * One transaction writes the order, its paid state, its queued invoice and the end of the checkout and basket, so all of them exist or none does.
 * The checkout's status is judged under its row lock and `sales_order_id` is unique, so an order once written is never written again. Allocation
 * and the capture follow the commit. Nothing here logs or stores more than codes, ids and the kind of an error.
 *
 * LOCK ORDER as for all code of the webshop (holds.ts): the customer's row, the basket's row, the checkout's row, then the products. An order that
 * EXISTS is locked before its checkout, as the erasure does.
 */

export type CompleteResult =
  | { ok: true; orderId: string; orderNumber: string; replayed: boolean }
  | { ok: false; code: 'not_found' | 'not_paid' | 'failed' | 'order_gone'; message: string } // order_gone: completed, and its order was removed since

export type CompleteOptions = {
  provider?: PaymentProvider | null // not given: the one the checkout stores
  providerTimeoutMs?: number
  /** The `next_attempt_at` the caller's claim has set: its failure is counted although that time has not come. */
  claimed?: Date
}

/**
 * What a call of `captureCheckoutPayment` did. `pending`: the capture is to be asked again. `skipped`: nothing was written for this call: the
 * provider was not asked, or it refused (`refused`) where the capture was closed or settled meanwhile, or (`not_due`) another call had recorded it.
 */
export type CaptureResult =
  | { result: 'captured' | 'failed' }
  | { result: 'pending'; reason: 'no_provider' | 'other_provider' | 'timeout' | 'provider_error' }
  | { result: 'skipped'; reason: 'not_due' | 'held' | 'order_cancelled' | 'refused' }

/** A flag under which money or the priced input is in question: only staff decide what becomes of the checkout. */
const HELD_FOR_STAFF: readonly string[] = ['payment_mismatch', 'payment_reversed', 'duplicate_payment', 'input_gone', 'payment_unclear'] satisfies CheckoutCode[]
const isHeld = (row: { lastErrorCode: string | null }) => HELD_FOR_STAFF.includes(row.lastErrorCode ?? '')
/** A `where` for a checkout that carries no such code. */
const NOT_HELD = { OR: [{ lastErrorCode: null }, { lastErrorCode: { notIn: [...HELD_FOR_STAFF] } }] }
/** `code` says the money was not taken. Where the row says that it may be, the row's code stays. */
const notTaken = (row: { lastErrorCode: string | null }, code: CheckoutCode): CheckoutCode =>
  MONEY_MAY_BE_TAKEN.includes(row.lastErrorCode ?? '') ? (row.lastErrorCode as CheckoutCode) : code

const MESSAGES = {
  not_found: 'No such checkout.',
  not_paid: 'This checkout is not paid.',
  held: 'This checkout is held for a check by staff.',
  failed: 'The order could not be completed yet.',
  order_gone: ORDER_GONE_MESSAGE,
} as const
const refuse = (code: 'not_found' | 'not_paid' | 'failed' | 'order_gone', message: string = MESSAGES[code]): CompleteResult => ({ ok: false, code, message })
const held = () => refuse('failed', MESSAGES.held)

type Row = Prisma.CartCheckoutGetPayload<object>

/** Ends the transaction with an answer and nothing written, not even the customer it may have made. */
class Refused extends Error {
  override readonly name = 'Refused'
  constructor(readonly result: CompleteResult) { super('cart_completion_refused') }
}

const quoteOf = (row: Row) => row.frozenQuote as unknown as CompleteQuote
const hasCredit = (row: Row) => toDecimal(quoteOf(row).credit.total).gt(0)

/** What the checkout answers without an order being made, or null where one is to be made. */
async function settled(client: Prisma.TransactionClient | typeof db, row: Row | null): Promise<CompleteResult | null> {
  if (!row) return refuse('not_found')
  if (row.status === 'COMPLETED') {
    const order = row.salesOrderId === null ? null : await client.salesOrder.findUnique({ where: { id: row.salesOrderId }, select: { id: true, orderNumber: true, externalOrderNumber: true } })
    return order ? { ok: true, orderId: order.id, orderNumber: getSalesOrderReference(order), replayed: true } : refuse('order_gone')
  }
  if (row.status !== 'PAID') return refuse('not_paid')
  if (row.settledByHandAt !== null) return held()
  return row.needsAttentionAt !== null && isHeld(row) ? held() : null
}

/** For staff, under the checkout's lock or by compare-and-set: the first instant is kept. Staff are told again when the code is another. */
const flagged = (row: { needsAttentionAt: Date | null; lastErrorCode: string | null }, code: CheckoutCode, now: Date) => ({
  needsAttentionAt: row.needsAttentionAt ?? now, lastErrorCode: code, ...(row.needsAttentionAt !== null && row.lastErrorCode === code ? {} : { attentionToldAt: null }),
})

/** Store credit is neither reserved nor captured yet, so no order is made for it. Flagged once, then it is answered like any other. */
async function refuseCredit(checkoutId: string, now: Date): Promise<CompleteResult> {
  await db.cartCheckout.updateMany({ where: { id: checkoutId, status: 'PAID', needsAttentionAt: null, settledByHandAt: null }, data: { needsAttentionAt: now, lastErrorCode: 'credit_not_supported' satisfies CheckoutCode, attentionToldAt: null } })
  return held()
}

/**
 * The customer of the order, found or made as the import does it for a shop order, and LOCKED for the rest of the transaction. Taken before the
 * basket's and the checkout's rows. A guest's match is by e-mail.
 */
async function customerOf(tx: Prisma.TransactionClient, input: FrozenInput): Promise<string | null> {
  if (input.customer.kind === 'customer') {
    await lockCustomerForOrderLink(tx, input.customer.customerId)
    return input.customer.customerId
  }
  const { billing, shipping } = checkoutParties(input)
  const id = await upsertCustomer({ customer_id: 0, billing, shipping }, tx)
  await lockCustomerForOrderLink(tx, id)
  return id
}

/**
 * An export's and an EU business order's lines are quoted without a rate (there is no VAT). The order stands them on the store's zero-rated output rate, which its
 * documents need for a tax code: without one a credit note has no VAT identity to post under. An export line takes the rate an imported one would, by the same
 * resolver. An EU business order, whose destination charges VAT of its own, takes the zero rate of the business tax type, on the shipping too. An export of posted gift cards alone has no goods
 * line for the invoice to take the shipping's code from (lib/tax/export-order-zero-rate.ts), so its shipping takes the zero-rated output rate here. No amount changes.
 */
async function withZeroRates(tx: Prisma.TransactionClient, quote: CompleteQuote, input: FrozenInput): Promise<CompleteQuote> {
  if (quote.treatment?.scheme === 'eu_business' && quote.treatment.vatRemoved) return onBusinessZeroRate(tx, quote)
  if (quote.treatment?.scheme !== 'export') return quote
  const { billing, shipping } = checkoutParties(input)
  const destinationCountry = await salesOrderDestinationCountry(shipping, billing, tx)
  const products = await tx.product.findMany({ where: { id: { in: quote.lines.map((line) => line.productId) } }, select: { id: true, taxCategory: true } })
  const rates = await resolveLineTaxRateBatch(
    products.map((product) => ({ id: product.id, productCategory: product.taxCategory })),
    { destinationCountry, usedFor: 'SALES', orderDefault: { id: null, name: null, rate: 0, accountingTaxType: null } },
    tx,
  )
  // The resolver can answer a reverse-charge rate without a country, which no export is sold on, or find no rate at all (an EXEMPT product, which an export
  // zero-rates like any other goods): the line takes the store's zero-rated output rate then. Without a rate the invoice could not be posted.
  const cardsAlone = quote.lines.every((line) => line.voucher)
  const fallback = cardsAlone || [...rates.values()].some((rate) => rate.reverseCharge || rate.taxRateId === null) ? await storeZeroRate(tx, EXPORT_SHIPPING_ZERO_RATE_TAX_TYPE) : null
  const shippingOn = cardsAlone && fallback && quote.shipping?.taxRateId === null && requireDecimal(quote.shipping.tax!).isZero() ? { ...quote.shipping, taxRateId: fallback.id } : quote.shipping
  return {
    ...quote,
    shipping: shippingOn,
    lines: quote.lines.map((line) => {
      // A gift card is not a sale of goods: it keeps no rate.
      if (line.voucher) return line
      const rate = rates.get(line.productId)
      const zero = !rate ? null : rate.reverseCharge || rate.taxRateId === null ? fallback?.id : rate.taxRateValue === 0 ? rate.taxRateId : null
      return line.taxRateId === null && zero && requireDecimal(line.tax!).isZero() ? { ...line, taxRateId: zero } : line
    }),
  }
}

/** The store's zero-rated sales rate of one tax type, reverse charge apart (`pickExportZeroRate`), or null. */
async function storeZeroRate(tx: Prisma.TransactionClient, accountingTaxType: string) {
  const rates = await tx.taxRate.findMany({
    where: { active: true, accountingTaxType, reverseCharge: false, usedFor: { in: ['SALES', 'BOTH'] } },
    select: { id: true, rate: true, accountingTaxType: true, reverseCharge: true, active: true, countryCode: true },
  })
  return pickExportZeroRate(rates.map((rate) => ({ ...rate, rate: Number(rate.rate) })))
}

/** With no such rate set up the order is written as quoted: it is still a sale with no VAT, and its invoice states the business tax type either way. */
async function onBusinessZeroRate(tx: Prisma.TransactionClient, quote: CompleteQuote): Promise<CompleteQuote> {
  const zero = await storeZeroRate(tx, B2B_ZERO_RATE_TAX_TYPE)
  if (!zero) return quote
  const onZero = <T extends { taxRateId: string | null; tax: string | null }>(item: T): T =>
    item.taxRateId === null && requireDecimal(item.tax!).isZero() ? { ...item, taxRateId: zero.id } : item
  // A gift card is not a sale of goods: it keeps no rate.
  return { ...quote, lines: quote.lines.map((line) => (line.voucher ? line : onZero(line))), shipping: quote.shipping ? onZero(quote.shipping) : quote.shipping }
}

/**
 * The receipt of captured money, which the IMS registers in the ledger itself once the invoice is posted. Under the order's lock. Answers the code for
 * staff where none is written, or where the order is not as money expects it, and null otherwise.
 */
async function writeReceipt(tx: Prisma.TransactionClient, row: Row, baseCurrency: string): Promise<CheckoutCode | null> {
  if (row.lastErrorCode === 'payment_reversed') return null // there is no money to record
  const order = await tx.salesOrder.findUnique({
    where: { id: row.salesOrderId! },
    // A receipt is a payment of the invoice: one with a refund is a credit note's.
    select: { id: true, status: true, paidAt: true, payments: { where: { refundId: null }, select: { id: true }, take: 1 } },
  })
  if (!order?.paidAt) return 'paid_date_removed'
  if (order.payments.length > 0) return 'receipt_exists' // recorded by hand: the same money is never written twice
  let rate: number
  try {
    rate = await resolveSettlementFxRateToBase(tx, { currency: row.currency, baseCurrency, asOf: order.paidAt })
  } catch {
    return 'settlement_rate_missing' // never guessed: the order keeps `unregisteredPaidAt`, and staff record the receipt
  }
  await tx.payment.create({
    data: {
      orderId: order.id, amount: row.amountDue, currency: row.currency, method: row.paymentProvider, reference: row.paymentReference, notes: 'Webshop payment',
      paidAt: order.paidAt, paidAtExplicitInstant: order.paidAt, settlementRateToBase: Math.round(rate * 1e8) / 1e8,
    },
  })
  return order.status === 'CANCELLED' ? 'order_cancelled' : null
}

/**
 * CAPTURES THE MONEY OF A COMPLETED CHECKOUT whose capture is pending; also for the recovery job. The receipt is written in the transaction that
 * records the capture. No answer leaves it pending, as the same capture may be asked again, and says on the row that it is not known whether the
 * money was taken (`noteUnanswered`); a refusal is staff's. Money in question and the money of
 * a cancelled order are not taken. A capture with nothing to report takes an older flag off the checkout. A code of HELD_FOR_STAFF, also one set
 * while the provider was asked, is never replaced: what it hides is logged, the code alone. Where staff marked the checkout as checked while the
 * provider was asked, money taken is flagged `captured_after_check` and no answer `capture_unknown_after_check`.
 */
export async function captureCheckoutPayment(checkoutId: string, now: Date, options: CompleteOptions = {}): Promise<CaptureResult> {
  const row = await db.cartCheckout.findUnique({ where: { id: checkoutId } })
  if (!row || row.status !== 'COMPLETED' || row.captureState !== 'pending' || row.salesOrderId === null || row.paymentReference === null) {
    return { result: 'skipped', reason: 'not_due' }
  }
  if (isHeld(row) || row.settledByHandAt !== null) return { result: 'skipped', reason: 'held' }
  const orderId = row.salesOrderId
  const asked = await db.salesOrder.findUnique({ where: { id: orderId }, select: { status: true } })
  if (asked?.status === 'CANCELLED') {
    // Only on the flag as it was read: two calls must not move its instant or have staff told a second time.
    const { count } = await db.cartCheckout.updateMany({
      where: { id: row.id, captureState: 'pending', needsAttentionAt: row.needsAttentionAt, lastErrorCode: row.lastErrorCode, settledByHandAt: null },
      data: flagged(row, notTaken(row, 'order_cancelled'), now),
    })
    if (count === 0) {
      const current = await db.cartCheckout.findUnique({ where: { id: row.id }, select: { lastErrorCode: true } })
      if (current && isHeld(current)) console.error(`[cart] checkout ${row.id} stays flagged ${current.lastErrorCode}; also: order_cancelled`)
    }
    return { result: 'skipped', reason: 'order_cancelled' }
  }
  const provider = options.provider === undefined ? paymentProviderById(row.paymentProvider) : options.provider
  if (!provider) return { result: 'pending', reason: 'no_provider' }
  if (provider.id !== row.paymentProvider) return { result: 'pending', reason: 'other_provider' }
  let answer: Awaited<ReturnType<PaymentProvider['capture']>>
  try {
    answer = await atMost(provider.capture(row.paymentReference, row.amountDue.toFixed(2)), options.providerTimeoutMs ?? PROVIDER_TIMEOUT_MS)
  } catch (error) {
    await noteUnanswered(row.id, now)
    return { result: 'pending', reason: error instanceof TooSlow ? 'timeout' : 'provider_error' }
  }
  let hidden: string | null = null
  const record = async (baseCurrency: string) => db.$transaction(async (tx): Promise<CaptureResult> => {
    // Order, basket, checkout, as an erasure takes them: any other way round the two deadlock.
    await lockSalesOrder(tx, orderId)
    if (row.cartId !== null) await lockCartForPayment(tx, row.cartId)
    await tx.$queryRaw`SELECT "id" FROM "cart_checkouts" WHERE "id" = ${row.id} FOR UPDATE`
    // As it is now: a notification may have flagged it, or another call may have recorded the capture.
    const current = await tx.cartCheckout.findUnique({ where: { id: row.id } })
    // Money taken is recorded wherever it is not recorded yet: also where staff closed the capture, or another call was refused, while this one
    // was waiting. An answer that it was not taken changes only a capture still open.
    const open = current?.captureState === 'pending' || (answer.ok && (current?.captureState === 'closed' || current?.captureState === 'failed'))
    if (!current || !open) return { result: 'skipped', reason: answer.ok ? 'not_due' : 'refused' }
    let code: CheckoutCode | null
    if (!answer.ok) code = notTaken(current, 'capture_failed')
    else if (!toDecimal(answer.amount).eq(current.amountDue) || answer.currency !== current.currency) code = 'payment_mismatch'
    else code = await writeReceipt(tx, current, baseCurrency)
    // Staff had marked it as checked, which closes the capture: money taken all the same is theirs to look at once more.
    if (answer.ok && code === null && current.captureState === 'closed' && !isHeld(current)) code = 'captured_after_check'
    const captureState = answer.ok ? 'captured' : 'failed'
    const attention = code === null ? { needsAttentionAt: null, lastErrorCode: null, attentionToldAt: null } : flagged(current, code, now)
    if (isHeld(current) && code !== null && code !== current.lastErrorCode) hidden = `${current.lastErrorCode}; also: ${code}`
    await tx.cartCheckout.update({ where: { id: row.id }, data: { captureState, ...(isHeld(current) ? {} : attention) } })
    return { result: captureState }
  }, ORDER_TX_OPTIONS)
  let captured: CaptureResult
  try {
    captured = await record(await getBaseCurrencyCode())
  } catch (error) {
    if (answer.ok) await noteNotRecorded(row, now)
    throw error
  }
  if (hidden !== null) console.error(`[cart] checkout ${row.id} stays flagged ${hidden}`)
  return captured
}

/**
 * No answer came: nobody knows whether the money was taken. A capture still open, or refused by another call meanwhile, keeps the code that says
 * so, which no later refusal replaces; it is not flagged by that, so the job goes on asking. One that staff closed ("Checked") while it was asked
 * for would be said by nothing, and is flagged for them. Read and written in one, under the checkout's lock, as "Checked" is. Best effort.
 */
async function noteUnanswered(checkoutId: string, now: Date) {
  try {
    await db.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT "id" FROM "cart_checkouts" WHERE "id" = ${checkoutId} FOR UPDATE`
      const row = await tx.cartCheckout.findUnique({ where: { id: checkoutId } })
      if (!row || row.settledByHandAt !== null || row.captureState === 'captured' || isHeld(row)) return
      if (row.captureState === 'closed') {
        await tx.cartCheckout.update({ where: { id: row.id }, data: flagged(row, 'capture_unknown_after_check', now) })
      } else if (!MONEY_MAY_BE_TAKEN.includes(row.lastErrorCode ?? '')) {
        await tx.cartCheckout.update({ where: { id: row.id }, data: { lastErrorCode: 'capture_unanswered' satisfies CheckoutCode } })
      }
    }, ORDER_TX_OPTIONS)
  } catch (error) {
    console.error(`[cart] checkout ${checkoutId}: that its capture was not answered could not be written: ${errorKind(error)}`)
  }
}

/**
 * The provider has taken the money and the IMS could not write it down: staff are told that, not that the provider did not answer. A capture that
 * was closed or refused meanwhile is opened again and flagged, as no job would look at it and the money can then be asked about again. Best effort,
 * as what failed may fail here too.
 */
async function noteNotRecorded(row: Row, now: Date) {
  const code: CheckoutCode = 'capture_not_recorded'
  try {
    // Whatever stands there now but a reason held for staff: an overlapping call may have written that it got no answer. Not where it says so already.
    await db.cartCheckout.updateMany({
      where: { id: row.id, captureState: 'pending', settledByHandAt: null, AND: [NOT_HELD, { OR: [{ lastErrorCode: null }, { lastErrorCode: { not: code } }] }] },
      data: { lastErrorCode: code, attentionToldAt: null },
    })
    await db.cartCheckout.updateMany({
      where: { id: row.id, captureState: { in: ['closed', 'failed'] }, settledByHandAt: null, AND: [NOT_HELD] },
      data: { captureState: 'pending', needsAttentionAt: now, lastErrorCode: code, attentionToldAt: null },
    })
  } catch (error) {
    console.error(`[cart] checkout ${row.id}: that its capture was not recorded could not be written: ${errorKind(error)}`)
  }
}

/** The products of the quote whose Gift card answer has changed what it says since the checkout was priced. The order is written as priced all the same; staff are told of these. */
async function giftCardAnswersChanged(tx: Prisma.TransactionClient, quote: CompleteQuote) {
  const products = await tx.product.findMany({ where: { id: { in: quote.lines.map((line) => line.productId) } }, select: { id: true, sku: true, giftCard: true }, orderBy: { sku: 'asc' } })
  const lineOf = new Map(quote.lines.map((line) => [line.productId, line]))
  return {
    tickedSince: products.filter((product) => product.giftCard === true && !lineOf.get(product.id)!.voucher).map((product) => ({ ...product, taxed: requireDecimal(lineOf.get(product.id)!.tax!).gt(0) })),
    answeredNoSince: products.filter((product) => product.giftCard === false && lineOf.get(product.id)!.voucher),
  }
}

/** One entry on the order, naming each such product and what its line is booked as. */
function giftCardChangedSentence(reference: string, changed: Awaited<ReturnType<typeof giftCardAnswersChanged>>): string {
  const ticked = changed.tickedSince.map((product) => `${product.sku} was ticked as a gift card after the checkout was priced; its line is booked as it was sold, as goods ${product.taxed ? 'with VAT' : 'with no VAT'}.`)
  const unticked = changed.answeredNoSince.map((product) => `${product.sku} was answered as no gift card after the checkout was priced; its line is booked as it was sold, as a gift card with no VAT.`)
  return `Sales order ${reference}: ${[...ticked, ...unticked].join(' ')} Where that is wrong, the order and its invoice need correcting by hand.`
}

/** The one transaction. */
async function writeOrder(row: Row, input: FrozenInput, orderNumber: string, baseCurrency: string, shop: RegimeShop, now: Date, given: PaymentProvider | null | undefined) {
  return db.$transaction(async (tx) => {
    const customerId = await customerOf(tx, input)
    if (row.cartId !== null) await lockCartForPayment(tx, row.cartId)
    await tx.$queryRaw`SELECT "id" FROM "cart_checkouts" WHERE "id" = ${row.id} FOR UPDATE`
    const locked = await tx.cartCheckout.findUnique({ where: { id: row.id } })
    const answer = await settled(tx, locked)
    if (answer || !locked) throw new Refused(answer ?? refuse('not_found'))
    const frozen = readFrozenInput(locked.frozenInput)
    if (!frozen) throw new UnreadableInput()
    // The customer was chosen by the input read before the locks: one that changed since is tried again.
    const owner = ({ customer }: FrozenInput) => (customer.kind === 'customer' ? customer.customerId : null)
    if (frozen.contact.email !== input.contact.email || owner(frozen) !== owner(input)) throw new Error('cart_checkout_input_moved')

    const paidAt = locked.paidAt ?? now
    const quote = await withZeroRates(tx, quoteOf(locked), frozen)
    const rateId = headerTaxRate(quote).taxRateId
    const rate = rateId === null ? null : await tx.taxRate.findUnique({ where: { id: rateId }, select: { name: true } })
    const { codes: warrantyCouponCodes } = await readWarrantySettings(tx)
    const giftCards = await giftCardAnswersChanged(tx, quote)
    const write = orderWriteFromQuote({
      quote, input: frozen, orderNumber, baseCurrency, paidAt, taxRateName: rate?.name ?? null, warrantyCouponCodes, tickedSince: new Set(giftCards.tickedSince.map((product) => product.id)),
    })
    // As the import: the order ships from the default storefront warehouse.
    const warehouse = await tx.warehouse.findFirst({
      where: { active: true, syncToStore: true, ...sellableWarehouseWhere(await readReturnConditionCheckEnabled(tx)) },
      orderBy: { isDefault: 'desc' },
      select: { id: true },
    })
    const provider = given?.id === locked.paymentProvider ? given : paymentProviderById(locked.paymentProvider)
    const order = await createSalesOrderInTx(tx, {
      ...write, customerId,
      data: { ...write.data, paymentMethod: locked.paymentProvider, paymentMethodTitle: provider?.title ?? null, shipFromWarehouseId: warehouse?.id ?? null },
    }, { id: true, orderNumber: true, externalOrderNumber: true, totalBase: true, currency: true })
    // `unregisteredPaidAt` as on an imported paid order: the ledger has not been told of the money yet.
    await tx.salesOrder.update({ where: { id: order.id }, data: { paidAt, unregisteredPaidAt: paidAt } })
    await recordPaidStateChange(tx, { orderId: order.id, previousPaidAt: null, paidAt, source: 'cart-checkout' })

    const toCapture = locked.amountDue.gt(0)
    await tx.cartCheckout.update({
      where: { id: locked.id },
      data: {
        status: 'COMPLETED', salesOrderId: order.id, completedAt: now, frozenInput: Prisma.DbNull, captureState: toCapture ? 'pending' : null,
        businessIdToCheck: quote.businessIdUnverified,
        couponCodes: couponCodes(quote, frozen), // before the invoice below is queued, which reads them
        needsAttentionAt: null, lastErrorCode: null, attentionToldAt: null, nextAttemptAt: null, completeAttempts: 0, // the capture counts its own
      },
    })
    await stampScheme(tx, order.id, quote, frozen, shop, now) // before the invoice is queued
    // The basket keeps none of the person's data: the order holds it.
    if (locked.cartId !== null) {
      await tx.cart.update({
        where: { id: locked.cartId },
        data: {
          status: 'CONVERTED', contactName: null, contactEmail: null, contactPhone: null, shipTo: Prisma.DbNull, billTo: Prisma.DbNull,
          vatNumber: null, eori: null, codes: [],
        },
      })
    }
    const reference = getSalesOrderReference(order)
    await logActivityInTransaction(tx, {
      userId: null, entityType: 'SALES_ORDER', entityId: order.id, action: 'created', tag: 'sales', level: 'INFO',
      description: `Created sales order ${reference} from a webshop checkout`,
      metadata: { orderNumber: reference, totalBase: Number(order.totalBase), currency: order.currency, source: 'webshop', checkoutId: locked.id },
    })
    if (giftCards.tickedSince.length + giftCards.answeredNoSince.length > 0) {
      await logActivityInTransaction(tx, {
        userId: null, entityType: 'SALES_ORDER', entityId: order.id, action: 'cart_order_gift_card_changed', tag: 'sales', level: 'WARNING',
        description: giftCardChangedSentence(reference, giftCards),
        metadata: { checkoutId: locked.id, orderNumber: reference, tickedSince: giftCards.tickedSince.map((p) => p.sku), answeredNoSince: giftCards.answeredNoSince.map((p) => p.sku) },
      })
    }
    // Only an EORI is accepted unchecked. Sync > Exceptions lists the order until a person has checked the number.
    if (quote.businessIdUnverified) {
      await logActivityInTransaction(tx, {
        userId: null, entityType: 'SALES_ORDER', entityId: order.id, action: 'cart_order_business_id_to_check', tag: 'sales', level: 'WARNING',
        description: `Sales order ${reference} was made with no VAT for an EORI number that could not be checked. The number is to be checked by hand.`,
        metadata: { checkoutId: locked.id, orderNumber: reference, kind: 'eori' },
      })
    }
    // Last, and after the order's lock: a later step captures store credit between the order and its invoice.
    await lockSalesOrder(tx, order.id)
    await queueSalesInvoiceForOrder(order.id, { client: tx as unknown as typeof db, enqueueInTx: true })
    return order
  }, ORDER_TX_OPTIONS)
}

/** The frozen input cannot be read, so no later try can make the order. */
class UnreadableInput extends Error {
  override readonly name = 'UnreadableInput'
}

/** The setting an order's invoice was refused for, as staff are told of it. */
const SETUP_CODES: Record<NonNullable<SalesInvoiceTreatmentRefusedError['missing']>, CheckoutCode> = {
  ioss: 'invoice_vat_account_missing', ddp: 'invoice_vat_account_missing', fee: 'invoice_fee_account_missing', rounding: 'invoice_rounding_account_missing',
  posting_type: 'invoice_tax_type_unproven', connector: 'invoice_connector_unsupported', taxed_fee: 'invoice_fee_taxed_outside_scheme',
}

/** The refusals of the VAT rules that are a setting. */
const RULE_CODES: Record<string, CheckoutCode> = { vat_account_not_configured: 'invoice_vat_account_missing', scheme_misconfigured: 'invoice_rate_scheme_incomplete' }

/** A code for staff, never the error's text: it may name the person. */
function failureCode(error: unknown): CheckoutCode {
  if (error instanceof UnreadableInput) return 'frozen_input_unreadable'
  if (error instanceof RegimeDisagrees) return RULE_CODES[error.code] ?? 'regime_disagrees'
  if (error instanceof CustomerAnonymisedError) return 'customer_erased'
  if (error instanceof SalesInvoiceTreatmentRefusedError && error.missing) return SETUP_CODES[error.missing]
  // Before the reconciliation refusal: all are kinds of it.
  // A card that carries VAT has a code of its own. The order takes which lines are cards from the quote alone, and the quote never taxes one: it is frozen, so no try changes it.
  if (error instanceof SalesInvoiceGiftCardError) return error.blocker === 'taxed' ? 'invoice_gift_card_taxed' : 'invoice_gift_card_account_missing'
  if (error instanceof SalesInvoiceExtraNotMappedError) return error.which === 'shipping' ? 'invoice_shipping_account_missing' : 'invoice_discount_account_missing'
  if (error instanceof SalesInvoiceReverseChargeSwapNotSetError) return 'invoice_reverse_charge_type_missing'
  if (error instanceof RetiredTaxCodeInPayloadError) return 'invoice_tax_code_missing'
  if (error instanceof SalesInvoiceDoesNotReconcileError || error instanceof SalesInvoiceNotQueuedError) return 'invoice_not_queued'
  return 'completion_failed'
}

/** For the log: the error's name and the database's code, which name no person. Not the class's name: a server build may shorten it. */
export function errorKind(error: unknown): string {
  if (!(error instanceof Error)) return typeof error
  const { code, meta } = error as { code?: unknown; meta?: { code?: unknown } }
  const codes = [code, meta?.code].filter((part): part is string => typeof part === 'string' && /^[A-Za-z0-9_]{1,20}$/.test(part))
  return [error.name, ...codes].join(' ')
}

/** Failures that no later try can heal without a person: for staff from the first one. */
const FLAGGED_AT_ONCE: readonly string[] = [
  'frozen_input_unreadable', 'customer_erased', 'regime_disagrees',
  // No try heals a setting that is not there; a stale Xero tax-rate list can heal, so that one is left to the recovery job.
  'invoice_vat_account_missing', 'invoice_fee_account_missing', 'invoice_rounding_account_missing', 'invoice_shipping_account_missing',
  'invoice_discount_account_missing', 'invoice_reverse_charge_type_missing', 'invoice_rate_scheme_incomplete', 'invoice_connector_unsupported',
  'invoice_fee_taxed_outside_scheme', 'invoice_tax_code_missing', 'invoice_gift_card_account_missing',
  'invoice_gift_card_taxed',
] satisfies CheckoutCode[]

/**
 * Counted on the checkout, which stays PAID, to be tried again after the next step of RECOVERY_BACKOFF_MINUTES. At most one failure is counted in
 * each such period: a shopper's repeated calls may try, and do not use up the tries of the job.
 */
async function recordFailure(row: Row, error: unknown, now: Date, claimed: Date | undefined) {
  const code = failureCode(error)
  console.error(`[cart] checkout ${row.id} was not completed: ${code} (${errorKind(error)})`)
  const wait = RECOVERY_BACKOFF_MINUTES[Math.min(row.completeAttempts, RECOVERY_BACKOFF_MINUTES.length - 1)]! * 60_000
  const standing = { id: row.id, status: 'PAID' as const, settledByHandAt: null, ...NOT_HELD }
  const due = { OR: [{ nextAttemptAt: null }, { nextAttemptAt: { lte: now } }, ...(claimed ? [{ nextAttemptAt: claimed }] : [])] }
  const { count } = await db.cartCheckout.updateMany({
    where: { AND: [standing, due] },
    data: {
      completeAttempts: { increment: 1 }, nextAttemptAt: new Date(now.getTime() + wait),
      ...(FLAGGED_AT_ONCE.includes(code) ? flagged(row, code, now) : { lastErrorCode: code, ...(code === row.lastErrorCode ? {} : { attentionToldAt: null }) }),
    },
  })
  // What is not healed without a person is for staff whether or not this try is counted.
  let recorded = count > 0
  if (!recorded && FLAGGED_AT_ONCE.includes(code)) recorded = (await db.cartCheckout.updateMany({ where: standing, data: flagged(row, code, now) })).count > 0
  // Nothing is said of a checkout that was settled or completed meanwhile.
  if (recorded && error instanceof RegimeDisagrees) await recordDisagreement(row.id, error)
}

const DISAGREES_ACTION = 'cart_order_regime_disagrees'

/**
 * Why the rules disagree: the row holds the code alone. Written where code and reason differ from the checkout's latest such entry, so that a new
 * reason is seen and a try that fails as before adds nothing. They name rates and accounts, never a person.
 */
async function recordDisagreement(checkoutId: string, { code, reason }: RegimeDisagrees) {
  const last = await db.activityLog.findFirst({
    where: { entityType: 'SYSTEM', entityId: checkoutId, action: DISAGREES_ACTION }, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], select: { metadata: true },
  })
  const told = last?.metadata as { code?: unknown; reason?: unknown } | null | undefined
  if (told?.code === code && told.reason === reason) return
  await logActivity({
    userId: null, entityType: 'SYSTEM', entityId: checkoutId, action: DISAGREES_ACTION, tag: 'sales', level: 'WARNING',
    description: `Webshop checkout ${checkoutId} is paid and no order was made: ${reason}`,
    metadata: { checkoutId, code, reason },
  })
}

/**
 * The holds end in the transaction that reserves the units, so that no other basket sees them free or counted twice. Where no allocation commits,
 * they are left to lapse.
 */
const releaseHolds = (checkoutId: string) => async (tx: Prisma.TransactionClient) => {
  const holds = await tx.cartStockHold.findMany({ where: { checkoutId }, select: { productId: true } })
  await lockHeldProducts(tx, holds.map((hold) => hold.productId))
  await tx.cartStockHold.deleteMany({ where: { checkoutId } })
}

export async function completeCheckout(checkoutId: string, now: Date, options: CompleteOptions = {}): Promise<CompleteResult> {
  if (!isStorableText(checkoutId)) return refuse('not_found')
  const row = await db.cartCheckout.findUnique({ where: { id: checkoutId } })
  const answer = await settled(db, row)
  if (answer || !row) return answer ?? refuse('not_found')
  if (hasCredit(row)) return refuseCredit(row.id, now)

  let order: Awaited<ReturnType<typeof writeOrder>>
  let iossNumberMissing = false
  try {
    const input = readFrozenInput(row.frozenInput)
    if (!input) throw new UnreadableInput()
    const baseCurrency = await getBaseCurrencyCode()
    const { getNumberingFormats } = await import('@/app/actions/company')
    const numbering = await getNumberingFormats({ internalBypassToken: INTERNAL_ACTION_BYPASS })
    const shop: RegimeShop = { accounts: await readRegimeAccounts(), iossNumber: await readShopIossNumber() }
    iossNumberMissing = shop.iossNumber === null
    // The number is committed first, as for every sales order; a try that fails leaves a gap.
    order = await retryWhenNumberTaken(async () => {
      const orderNumber = await mintCommittedDocumentNumber((run) => db.$transaction(run), 'sales_order', { fallbackPrefix: numbering.so_prefix })
      return writeOrder(row, input, orderNumber, baseCurrency, shop, now, options.provider)
    })
  } catch (error) {
    if (error instanceof Refused) return error.result
    await recordFailure(row, error, now, options.claimed)
    return refuse('failed')
  }

  const reference = getSalesOrderReference(order)
  // The order exists from here on, whatever follows: what fails is seen and tried again by its own means, and does not stop the other step.
  const after = async (step: string, run: () => Promise<unknown>) => {
    try {
      await run()
    } catch (error) {
      console.error(`[cart] checkout ${row.id}: order ${order.id} was made, ${step} failed: ${errorKind(error)}`)
    }
  }
  await after('its allocation', () => allocateNewOrder({ id: order.id, reference }, { internalBypassToken: INTERNAL_ACTION_BYPASS, onReconciledInTx: releaseHolds(row.id) }))
  if (iossNumberMissing) await after('the check of its IOSS number', async () => {
    const stamped = await db.salesOrder.findUnique({ where: { id: order.id }, select: { euVatRegime: true } })
    if (stamped?.euVatRegime === 'IOSS') await warnShopIossNumberMissing(order.id)
  })
  await after('its capture', () => captureCheckoutPayment(row.id, now, options))
  return { ok: true, orderId: order.id, orderNumber: reference, replayed: false }
}
