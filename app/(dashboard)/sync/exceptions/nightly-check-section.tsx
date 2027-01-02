import { HelpLink } from '@/components/help/help-link'
import { sectionHelp } from '@/lib/help/help-topics'
import Link from 'next/link'
import { Card } from '@/components/ui/card'
import type { NightlyCheckView } from '@/app/actions/nightly-check'
import {
  DOMAIN_TEXT,
  HELD_EXPLANATION,
  NOT_CHECKED_TEXT,
  PROBLEM_TEXT,
  UNKNOWN_PROBLEM_TEXT,
  WARNING_TEXT,
  dateText,
  xeroComparisonSentence,
} from '@/lib/domain/nightly-check/words'
import { isLedgerNotComparedCode, ledgerNotComparedSentence } from '@/lib/domain/nightly-check/ledger-not-compared'

/** What the last nightly check found, in plain words. Nothing is shown when it found nothing and every part of it ran. */
export function NightlyCheckSection({ view }: { view: NightlyCheckView | null }) {
  if (!view) return null
  const { result, orderNames, productNames } = view
  const notChecked = [
    ...result.failed.map((domain) => `All checks of ${DOMAIN_TEXT[domain]}`),
    ...new Set(result.notChecked.map((code) => {
      const reason = result.notCheckedReasons?.[code]
      return reason && isLedgerNotComparedCode(code) ? ledgerNotComparedSentence(code, reason) : NOT_CHECKED_TEXT[code] ?? UNKNOWN_PROBLEM_TEXT
    })),
  ]
  if (result.comparisons.length + result.problemCount + result.warnings.length + notChecked.length === 0) return null
  return (
    <Card id="nightly-check" className="p-4 space-y-3 scroll-mt-4">
      <div>
        <HelpLink target={sectionHelp('nightly-check')} className="float-right ml-2" />
        <h2 className="text-sm font-semibold">Nightly check results</h2>
        <p className="text-xs text-muted-foreground">{`Last checked ${dateText(result.checkedAt)}.`}</p>
      </div>
      {notChecked.length > 0 && (
        <div className="space-y-1">
          <h3 className="text-sm font-medium text-destructive">Could not be checked</h3>
          <ul className="list-disc pl-5 text-sm">
            {notChecked.map((text) => <li key={text}>{text}</li>)}
          </ul>
        </div>
      )}
      {[false, true].map((expected) => {
        const comparisons = result.comparisons.filter((comparison) => comparison.expected === expected)
        if (comparisons.length === 0) return null
        return (
          <div key={String(expected)} className="space-y-1">
            <h3 className="text-sm font-medium">{expected ? 'Differences with Xero (expected for now)' : 'Differences with Xero'}</h3>
            {expected && <p className="text-xs text-muted-foreground">{HELD_EXPLANATION}</p>}
            <ul className="list-disc pl-5 text-sm">
              {comparisons.map((comparison) => <li key={comparison.code}>{xeroComparisonSentence(comparison, result.currency)}</li>)}
            </ul>
          </div>
        )
      })}
      {result.problemCount > 0 && (
        <div className="space-y-1">
          <h3 className="text-sm font-medium">{`Problems (${result.problemCount})`}</h3>
          <ul className="list-disc pl-5 text-sm">
            {result.problems.map((problem, index) => {
              const orderName = problem.orderId ? orderNames[problem.orderId] : undefined
              const productName = problem.sku ?? (problem.productId ? productNames[problem.productId] : undefined)
              return (
                <li key={`${problem.code}-${index}`}>
                  {PROBLEM_TEXT[problem.code] ?? UNKNOWN_PROBLEM_TEXT}
                  {problem.orderId && <> · <Link className="underline underline-offset-2" href={`/sales/${problem.orderId}`}>{orderName ? `Order ${orderName}` : 'Open order'}</Link></>}
                  {problem.productId && <> · <Link className="underline underline-offset-2" href={`/inventory/${problem.productId}`}>{productName ? `Product ${productName}` : 'Open product'}</Link></>}
                </li>
              )
            })}
          </ul>
          {result.problemCount > result.problems.length && (
            <p className="text-xs text-muted-foreground">{`Showing the first ${result.problems.length} of ${result.problemCount}.`}</p>
          )}
        </div>
      )}
      {result.warnings.length > 0 && (
        <div className="space-y-1">
          <h3 className="text-sm font-medium">Warnings</h3>
          <ul className="list-disc pl-5 text-sm">
            {result.warnings.map((warning) => <li key={warning.code}>{`${WARNING_TEXT[warning.code] ?? UNKNOWN_PROBLEM_TEXT}: ${warning.count}`}</li>)}
          </ul>
        </div>
      )}
    </Card>
  )
}
