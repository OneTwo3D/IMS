import { Prisma } from '@/app/generated/prisma/client'
import { toDecimal, type DecimalInput } from '@/lib/domain/math/decimal'
import type { ExactAmount, Money } from './types'

const rounded = (value: DecimalInput, mode: typeof Prisma.Decimal.ROUND_HALF_UP | typeof Prisma.Decimal.ROUND_HALF_DOWN): Money => toDecimal(value).toDecimalPlaces(2, mode).toFixed(2)

/** Two decimals, an exact half away from zero. */
export function toMoney(value: DecimalInput): Money {
  return rounded(value, Prisma.Decimal.ROUND_HALF_UP)
}

/** Two decimals, an exact half toward zero. For percent coupons only. */
export function toMoneyHalfDown(value: DecimalInput): Money {
  return rounded(value, Prisma.Decimal.ROUND_HALF_DOWN)
}

/** At least two decimals, never rounded. */
export function toExact(value: DecimalInput): ExactAmount {
  const decimal = toDecimal(value)
  return decimal.decimalPlaces() < 2 ? decimal.toFixed(2) : decimal.toFixed()
}

const sum = (values: string[]) => values.reduce((total, value) => total.add(toDecimal(value)), toDecimal(0))

export function sumMoney(values: Money[]): Money {
  return toMoney(sum(values))
}

export function sumExact(values: ExactAmount[]): ExactAmount {
  return toExact(sum(values))
}
