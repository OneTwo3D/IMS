/**
 * THE VAT RATE A GIFT CARD LINE ADDED BY HAND STARTS ON. A gift card is money owed and posts with No VAT; a line that carries VAT is refused
 * (lib/domain/accounting/gift-card-sold-account.ts). So where no rate was chosen, the line takes the store's one No VAT sales rate: active, 0%,
 * not reverse charge, on the accounting system's No VAT code. With none, or more than one, nothing is guessed: the line is rated like any other
 * and the operator is told. Used by the server's writers and the order form's preview. Pure and client-safe.
 */
import { taxRateMatchesUsedFor } from '@/lib/tax/pick-tax-rate'
import { effectiveTaxRateFromComponents } from '@/lib/tax/tax-rate-components'

/** The accounting system's No VAT code (NO_TAX_TYPE, which lives in a file the browser cannot import). */
const NO_VAT_CODE = 'NONE'

export type NoVatRateCandidate = {
  name: string
  rate: number
  accountingTaxType: string | null
  usedFor: string
  active: boolean
  reverseCharge: boolean
  components?: ReadonlyArray<{ rate: number; compoundOnPrevious: boolean; active?: boolean }>
}

export type NoVatRate<R> = { rate: R; problem: null } | { rate: null; problem: string }

export function findNoVatRate<R extends NoVatRateCandidate>(rates: ReadonlyArray<R>): NoVatRate<R> {
  const matches = rates.filter((r) => r.active && !r.reverseCharge && taxRateMatchesUsedFor(r.usedFor, 'SALES')
    && (r.accountingTaxType ?? '').trim().toUpperCase() === NO_VAT_CODE
    && (effectiveTaxRateFromComponents((r.components ?? []).filter((c) => c.active !== false)) ?? Number(r.rate)) === 0)
  if (matches.length === 1) return { rate: matches[0]!, problem: null }
  const found = matches.length === 0
    ? 'there is no active 0% sales VAT rate with the accounting tax type NONE (No VAT)'
    : `more than one sales VAT rate is a No VAT rate (${matches.map((r) => r.name).sort().join(', ')})`
  return { rate: null, problem: `A gift card is posted with No VAT, but ${found}, so the gift card line was given the usual VAT rate. The invoice is not posted while a gift card line carries VAT.` }
}
