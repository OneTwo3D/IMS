import { readWooCoupons } from '@/lib/connectors/woocommerce/cart-reference'
import type { WooGetPort } from '@/lib/reconciliation-pack/woo-source'
import { toMoney } from '../quote/money'
import type { BalanceFact, BalanceProvider } from './types'

/**
 * Store-credit balances: on this shop a Smart Coupons coupon (`smart_coupon`) whose amount is what is left of it. The amount is GBP, unless the
 * coupon holds its own value for the quote currency. Read when asked, never stored; a read that fails or an amount that cannot be read is a
 * failure, never a balance of zero. A code that is not store credit has no entry.
 */

const CURRENCY_META = '_coupon_currency_data'
const AMOUNT_RE = /^\d+(\.\d+)?$/

type Obj = Record<string, unknown>
const isObject = (value: unknown): value is Obj => value !== null && typeof value === 'object' && !Array.isArray(value)

const failure = (code: 'woo_unreachable' | 'woo_unreadable') => ({ ok: false, reason: 'error', code }) as const

const empty = (value: unknown) => value === undefined || value === null || value === '' || (Array.isArray(value) && value.length === 0)

/** The coupon's own amount for the currency: null where it holds none, `malformed` where its currency data cannot be read. */
function ownAmount(coupon: Obj, currency: string): { amount: unknown } | null | 'malformed' {
  if (!Array.isArray(coupon.meta_data)) return 'malformed'
  const meta = coupon.meta_data.find((entry) => isObject(entry) && entry.key === CURRENCY_META) as Obj | undefined
  const value = meta?.value
  if (empty(value)) return null
  if (!isObject(value)) return 'malformed'
  const entry = value[currency]
  if (entry === undefined) return null
  if (!isObject(entry)) return 'malformed'
  // At amount level only nothing stored is "none": an empty list there is not an amount and is refused by the caller.
  const amount = entry.coupon_amount
  return amount === undefined || amount === null || amount === '' ? null : { amount }
}

export function wooBalanceProvider(port: WooGetPort): BalanceProvider {
  return {
    balances: async (codes, currency) => {
      const read = await readWooCoupons(port, codes)
      if (!read.ok) return failure(read.reason.startsWith('unreachable') ? 'woo_unreachable' : 'woo_unreadable')
      const balances: BalanceFact[] = []
      for (const [index, coupon] of read.value.entries()) {
        if (!isObject(coupon) || coupon.discount_type !== 'smart_coupon') continue
        const own = currency === 'GBP' ? null : ownAmount(coupon, currency)
        if (own === 'malformed') return failure('woo_unreadable')
        const amount = own ? own.amount : coupon.amount
        if (typeof amount !== 'string' || !AMOUNT_RE.test(amount)) return failure('woo_unreadable')
        balances.push({ index, balance: toMoney(amount), currency: own ? currency : 'GBP' })
      }
      return { ok: true, value: balances }
    },
  }
}
