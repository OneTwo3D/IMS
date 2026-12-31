/**
 * THE LAST NIGHTLY CHECK, AS THE SYNC EXCEPTIONS PAGE LISTS IT. Written by the scheduled run only (the cron route asks for it); the go-live
 * gate, the preflight and the reconciliation pack write nothing. Kept in one setting row, replaced each night, so a clean run clears the list.
 */
import type { CheckDomain, XeroComparison } from './words'

export const NIGHTLY_CHECK_RESULT_SETTING = 'cron_invariant_check_latest_result'
export const NIGHTLY_CHECK_PATH = '/sync/exceptions'

/** How many single problems are kept for the list. The counts beside them are of all. */
export const NIGHTLY_CHECK_LIST_LIMIT = 100

export type NightlyProblem = {
  code: string
  productId?: string
  orderId?: string
  /** The reference a person knows the product or order by, when the report carried one. */
  sku?: string
}

export type NightlyCheckResult = {
  checkedAt: string
  currency: string
  /** Parts of the check that did not run at all. */
  failed: CheckDomain[]
  /** `expected`: Xero writes were held when it was found, so the difference was not alerted on. */
  comparisons: Array<XeroComparison & { expected: boolean }>
  problems: NightlyProblem[]
  problemCount: number
  warnings: Array<{ code: string; count: number }>
  /** Codes of single checks that could not run. */
  notChecked: string[]
  /** Why a comparison with the ledger could not run, by its code. Absent on results stored before this was kept. */
  notCheckedReasons?: Record<string, string>
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Null when nothing is stored or the stored text cannot be read: the page then says it does not know, never that all is well. */
export function parseNightlyCheckResult(raw: string | null | undefined): NightlyCheckResult | null {
  if (!raw) return null
  try {
    const value: unknown = JSON.parse(raw)
    if (!isRecord(value) || typeof value.checkedAt !== 'string' || typeof value.problemCount !== 'number') return null
    for (const key of ['failed', 'comparisons', 'problems', 'warnings', 'notChecked'] as const) {
      if (!Array.isArray(value[key])) return null
    }
    return value as unknown as NightlyCheckResult
  } catch {
    return null
  }
}
