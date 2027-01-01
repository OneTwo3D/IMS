import type { WcAddress } from '@/lib/connectors/woocommerce/sync/types'
import { toDecimal } from '@/lib/domain/math/decimal'
import { requireDecimal, toMoney } from '../quote/money'
import type { ExactAmount, Money, QuoteAddress } from '../quote/types'
import type { FrozenInput } from './support'

/** What the order of a checkout and its VAT decision both make of the frozen input and quote. Pure. */

/**
 * `values` in whole pennies that add up to `total`: each rounded half up, then single pennies to (or from) the ones whose rounding lost (or gained)
 * the most, the earlier first among equals.
 */
export function toPennies(values: ExactAmount[], total: Money): Money[] {
  const exact = values.map((value) => requireDecimal(value))
  const rounded = values.map((value) => requireDecimal(toMoney(value)))
  let missing = requireDecimal(total).sub(rounded.reduce((sum, value) => sum.add(value), toDecimal(0))).mul(100).toNumber()
  const sign = missing < 0 ? -1 : 1
  const order = exact.map((_, i) => i).sort((a, b) => exact[b]!.sub(rounded[b]!).comparedTo(exact[a]!.sub(rounded[a]!)) * sign || a - b)
  for (let i = 0; missing !== 0 && order.length > 0; i++, missing -= sign) {
    const at = order[i % order.length]!
    rounded[at] = rounded[at]!.add(toDecimal(sign).div(100))
  }
  return rounded.map((value) => value.toFixed(2))
}

/** The addresses and names of a shop order's payload, so that they are read and stored as the import's are. No address is invented. */
export function checkoutParties(input: FrozenInput): { customerName: string; billing: WcAddress; shipping: WcAddress; hasBilling: boolean; hasShipping: boolean } {
  const name = (input.contact.name ?? '').trim()
  const space = name.lastIndexOf(' ')
  const [first, last] = space < 0 ? [name, ''] : [name.slice(0, space).trim(), name.slice(space + 1)]
  const address = (from: QuoteAddress | null): WcAddress => ({
    first_name: first, last_name: last, company: from?.company ?? '', address_1: from?.line1 ?? '', address_2: from?.line2 ?? '',
    city: from?.city ?? '', state: from?.state ?? '', postcode: from?.postcode ?? '', country: from?.country ?? '',
    phone: input.contact.phone ?? '', email: input.contact.email ?? '',
  })
  const billing = input.billTo ?? input.shipTo
  const shipping = input.shipTo ?? input.billTo
  return { customerName: name, billing: address(billing), shipping: address(shipping), hasBilling: billing !== null, hasShipping: shipping !== null }
}
