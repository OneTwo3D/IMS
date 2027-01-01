import type { Prisma } from '@/app/generated/prisma/client'
import { getAccountingSettings, isAccountingSyncTypeEnabledFor } from '@/lib/accounting'
import { storedSchemePostingTypeProblem } from '@/lib/connectors/xero/scheme-posting-check'
import { logActivity } from '@/lib/activity-log'
import { db } from '@/lib/db'
import { resolveEuVatRegime, type EuVatRegimeDecision } from '@/lib/domain/accounting/eu-vat-regime'
import { giftCardSoldAccountProblem } from '@/lib/domain/accounting/gift-card-sold-account'
import { treatmentSetupProblem } from '@/lib/domain/sales/stamped-order-treatment'
import { toDecimal } from '@/lib/domain/math/decimal'
import { cartToQuoteInput, lockCart, readCart, type CartOwner, type CartView } from '../basket/service'
import type { BalanceLedger } from '../providers/balance-ledger'
import { computeQuote } from '../quote/compute-quote'
import { gatherQuoteFacts, type QuoteDeps } from '../quote/gather-facts'
import { giftCardReading } from '../quote/gift-card'
import { quoteHash } from '../quote/quote-hash'
import type { CompleteQuote, Money, Quote, QuoteFacts } from '../quote/types'
import { requireDecimal } from '../quote/money'
import { STOCK_HOLD_MINUTES } from '../settings'
import { availableForBaskets, checkoutInQuestion, endCheckout, heldProducts, LIVE_CHECKOUT_STATUSES, lockHeldProducts, lockLiveCheckouts, shortKits } from './holds'
import { acceptedBusinessId } from '../quote/displayed-subtotal'
import { readRateMappings, regimeAccountsOf } from './regime-facts'
import { regimeAgreesWithQuote, regimeInputFromQuote } from './regime-input'
import { checkoutSupport, frozenInputOf, type CheckoutRefusal, type CheckoutRefusalDetails, type FrozenInput } from './support'

/**
 * STARTING A CHECKOUT (docs/cart-engine.md, "Checkout start and stock holds"): the basket is priced outside any transaction, then one transaction
 * locks the basket's row, the checkouts and the products, looks at the stock and freezes the quote with its holds. A start that answers anything but a
 * checkout writes nothing. It can be repeated: a started checkout of the same basket, version, amount and currency is answered again.
 */

export type StartRefusal = {
  ok: false
  code: CheckoutRefusal | 'not_found' | 'checkout_in_progress' | 'basket_changed' | 'payment_under_review'
  message: string
  details?: CheckoutRefusalDetails | { status: 'PAYMENT_PENDING' | 'PAID'; checkoutId: string } | { currentVersion: number } | { checkoutId: string } // the flagged one
  shortages?: { productId: string; available: string; lineIndexes: number[] }[] // of out_of_stock
}

export type StartedCheckout = { id: string; status: 'STARTED'; cartId: string; cartVersion: number; amountDue: Money; currency: string; holdExpiresAt: string }

export type StartResult =
  | { ok: true; checkout: StartedCheckout; quote: CompleteQuote; resumed: boolean }
  | { ok: false; code: 'total_changed' | 'incomplete'; quote: Quote }
  | StartRefusal

export type StartArgs = {
  cartId: string
  owner: CartOwner
  expectedTotal: Money // what the caller is about to pay: the quote's amountDue
  expectedCurrency: string
  deps: QuoteDeps | (() => Promise<QuoteDeps>) // a maker of them is called only where the basket is priced
  now: Date // the instant of the pricing
  clock?: () => Date // read again under the locks, for the hold's length and for which holds still count
  ledger?: BalanceLedger // without one a quote with credit applied is refused
}

const TX_OPTIONS = { maxWait: 10_000, timeout: 20_000 } as const

const notFound = (): StartRefusal => ({ ok: false, code: 'not_found', message: 'No such basket.' })

/** Money against money: '7.69' is '7.690'. Text that is no plain amount equals nothing. */
const isAmount = (expected: unknown, actual: Prisma.Decimal | Money) => typeof expected === 'string' && /^\d+(\.\d+)?$/.test(expected) && toDecimal(expected).eq(toDecimal(actual))

const reviewRefusal = (checkoutId: string): StartRefusal => ({ ok: false, code: 'payment_under_review', message: 'Your payment is being checked.', details: { checkoutId } })

