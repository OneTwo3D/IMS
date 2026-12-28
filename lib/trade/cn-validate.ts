/**
 * EU CN8 customs-code validation — IMS port of the hs-code-woo plugin's `is_declarable_cn8`
 * (includes/hs-validate-core.php). A code is "declarable" only if it is EXACTLY 8 digits and
 * present in the EU CN list in force — the same fail-closed rule the plugin uses before it will
 * write/sync a code. IMS applies it before pushing a commodity code to a WMS so a malformed /
 * superseded / absent code is never declared downstream.
 *
 * The EU publishes one list per calendar year. The list used is the one for the year at the moment
 * of the call in Europe/London: a year before the first list uses the first, a year without a list
 * of its own uses the newest earlier one. The date is read on every call, never at module load, so
 * a running server changes list at New Year without a restart.
 *
 * Reference data: lib/trade/cn-reference/cnYYYY-codes.json (regenerate with
 * scripts/generate-cn-reference.ts from cnYYYY.csv — kept in sync with the plugin's lists).
 * A new year needs its CSV, its JSON and a line in LISTS below.
 */
import cn2026Codes from './cn-reference/cn2026-codes.json'
import cn2027Codes from './cn-reference/cn2027-codes.json'

// Built once. Each JSON is a sorted array of declarable (status=current) 8-digit CN codes.
// Oldest year first.
const LISTS: ReadonlyArray<{ year: number; codes: ReadonlySet<string> }> = [
  { year: 2026, codes: new Set(cn2026Codes as string[]) },
  { year: 2027, codes: new Set(cn2027Codes as string[]) },
]

const LONDON_YEAR = new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/London', year: 'numeric' })

function listFor(at: Date): (typeof LISTS)[number] {
  const year = Number(LONDON_YEAR.format(at))
  return LISTS.findLast((list) => list.year <= year) ?? LISTS[0]!
}

/** Year of the CN list in force at `at` (default: now). */
export function cnListYear(at: Date = new Date()): number {
  return listFor(at).year
}

/** Digits only, first 8 (CN8). Mirrors the plugin's normalize8 (used for display/storage). */
export function normalizeCn8(code: string): string {
  return code.replace(/\D+/g, '').slice(0, 8)
}

/**
 * True only if `code` is a declarable CN8: EXACTLY 8 digits (not merely the first 8 of a longer
 * string — an overlong input is rejected, not silently truncated) AND present in the CN list in
 * force at `at`. Empty / null / malformed / absent → false.
 */
export function isDeclarableCn8(code: string | null | undefined, at: Date = new Date()): boolean {
  if (!code) return false
  const digits = code.replace(/\D+/g, '')
  if (digits.length !== 8) return false
  return listFor(at).codes.has(digits)
}

/**
 * Whether the first 8 digits of `code` are present in the CN list in force (status "current" vs
 * "absent"). Unlike isDeclarableCn8 this does NOT require the input to be exactly 8 digits —
 * it mirrors the plugin's code_status (normalize8 → membership), used by the confidence
 * validator (6igm.2) where malformed/overlong codes are scored, not hard-rejected.
 */
export function isCurrentCn8(code: string | null | undefined, at: Date = new Date()): boolean {
  if (!code) return false
  return listFor(at).codes.has(normalizeCn8(code))
}

/** Number of codes in the list in force at `at` (for diagnostics / tests). */
export function cnCodeCount(at: Date = new Date()): number {
  return listFor(at).codes.size
}
