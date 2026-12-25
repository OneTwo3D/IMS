/**
 * The operator-facing outcome text of the "Fetch rates now" button on the FX Rates page. Pure: the action (app/actions/currencies.ts) gathers the facts, this words them.
 * Nothing here invents a rate; a currency with no usable rate is named with the reason the source gave, and stays unrated (PO / SO forms keep refusing it).
 */

export type FxFetchNowFacts = {
  source: 'ecb' | 'aelia'
  success: boolean
  updated: string[]
  failed: string[]
  /** The run's own error (a whole-read refusal or an unreachable store), if any. */
  error?: string
  /** The per-currency refusal list the run recorded ("EUR: missing_rate; NOK: not_listed_by_aelia"), if any. */
  refusalDetail?: string
  skippedManualOverrides?: string[]
}

const REASON_TEXT: Record<string, string> = {
  not_listed_by_aelia: 'is not configured in Aelia\'s currency switcher on the store (add it there, then fetch again)',
  missing_rate: 'has no rate in the source\'s answer',
  non_positive_rate: 'came back with a zero or negative rate',
  non_finite_rate: 'came back with an unreadable rate',
  rate_precision: 'came back with more precision than IMS stores',
  unknown_currency: 'is not a currency IMS knows',
  changed_without_update: 'changed on the store without a new Aelia update time',
  aelia_update_regressed: 'is older than the rate already stored',
}

function explainRefusals(detail: string): string[] {
  return detail
    .split(';')
    .map((part) => part.trim())
    .filter(Boolean)
    .map((part) => {
      const [currency, reason] = part.split(':').map((s) => s.trim())
      const text = reason ? REASON_TEXT[reason] ?? `was refused (${reason})` : 'was refused'
      return `${currency && currency !== '?' ? currency : 'A currency'} ${text}.`
    })
}

export function describeFxFetchNow(f: FxFetchNowFacts): string {
  const sourceName = f.source === 'aelia' ? 'Aelia (before markup)' : 'the ECB (frankfurter)'
  if (!f.success) {
    const base = `Could not fetch rates from ${sourceName}: ${f.error ?? 'the fetch failed'}.`
    return `${base} No rate was stored or invented; existing rates remain in use.`
  }
  const parts: string[] = []
  parts.push(f.updated.length
    ? `Stored ${f.updated.length} new rate${f.updated.length === 1 ? '' : 's'} from ${sourceName}: ${f.updated.join(', ')}.`
    : `Fetched from ${sourceName}; no new rate was stored (every rate was already current).`)
  if (f.skippedManualOverrides?.length) parts.push(`Skipped, pinned by a manual override: ${f.skippedManualOverrides.join(', ')}.`)
  if (f.failed.length) {
    const detail = f.refusalDetail ? explainRefusals(f.refusalDetail) : []
    parts.push(`No usable rate for ${f.failed.join(', ')}; ${f.failed.length === 1 ? 'it stays' : 'they stay'} without a rate and purchase / sales orders in ${f.failed.length === 1 ? 'that currency' : 'those currencies'} remain blocked.${detail.length ? ' ' + detail.join(' ') : ''}`)
  }
  return parts.join(' ')
}