/** A checkout of the basket with money in question stops every start: the customer must not pay again. */
async function underReview(client: Prisma.TransactionClient, cartId: string): Promise<StartRefusal | null> {
  const checkoutId = await checkoutInQuestion(client, cartId)
  return checkoutId === null ? null : reviewRefusal(checkoutId)
}

type Live = Awaited<ReturnType<typeof lockLiveCheckouts>>

/** The answer the basket's live checkouts give before anything is priced or written; null where the start goes on. */
function standing(live: Live, cart: CartView, args: StartArgs, now: Date): StartResult | null {
  for (const row of live) {
    // Flagged for staff, whatever the flag says: that checkout answers `payment_under_review` to its owner, so a start must not send him to it.
    if (row.needsAttentionAt !== null) return reviewRefusal(row.id)
    if (row.status !== 'STARTED') {
      return {
        ok: false, code: 'checkout_in_progress', message: 'A payment for this basket is under way or made.',
        details: { status: row.status === 'PAID' ? 'PAID' : 'PAYMENT_PENDING', checkoutId: row.id },
      }
    }
    // Not by the hash of the quote: that holds the instant of the pricing.
    if (row.cartVersion !== cart.version || row.holdExpiresAt <= now || row.currency !== args.expectedCurrency || !isAmount(args.expectedTotal, row.amountDue)) continue
    const frozen = row.frozenQuote as unknown as CompleteQuote
    return {
      ok: true, resumed: true, quote: frozen,
      checkout: { id: row.id, status: 'STARTED', cartId: cart.id, cartVersion: row.cartVersion, amountDue: frozen.amountDue, currency: row.currency, holdExpiresAt: row.holdExpiresAt.toISOString() },
    }
  }
  return null
}

const START_REFUSED_ACTION = 'cart_checkout_not_started_vat'
const START_REFUSAL_SAID_AGAIN_AFTER_MS = 24 * 60 * 60_000
/** Refusals where the same rates are right for one country and wrong for another. */
const BY_DESTINATION: readonly string[] = ['rate_country_mismatch', 'rate_scheme_mismatch', 'domestic_rate_abroad', 'scheme_rate_outside_destination', 'tax_without_scheme_rate']

const GIFT_CARD_SETUP_CODE = 'invoice_setup_gift_card'

/**
 * What staff have to put right, without anything of one basket's: the code, the scheme, the tax rates and, where it matters, the country. Never the
 * reason's text, which holds the basket's tax amount.
 */
function refusalKey(code: string, quote: CompleteQuote): string {
  // The gift card account is one setting: neither the country nor the basket's rates make it another cause.
  if (code === GIFT_CARD_SETUP_CODE) return `cart-vat:${code}`
  const { scheme, destination } = quote.treatment!
  const rates = [...new Set(quote.totals.taxByRate.map((entry) => entry.taxRateId ?? 'none'))].sort()
  return ['cart-vat', code, scheme, BY_DESTINATION.includes(code) ? destination : '', rates.join(',')].join(':')
}

/**
 * For staff: why baskets are turned away. One entry a day for each cause (`refusalKey`), however many baskets meet it; it names rates and accounts,
 * never a person. An amount in its text is that of the basket that met it first. A failure to write it does not change the answer to the shopper.
 */
async function recordStartRefusal(quote: CompleteQuote, code: string, reason: string): Promise<void> {
  try {
    const key = refusalKey(code, quote)
    const since = new Date(Date.now() - START_REFUSAL_SAID_AGAIN_AFTER_MS)
    const told = await db.activityLog.findFirst({
      where: { entityType: 'SYSTEM', entityId: key, action: START_REFUSED_ACTION, createdAt: { gte: since } }, select: { id: true },
    })
    if (told) return
    await logActivity({
      userId: null, entityType: 'SYSTEM', entityId: key, action: START_REFUSED_ACTION, tag: 'sales', level: 'WARNING',
      description: `The webshop does not start checkouts that the VAT rules or the invoice settings do not allow: ${reason}`,
      metadata: { scheme: quote.treatment!.scheme, code, reason },
    })
  } catch (error) {
    console.error(`[cart] a refused start could not be written to the activity log (${error instanceof Error ? error.name : typeof error})`)
  }
}

