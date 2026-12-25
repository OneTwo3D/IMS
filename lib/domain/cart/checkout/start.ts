import type { Prisma } from '@/app/generated/prisma/client'
import { db } from '@/lib/db'
import { toDecimal } from '@/lib/domain/math/decimal'
import { cartToQuoteInput, lockCart, readCart, type CartOwner, type CartView } from '../basket/service'
import type { BalanceLedger } from '../providers/balance-ledger'
import { quote, type QuoteDeps } from '../quote/gather-facts'
import { quoteHash } from '../quote/quote-hash'
import type { CompleteQuote, Money, Quote } from '../quote/types'
import { STOCK_HOLD_MINUTES } from '../settings'
import { availableForBaskets, endCheckout, heldProducts, LIVE_CHECKOUT_STATUSES, lockHeldProducts, lockLiveCheckouts } from './holds'
import { checkoutSupport, frozenInputOf, type CheckoutRefusal, type CheckoutRefusalDetails } from './support'

/**
 * STARTING A CHECKOUT (docs/cart-engine.md, "Checkout start and stock holds"): the basket is priced outside any transaction, then one transaction
 * locks the basket's row, the checkouts and the products, looks at the stock and freezes the quote with its holds. A start that answers anything but a
 * checkout writes nothing. It can be repeated: a started checkout of the same basket, version, amount and currency is answered again.
 */

export type StartRefusal = {
  ok: false
  code: CheckoutRefusal | 'not_found' | 'checkout_in_progress' | 'basket_changed'
  message: string
  details?: CheckoutRefusalDetails | { status: 'PAYMENT_PENDING' | 'PAID' } | { currentVersion: number }
  shortages?: { productId: string; available: string; lineIndexes: number[] }[] // of out_of_stock
}

export type StartResult =
  | { ok: true; checkout: { id: string; status: 'STARTED'; amountDue: Money; currency: string; holdExpiresAt: string }; quote: CompleteQuote; resumed: boolean }
  | { ok: false; code: 'total_changed' | 'incomplete'; quote: Quote }
  | StartRefusal

export type StartArgs = {
  cartId: string
  owner: CartOwner
  expectedTotal: Money // what the caller is about to pay: the quote's amountDue
  expectedCurrency: string
  deps: QuoteDeps | (() => Promise<QuoteDeps>) // a maker of them is called only where the basket is priced
  now: Date
  ledger?: BalanceLedger // without one a quote with credit applied is refused
}

const TX_OPTIONS = { maxWait: 10_000, timeout: 20_000 } as const

const notFound = (): StartRefusal => ({ ok: false, code: 'not_found', message: 'No such basket.' })

/** Money against money: '7.69' is '7.690'. Text that is no plain amount equals nothing. */
const isAmount = (expected: unknown, actual: Prisma.Decimal | Money) => typeof expected === 'string' && /^\d+(\.\d+)?$/.test(expected) && toDecimal(expected).eq(toDecimal(actual))

type Live = Awaited<ReturnType<typeof lockLiveCheckouts>>

/** The answer the basket's live checkouts give before anything is priced or written; null where the start goes on. */
function standing(live: Live, cart: CartView, args: StartArgs): StartResult | null {
  for (const row of live) {
    if (row.status !== 'STARTED') {
      return {
        ok: false, code: 'checkout_in_progress', message: 'A payment for this basket is under way or made.',
        details: { status: row.status === 'PAID' ? 'PAID' : 'PAYMENT_PENDING' },
      }
    }
    // Not by the hash of the quote: that holds the instant of the pricing.
    if (row.cartVersion !== cart.version || row.holdExpiresAt <= args.now || row.currency !== args.expectedCurrency || !isAmount(args.expectedTotal, row.amountDue)) continue
    const frozen = row.frozenQuote as unknown as CompleteQuote
    return {
      ok: true, resumed: true, quote: frozen,
      checkout: { id: row.id, status: 'STARTED', amountDue: frozen.amountDue, currency: row.currency, holdExpiresAt: row.holdExpiresAt.toISOString() },
    }
  }
  return null
}

/** One go. A number: the basket's version moved while it was priced, and nothing was written. */
async function attempt(args: StartArgs): Promise<StartResult | number> {
  const read = await readCart(args.cartId, args.owner, args.now)
  if (!read.ok || read.value.status !== 'ACTIVE') return notFound()
  const cart = read.value
  const before = standing(await db.cartCheckout.findMany({ where: { cartId: cart.id, status: { in: [...LIVE_CHECKOUT_STATUSES] } } }), cart, args)
  if (before) return before

  const priced = await quote(cartToQuoteInput(cart, args.now), typeof args.deps === 'function' ? await args.deps() : args.deps)
  if (priced.status !== 'complete') return { ok: false, code: 'incomplete', quote: priced }
  if (priced.currency !== args.expectedCurrency || !isAmount(args.expectedTotal, priced.amountDue)) return { ok: false, code: 'total_changed', quote: priced }
  const supported = checkoutSupport(priced, cart, args.ledger)
  if (!supported.ok) return supported

  // Read committed, the default: each read after a lock sees what the holder of the lock committed.
  return db.$transaction(async (tx): Promise<StartResult | number> => {
    const locked = await lockCart(tx, cart.id, args.owner, args.now)
    if (!locked || locked.status !== 'ACTIVE') return notFound()
    if (locked.version !== cart.version) return locked.version
    const live = await lockLiveCheckouts(tx, cart.id)
    const already = standing(live, locked, args) // of two starts at once, the second finds the first's
    if (already) return already
    // Again, on the row as it is now: an erasure changes a basket without a new version.
    const still = checkoutSupport(priced, locked, args.ledger)
    if (!still.ok) return still

    const old = live[0] // a STARTED one of another total, version or hold: at most one, and ended only if this start succeeds
    // Nothing is shipped: a basket of virtual goods only holds no stock.
    const held = priced.shipping === null ? [] : await heldProducts(tx, locked.lines)
    await lockHeldProducts(tx, held.map((product) => product.productId))
    const available = await availableForBaskets(tx, held.map((product) => product.productId), args.now, old?.id)
    const shortages = held
      .filter((product) => !product.oversellAllowed && product.quantity.gt(available.get(product.productId)!))
      .map((product) => ({ productId: product.productId, available: available.get(product.productId)!.toFixed(), lineIndexes: product.lineIndexes }))
    if (shortages.length > 0) return { ok: false, code: 'out_of_stock', message: 'There is not enough stock for this basket.', shortages }

    if (old) await endCheckout(tx, old.id, ['STARTED'], old.holdExpiresAt <= args.now ? 'EXPIRED' : 'CANCELLED')
    const holdExpiresAt = new Date(args.now.getTime() + STOCK_HOLD_MINUTES * 60_000)
    const row = await tx.cartCheckout.create({
      data: {
        cartId: cart.id, cartVersion: locked.version, status: 'STARTED',
        frozenInput: frozenInputOf(locked, args.now), frozenQuote: priced as unknown as Prisma.InputJsonValue, quoteHash: quoteHash(priced),
        amountDue: priced.amountDue, currency: priced.currency, holdExpiresAt,
        holds: { create: held.map(({ productId, quantity }) => ({ productId, quantity, expiresAt: holdExpiresAt })) },
      },
      select: { id: true },
    })
    return {
      ok: true, resumed: false, quote: priced,
      checkout: { id: row.id, status: 'STARTED', amountDue: priced.amountDue, currency: priced.currency, holdExpiresAt: holdExpiresAt.toISOString() },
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
