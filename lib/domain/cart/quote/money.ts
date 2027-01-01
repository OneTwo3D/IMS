import { Prisma } from '@/app/generated/prisma/client'
import { toDecimal, type Decimal, type DecimalInput } from '@/lib/domain/math/decimal'
import type { ExactAmount, Money } from './types'

type Amount = NonNullable<DecimalInput>

/** A missing amount must never become zero, so blank text and no value throw. Text that is not a number throws in toDecimal. */
export function requireDecimal(value: Amount): Decimal {
  if (value == null || (typeof value === 'string' && !value.trim())) throw new TypeError('Missing amount')
  return toDecimal(value)
}

const rounded = (value: Amount, mode: typeof Prisma.Decimal.ROUND_HALF_UP | typeof Prisma.Decimal.ROUND_HALF_DOWN): Money => requireDecimal(value).toDecimalPlaces(2, mode).toFixed(2)

/** Two decimals, an exact half away from zero. */
export function toMoney(value: Amount): Money {
  return rounded(value, Prisma.Decimal.ROUND_HALF_UP)
}

/** Two decimals, an exact half toward zero. For percent coupons only. */
export function toMoneyHalfDown(value: Amount): Money {
  return rounded(value, Prisma.Decimal.ROUND_HALF_DOWN)
}

/** At least two decimals, not rounded to any number of places. */
export function toExact(value: Amount): ExactAmount {
  const decimal = requireDecimal(value)
  return decimal.decimalPlaces() < 2 ? decimal.toFixed(2) : decimal.toFixed()
}

const sum = (values: string[]) => values.reduce((total, value) => total.add(requireDecimal(value)), toDecimal(0))

export function sumMoney(values: Money[]): Money {
  return toMoney(sum(values))
}

/** Not rounded to any number of places; the decimal library keeps 20 significant digits and rounds beyond that. */
export function sumExact(values: ExactAmount[]): ExactAmount {
  return toExact(sum(values))
}