/**
 * What the order's invoice will need, asked before anything is paid, by the same check the invoice itself is held to: the rounding account, which every order
 * needs because its invoice has to total what was paid, the gift card liability account where the basket holds a card, and for a treated invoice the
 * other accounts and, for a scheme, the posting type. Nothing is asked
 * where no sales invoice would be queued, and a plain sale asks for nothing on a connector other than Xero, whose setting the rounding account is.
 */
async function invoiceSetup(priced: CompleteQuote, decision: Extract<EuVatRegimeDecision, { kind: 'SCHEME' | 'SKIP' }>, settings: Awaited<ReturnType<typeof getAccountingSettings>>) {
  const scheme = decision.kind === 'SCHEME' ? decision.regime : null
  const retyped = scheme !== null || (decision.kind === 'SKIP' && decision.vatExemptB2b)
  const markedFees = priced.fees.length > 0
  if (!settings.syncEnabled || !settings.connector || !(await isAccountingSyncTypeEnabledFor(settings.connector, 'SALES_INVOICE'))) return null
  // By the function the invoice queue asks, and on any connector, as there: a paid card with no account to go to makes no order.
  const card = priced.lines.some((line) => line.voucher) ? giftCardSoldAccountProblem(settings) : null
  if (card) return { missing: 'gift_card' as const, reason: card }
  if (!retyped && !markedFees && settings.connector !== 'xero') return null
  return treatmentSetupProblem({
    connector: settings.connector, scheme, markedFees, taxedFee: scheme === null && priced.fees.some((fee) => !requireDecimal(fee.tax!).isZero()), rounding: true,
    accounts: { ioss: settings.euVatIossAccount || null, ddp: settings.euVatDdpAccount || null, fee: settings.euFeeAccount || null, rounding: settings.roundingDifferenceAccount || null },
    postingTypeProblem: decision.kind === 'SCHEME' ? await storedSchemePostingTypeProblem(decision.schemePostingTaxType, new Date()) : null,
  })
}

/**
 * The order's VAT decision, asked now of what would be frozen: a scheme the VAT rules would not answer at completion is refused before anything is
 * paid. No checkout is written; staff find the reason in the activity log.
 */
async function schemeSupport(priced: CompleteQuote, input: FrozenInput): Promise<StartRefusal | null> {
  const treatment = priced.treatment! // a complete quote has one
  const [rates, settings] = await Promise.all([readRateMappings(db, priced), getAccountingSettings()])
  const decision = resolveEuVatRegime(regimeInputFromQuote({ quote: priced, input, rates, accounts: regimeAccountsOf(settings) }))
  const agreement = regimeAgreesWithQuote(decision, priced, rates)
  // The agreement check answers a refusal of the VAT rules, so an agreed one is a scheme or a skip.
  const problem = agreement.ok ? await invoiceSetup(priced, decision as Extract<EuVatRegimeDecision, { kind: 'SCHEME' | 'SKIP' }>, settings) : null
  if (agreement.ok && !problem) return null
  const { code, reason } = agreement.ok
    ? { code: `invoice_setup_${problem!.missing ?? 'other'}`, reason: problem!.reason }
    // A VAT account that is not set is a refusal of the VAT rules here: it is named as the invoice setting it is.
    : { code: agreement.code === 'vat_account_not_configured' ? `invoice_setup_${treatment.scheme === 'eu_ddp' ? 'ddp' : 'ioss'}` : agreement.code, reason: agreement.reason }
  console.warn(`[cart] a checkout was not started: ${agreement.ok ? 'its invoice could not be built' : 'the VAT rules do not agree with its quote'} (${code})`)
  await recordStartRefusal(priced, code, reason)
  return {
    ok: false, code: code === GIFT_CARD_SETUP_CODE ? 'gift_card_unavailable' : 'cross_border_not_supported',
    // A card that cannot be sold is named, so that the rest of the basket can be bought without it. A domestic basket is otherwise stopped by how
    // its rate is set up, which the shopper is told nothing about.
    message: code === GIFT_CARD_SETUP_CODE ? 'Gift cards cannot be bought at the moment. Take the gift card out of the basket to buy the rest.'
      : treatment.scheme === 'domestic' ? 'This basket cannot be checked out at the moment.' : 'Baskets for this destination and delivery terms cannot be checked out at the moment.',
    details: { scheme: treatment.scheme, deliveryTerms: treatment.deliveryTerms },
  }
}

