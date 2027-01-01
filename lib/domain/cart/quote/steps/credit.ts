import { toDecimal } from '@/lib/domain/math/decimal'
import type { BalanceFact } from '../../providers/types'
import { requireDecimal, sumMoney, toMoney } from '../money'
import { providerFailure } from '../provider-failure'
import { toQuoteCurrency, usableRate } from '../shop-rate'
import type { Money, QuoteFacts, QuoteInput, QuoteState, QuoteStep, QuoteTraceEntry } from '../types'

/**
 * Step 9: store credit, as payment. It takes nothing off the total or the VAT; it lowers the amount due.
 *
 * The credits are the accepted codes whose coupon is store credit, used in the order of the codes, each up to what is left of the grand total. A
 * balance in the base currency is converted like a price (rate and surcharge), half up; one already in the quote currency is taken as it is. A balance
 * that is needed and cannot be had or read is `balance_unavailable`, also where there is no grand total to pay; nothing is applied then.
 */

const isBalance = (value: unknown) => typeof value === 'string' && /^\d+(\.\d{1,2})?$/.test(value)

/** The provider's answer is checked, not trusted: a list, each position one of the codes and named once, a plain amount, the quote's currency or the base one. */
function readBalances(value: unknown, input: QuoteInput, facts: QuoteFacts): Map<number, BalanceFact> | null {
  if (!Array.isArray(value)) return null
  const balances = new Map<number, BalanceFact>()
  for (const entry of value as unknown[]) {
    if (typeof entry !== 'object' || entry === null) return null
    const { index, balance, currency } = entry as BalanceFact
    if (!Number.isInteger(index) || index < 0 || index >= input.codes.length || balances.has(index)) return null
    if (!isBalance(balance) || (currency !== input.currency && (facts.baseCurrency === undefined || currency !== facts.baseCurrency))) return null
    balances.set(index, { index, balance, currency })
  }
  return balances
}

type Read = { worth: { index: number; amount: Money }[] } | { failed: QuoteTraceEntry }

const failed = (code: string, detail: QuoteTraceEntry['detail'] = {}): Read => ({ failed: { step: 9, code, detail } })

/** What each accepted credit is worth in the quote currency. */
function worthOf(indexes: number[], input: QuoteInput, facts: QuoteFacts): Read {
  if (!facts.balances || (!facts.balances.ok && facts.balances.reason === 'not_requested')) return failed('balance_not_gathered')
  if (!facts.balances.ok) return failed('provider_failed', { provider: 'balances', ...providerFailure(facts.balances) })
  const balances = readBalances(facts.balances.value, input, facts)
  if (!balances) return failed('balance_answer_unreadable')
  const worth: { index: number; amount: Money }[] = []
  for (const index of indexes) {
    const found = balances.get(index)
    if (!found) return failed('balance_missing', { index })
    if (found.currency === input.currency) {
      worth.push({ index, amount: toMoney(found.balance) })
      continue
    }
    const fx = usableRate(facts)
    if (!fx) return failed('balance_rate_missing', { index })
    worth.push({ index, amount: toQuoteCurrency(found.balance, fx) })
  }
  return { worth }
}

/** The accepted codes that are store credit, in the order of the codes: the ones a balance is needed for. */
export function acceptedCredits(state: QuoteState, facts: QuoteFacts): number[] {
  return state.acceptedCoupons
    .filter((index) => facts.coupons?.some((c) => c.index === index && c.state === 'found' && c.kind === 'store_credit'))
    .sort((a, b) => a - b)
}

export const applyCredit: QuoteStep = (state, input, facts) => {
  const indexes = acceptedCredits(state, facts)
  const { grandTotal } = state.totals
  // Balances are not asked for where there is nothing to pay towards yet (no lines or no address): no reason beside the one the quote has.
  if (grandTotal === undefined && facts.balances?.ok === false && facts.balances.reason === 'not_requested') return state
  const read: Read = indexes.length === 0 ? { worth: [] } : worthOf(indexes, input, facts)
  if ('failed' in read) {
    const reason: QuoteState['reasons'][number] = read.failed.code === 'balance_rate_missing' ? 'no_exchange_rate' : 'balance_unavailable'
    return { ...state, reasons: [...state.reasons, reason], trace: [...state.trace, read.failed] }
  }
  if (grandTotal === undefined) return state

  let due = requireDecimal(grandTotal)
  const applied: QuoteState['credit']['applied'] = []
  const trace: QuoteTraceEntry[] = []
  for (const { index, amount } of read.worth) {
    if (toDecimal(amount).isZero()) {
      trace.push({ step: 9, code: 'credit_empty', detail: { index } })
      continue
    }
    const used = toMoney(due.lt(amount) ? due : amount)
    if (toDecimal(used).isZero()) { // nothing is left to pay
      trace.push({ step: 9, code: 'credit_not_needed', detail: { index } })
      continue
    }
    due = due.sub(used)
    applied.push({ index, amount: used })
    trace.push({ step: 9, code: 'credit_applied', detail: { index, amount: used } })
  }
  return { ...state, credit: { applied, total: sumMoney(applied.map((a) => a.amount)) }, amountDue: toMoney(due), trace: [...state.trace, ...trace] }
}
