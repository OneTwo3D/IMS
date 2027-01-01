import { readInstanceIdentity } from '@/lib/ops/instance-identity'
import type { Money } from '../quote/types'

/**
 * WHERE STORE CREDIT AND GIFT CARD BALANCES ARE TAKEN FROM WHEN A CHECKOUT IS PAID. There is no live ledger: the shop's balances are read only.
 * The one here is for tests and keeps nothing beyond the process.
 */
export interface BalanceLedger {
  /** `index`: the code's position in the basket, as on the quote's `credit.applied`. */
  reserve(args: { index: number; amount: Money; checkoutId: string }): Promise<{ ok: boolean }>
  capture(checkoutId: string): Promise<void>
  release(checkoutId: string): Promise<void>
}

/** In memory. It moves no money, so it works only where the instance is declared, known and not production: it would give goods away otherwise. */
export function testBalanceLedger(env: Record<string, string | undefined> = process.env): BalanceLedger {
  const { declaredRole, isProduction } = readInstanceIdentity(env)
  if (declaredRole === null || declaredRole === 'production' || isProduction) {
    throw new Error('The test balance ledger is only for a declared non-production instance')
  }
  const reserved = new Map<string, Map<number, Money>>()
  const captured = new Set<string>()
  return {
    reserve: async ({ index, amount, checkoutId }) => {
      reserved.set(checkoutId, (reserved.get(checkoutId) ?? new Map<number, Money>()).set(index, amount))
      return { ok: true }
    },
    capture: async (checkoutId) => { captured.add(checkoutId) },
    release: async (checkoutId) => { if (!captured.has(checkoutId)) reserved.delete(checkoutId) },
  }
}