const UNSETTLED_CARD_ACTION = 'cart_checkout_not_started_gift_card'
const UNSETTLED_CARD_SENTENCES = {
  unmarked: 'is a virtual product in the ZERO tax category and nobody has said whether it is a gift card. Answer the Gift card box on the product (for "not a gift card": tick it, untick it, save)',
  tax_category: 'is marked as a gift card and is not in the ZERO tax category, so VAT would be charged on it. Set its tax category to ZERO, or untick the Gift card box',
} as const

/**
 * A LINE IS NOT SOLD WHILE WHAT IT IS CANNOT BE SAID (`giftCardReading`, quote/gift-card.ts): the order would book it from the same mark, as a
 * card or as a sale. Nothing is written to pay for. Staff are told once a day for each product.
 */
async function unsettledGiftCards(facts: QuoteFacts, priced: CompleteQuote): Promise<StartRefusal | null> {
  const products = new Map((facts.products ?? []).map((product) => [product.productId, product]))
  const found = priced.lines.flatMap((line) => {
    const product = products.get(line.productId)
    const why = product ? giftCardReading(product).unsettled : null
    return why ? [{ productId: line.productId, sku: line.sku, why }] : []
  })
  if (found.length === 0) return null
  for (const { productId, sku, why } of found) {
    try {
      const since = new Date(Date.now() - START_REFUSAL_SAID_AGAIN_AFTER_MS)
      if (await db.activityLog.findFirst({ where: { entityType: 'PRODUCT', entityId: productId, action: UNSETTLED_CARD_ACTION, createdAt: { gte: since } }, select: { id: true } })) continue
      await logActivity({
        userId: null, entityType: 'PRODUCT', entityId: productId, action: UNSETTLED_CARD_ACTION, tag: 'sales', level: 'WARNING',
        description: `The webshop does not sell ${sku}: it ${UNSETTLED_CARD_SENTENCES[why]}.`,
        metadata: { sku, why },
      })
    } catch (error) {
      console.error(`[cart] a refused start could not be written to the activity log (${error instanceof Error ? error.name : typeof error})`)
    }
  }
  return {
    ok: false, code: 'gift_card_unavailable',
    message: 'A gift card or download in this basket cannot be bought at the moment. Take it out of the basket to buy the rest.',
    details: { scheme: priced.treatment?.scheme ?? null, deliveryTerms: priced.treatment?.deliveryTerms ?? null },
  }
}

/** The identifier the check accepted, where the quote rests on one: it is kept with the frozen input. */
function acceptedOf(facts: QuoteFacts, priced: CompleteQuote): FrozenInput['businessId'] | null {
  const accepted = priced.treatment?.vatRemoved ? acceptedBusinessId(facts) : null
  return accepted ? { kind: accepted.kind, value: accepted.value } : null
}

/** The basket's live checkouts as they are committed, without a lock. */
const liveOf = (cartId: string) => db.cartCheckout.findMany({ where: { cartId, status: { in: [...LIVE_CHECKOUT_STATUSES] } } })

