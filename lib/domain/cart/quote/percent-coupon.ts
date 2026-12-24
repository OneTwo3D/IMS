import { Prisma } from '@/app/generated/prisma/client'
import { toDecimal } from '@/lib/domain/math/decimal'
import { requireDecimal } from './money'
import type { ExactAmount, Money } from './types'

/**
 * How the shop rounds a percent coupon and shares it over the lines: WC_Discounts::apply_coupon_percent and apply_coupon_remainder
 * (WooCommerce includes/class-wc-discounts.php, lines 362-417 and 564-592; WC_DISCOUNT_ROUNDING_MODE is half down on the shop). Pure.
 * Used by the cart-coupon discount rules, and by percent coupons.
 *
 * In whole pennies: each line gets its amount (rounded half up to the penny) times the rate, rounded down, at most what earlier coupons left of
 * it. The coupon's total is the sum of the line amounts times the rate, rounded half DOWN. The pennies still missing go out one at a time, at
 * most one for each unit, starting with the line with the dearest unit. A line with nothing left takes no part. PHP computes with binary floats,
 * so a value that is a whole or a half penny there could differ by a penny from these exact decimals.
 */

export type CouponLine = {
  amount: ExactAmount // the line's price before coupons (unit price x quantity)
  quantity: number
  taken: Money // what earlier coupons took off this line
}

const pennies = (amount: string, mode: typeof Prisma.Decimal.ROUND_HALF_UP | typeof Prisma.Decimal.ROUND_FLOOR) =>
  requireDecimal(amount).mul(100).toDecimalPlaces(0, mode)

/** The rate is `part / of`, so that it is divided once: { part: '10', of: '100' } for 10%. Returns each line's share, in the order given. */
export function sharePercentCoupon(lines: CouponLine[], rate: { part: string; of: string }): Money[] {
  const part = requireDecimal(rate.part)
  const of = requireDecimal(rate.of)
  const work = lines.map((line, index) => {
    const price = pennies(line.amount, Prisma.Decimal.ROUND_HALF_UP)
    const left = price.sub(pennies(line.taken, Prisma.Decimal.ROUND_HALF_UP))
    return { index, price, left, quantity: line.quantity, amount: requireDecimal(line.amount), share: toDecimal(0) }
  })
  const open = work.filter((line) => line.left.gt(0))

  let sum = toDecimal(0)
  let shared = toDecimal(0)
  for (const line of open) {
    const share = line.price.mul(part).div(of).toDecimalPlaces(0, Prisma.Decimal.ROUND_FLOOR)
    line.share = share.gt(line.left) ? line.left : share
    sum = sum.add(line.price)
    shared = shared.add(line.share)
  }

  let missing = sum.mul(part).div(of).toDecimalPlaces(0, Prisma.Decimal.ROUND_HALF_DOWN).sub(shared)
  const dearestUnitFirst = [...open].sort((a, b) => b.amount.mul(a.quantity).comparedTo(a.amount.mul(b.quantity)))
  for (const line of dearestUnitFirst) {
    for (let unit = 0; unit < line.quantity && missing.gt(0) && line.left.gt(line.share); unit++) {
      line.share = line.share.add(1)
      missing = missing.sub(1)
    }
  }
  return work.map((line) => line.share.div(100).toFixed(2))
}