/** One go. A number: the basket's version moved while it was priced, and nothing was written. */
async function attempt(args: StartArgs): Promise<StartResult | number> {
  const read = await readCart(args.cartId, args.owner, args.now)
  if (!read.ok || read.value.status !== 'ACTIVE') return notFound()
  const cart = read.value
  const clock = args.clock ?? (() => new Date())
  const before = (await underReview(db, cart.id)) ?? standing(await liveOf(cart.id), cart, args, args.now)
  if (before) return before

  const asked = cartToQuoteInput(cart, args.now)
  const facts = await gatherQuoteFacts(asked, typeof args.deps === 'function' ? await args.deps() : args.deps)
  const priced = computeQuote(asked, facts)
  // Of two starts at once, the other may have committed while this one was priced (its provider failed here, or answered another price).
  // The basket is read again: while it was priced it may have become someone else's, or have gone.
  const unlessStarted = async (refusal: StartResult) => {
    const again = await readCart(cart.id, args.owner, args.now)
    return again.ok ? (await underReview(db, cart.id)) ?? standing(await liveOf(cart.id), again.value, args, clock()) ?? refusal : notFound()
  }
  if (priced.status !== 'complete') return unlessStarted({ ok: false, code: 'incomplete', quote: priced })
  if (priced.currency !== args.expectedCurrency || !isAmount(args.expectedTotal, priced.amountDue)) return unlessStarted({ ok: false, code: 'total_changed', quote: priced })
  const supported = checkoutSupport(priced, cart, args.ledger)
  if (!supported.ok) return supported
  const unsettled = await unsettledGiftCards(facts, priced)
  if (unsettled) return unlessStarted(unsettled)
  const accepted = acceptedOf(facts, priced)
  const disagreement = await schemeSupport(priced, frozenInputOf(cart, args.now, accepted))
  if (disagreement) return unlessStarted(disagreement)

  // Read committed, the default: each read after a lock sees what the holder of the lock committed.
  return db.$transaction(async (tx): Promise<StartResult | number> => {
    const locked = await lockCart(tx, cart.id, args.owner, args.now)
    if (!locked || locked.status !== 'ACTIVE') return notFound()
    if (locked.version !== cart.version) return locked.version
    const live = await lockLiveCheckouts(tx, cart.id)
    const already = (await underReview(tx, cart.id)) ?? standing(live, locked, args, clock()) // of two starts at once, the second finds the first's
    if (already) return already
    // Again, on the row as it is now: an erasure changes a basket without a new version.
    const still = checkoutSupport(priced, locked, args.ledger)
    if (!still.ok) return still

    const old = live[0] // a STARTED one of another total, version or hold: at most one, and ended only if this start succeeds
    // A virtual line holds nothing, in any basket.
    const virtual = new Set(priced.lines.filter((line) => line.virtual === true).map((line) => line.productId))
    const needed = await heldProducts(tx, locked.lines, virtual)
    if (!needed.ok) {
      return { ok: false, code: 'kit_not_usable', message: 'A kit of this basket cannot be put together at the moment.', details: { lineIndexes: needed.lineIndexes } }
    }
    const held = needed.products
    await lockHeldProducts(tx, held.map((product) => product.productId))
    const now = clock() // after the last lock: waiting for them takes time
    const available = await availableForBaskets(tx, held.map((product) => product.productId), now, old?.id)
    const shortages = held
      .filter((product) => product.unmarkedLineIndexes.length > 0 && product.quantity.gt(available.get(product.productId)!))
      .map((product) => ({ productId: product.productId, available: available.get(product.productId)!.toFixed(), lineIndexes: product.unmarkedLineIndexes }))
    // Every shortage at once: a part's and a kit's. A kit that is its own only component is named already.
    const named = new Set(shortages.map((shortage) => shortage.productId))
    shortages.push(...(await shortKits(tx, locked.lines, virtual, held, now, old?.id)).filter((kit) => !named.has(kit.productId)))
    if (shortages.length > 0) return { ok: false, code: 'out_of_stock', message: 'There is not enough stock for this basket.', shortages }

    if (old) await endCheckout(tx, old.id, ['STARTED'], old.holdExpiresAt <= now ? 'EXPIRED' : 'CANCELLED')
    const holdExpiresAt = new Date(now.getTime() + STOCK_HOLD_MINUTES * 60_000)
    const row = await tx.cartCheckout.create({
      data: {
        cartId: cart.id, cartVersion: locked.version, status: 'STARTED',
        frozenInput: frozenInputOf(locked, args.now, accepted), frozenQuote: priced as unknown as Prisma.InputJsonValue, quoteHash: quoteHash(priced),
        amountDue: priced.amountDue, currency: priced.currency, holdExpiresAt,
        holds: { create: held.map(({ productId, quantity }) => ({ productId, quantity, expiresAt: holdExpiresAt })) },
      },
      select: { id: true },
    })
    return {
      ok: true, resumed: false, quote: priced,
      checkout: { id: row.id, status: 'STARTED', cartId: cart.id, cartVersion: locked.version, amountDue: priced.amountDue, currency: priced.currency, holdExpiresAt: holdExpiresAt.toISOString() },
    }
  }, TX_OPTIONS)
}

export async function startCheckout(args: StartArgs): Promise<StartResult> {
  const first = await attempt(args)
  if (typeof first !== 'number') return first
  const second = await attempt(args)
  if (typeof second !== 'number') return second
  return { ok: false, code: 'basket_changed', message: 'The basket changed while it was being priced.', details: { currentVersion: second } }
}
