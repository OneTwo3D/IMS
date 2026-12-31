import { db } from '@/lib/db'
import { PRODUCT_TRANSLATE_LOCK_KEY } from '@/lib/db/advisory-locks'
import { acquirePinnedAdvisoryLockOrNull } from '@/lib/db/pinned-advisory-lock'
import { getSettingValue } from '@/lib/settings-store'
import { fieldsOf, heldByPerson, sourceHashOf } from '../copy/service'
import { SOURCE_LOCALE } from '../copy/types'
import { getProductMasterMap } from '../settings'
import { createTranslateClient, type TranslateClient } from './client'
import { draftTranslation } from './draft'
import { TARGET_LOCALES, type TargetLocale } from './glossary'
import { getTranslationConfig, translationSwitchesOn } from './settings'

/**
 * THE HOURLY DRAFTING (`product-translate`): translations that are out of date first, then the missing ones, oldest first, of products that are not archived and whose English copy is
 * approved. One run at a time, so that two never pay for the same draft. What fails waits (1 hour, doubled each time up to a week, or until the English changes), so that it does not block
 * those behind it.
 */
export const DEFAULT_DRAFTS_PER_RUN = 10
/** Below the time the scheduler gives a route; no further draft is started after it. */
const RUN_MS = 4 * 60_000
const CALL_MS = 120_000
const MODEL_ERRORS = 3
const HOUR = 3_600_000
/** A settings row: `productId:locale` => the English that failed, how often, and when. */
const FAILURES_KEY = 'product_translation_failures'

export type ProductTranslateSummary = {
  drafted: number
  unchanged: number
  locked: number
  /** Changed by somebody else during the run: the next run sees it anew. */
  conflicts: number
  /** One call of it costs more than the whole day's budget. */
  tooLarge: number
  modelErrors: number
  errors: number
  /** Work is left. */
  more: boolean
  stopped: null | 'not_configured' | 'budget_spent' | 'model_error' | 'switch_off' | 'time' | 'lock_lost'
}
export type ProductTranslateJobResult = { skipped: 'switch_off' | 'already_running' | 'not_master' } | ProductTranslateSummary

export type ProductTranslateOptions = { client?: TranslateClient; now?: Date; limit?: number; productIds?: readonly string[] }

type Failures = Record<string, { hash: string; n: number; at: number }>
type Candidate = { productId: string; locale: TargetLocale; stale: boolean; since: number; failures: number }

function parsed(stored: string | null): Failures {
  try {
    const value: unknown = JSON.parse(stored ?? '{}')
    return value && typeof value === 'object' && !Array.isArray(value) ? (value as Failures) : {}
  } catch {
    return {}
  }
}

/** What there is to draft, in the order to draft it, and the failure record without what no longer applies. */
async function candidates(now: Date, productIds: readonly string[] | undefined, recorded: Failures) {
  const sources = await db.productCopy.findMany({
    where: { locale: SOURCE_LOCALE, state: 'APPROVED', product: { lifecycleStatus: { not: 'ARCHIVED' }, ...(productIds ? { id: { in: [...productIds] } } : {}) } },
  })
  const translations = await db.productCopy.findMany({
    where: { locale: { in: [...TARGET_LOCALES] }, productId: { in: sources.map((source) => source.productId) } },
    select: { productId: true, locale: true, stale: true, lockedByPerson: true, editedHere: true, origin: true, originUnknown: true, state: true, updatedById: true, sourceHash: true },
  })
  const stored = new Map(translations.map((copy) => [`${copy.productId}:${copy.locale}`, copy]))
  const found: Candidate[] = []
  const failures: Failures = {}
  let waiting = 0
  for (const source of sources) {
    for (const locale of TARGET_LOCALES) {
      const key = `${source.productId}:${locale}`
      const copy = stored.get(key)
      // Of an out of date copy the stored hash is not the English one, which is all heldByPerson asks of it.
      if (copy && (!copy.stale || heldByPerson(copy, null))) continue
      const before = recorded[key]
      const failed = before && before.hash === sourceHashOf(fieldsOf(source)) ? before : undefined
      if (failed) {
        failures[key] = failed
        if (now.getTime() < failed.at + Math.min(2 ** (failed.n - 1), 168) * HOUR) {
          waiting += 1
          continue
        }
      }
      found.push({ productId: source.productId, locale, stale: Boolean(copy), since: source.updatedAt.getTime(), failures: failed?.n ?? 0 })
    }
  }
  found.sort((a, b) => a.failures - b.failures || Number(b.stale) - Number(a.stale) || a.since - b.since || a.productId.localeCompare(b.productId))
  const hashes = new Map(sources.map((source) => [source.productId, sourceHashOf(fieldsOf(source))]))
  return { found, failures, hashes, waiting }
}

async function run(options: ProductTranslateOptions, lockLost: () => boolean): Promise<ProductTranslateJobResult> {
  if ((await getProductMasterMap()).translations !== 'ims') return { skipped: 'not_master' }
  const summary: ProductTranslateSummary = { drafted: 0, unchanged: 0, locked: 0, conflicts: 0, tooLarge: 0, modelErrors: 0, errors: 0, more: false, stopped: null }
  const configured = await getTranslationConfig()
  if (!configured.ok) return { ...summary, stopped: 'not_configured' }
  const client = options.client ?? createTranslateClient({ apiKey: configured.config.apiKey, model: configured.config.model, timeoutMs: CALL_MS })
  const now = options.now ?? new Date()
  const limit = options.limit ?? DEFAULT_DRAFTS_PER_RUN
  const recorded = parsed(await getSettingValue(FAILURES_KEY))
  const { found, failures, hashes } = await candidates(now, options.productIds, recorded)
  const keep = () => db.setting.upsert({ where: { key: FAILURES_KEY }, create: { key: FAILURES_KEY, value: JSON.stringify(failures) }, update: { value: JSON.stringify(failures) } })
  const started = Date.now()
  let taken = 0
  for (const { productId, locale } of found) {
    if (taken >= limit) break
    if (lockLost()) summary.stopped = 'lock_lost'
    else if (Date.now() - started > RUN_MS) summary.stopped = 'time'
    if (summary.stopped) break
    taken += 1
    const key = `${productId}:${locale}`
    const failed = () => {
      failures[key] = { hash: hashes.get(productId)!, n: (failures[key]?.n ?? 0) + 1, at: now.getTime() }
    }
    try {
      const result = await draftTranslation({ productId, locale, client, now })
      if (result.ok) {
        summary[result.unchanged ? 'unchanged' : 'drafted'] += 1
        delete failures[key]
      } else if (result.code === 'locked') summary.locked += 1
      else if (result.code === 'conflict') summary.conflicts += 1
      else if (result.code === 'budget_spent' && result.tooLarge) {
        summary.tooLarge += 1
        failed()
      } else if (result.code === 'budget_spent' || result.code === 'not_configured' || result.code === 'switch_off') summary.stopped = result.code
      else if (result.code === 'model_error') {
        summary.modelErrors += 1
        failed()
        if (summary.modelErrors >= MODEL_ERRORS) summary.stopped = 'model_error'
      }
    } catch {
      // Nothing of the error is kept: it may hold the key or product text.
      summary.errors += 1
      failed()
    }
    if (summary.stopped) break
  }
  summary.more = found.length > summary.drafted + summary.unchanged
  if (JSON.stringify(failures) !== JSON.stringify(recorded)) await keep()
  return summary
}

export async function runProductTranslateJob(options: ProductTranslateOptions = {}): Promise<ProductTranslateJobResult> {
  if (!(await translationSwitchesOn(db))) return { skipped: 'switch_off' }
  const lock = await acquirePinnedAdvisoryLockOrNull(PRODUCT_TRANSLATE_LOCK_KEY)
  if (!lock) return { skipped: 'already_running' }
  try {
    return await run(options, () => lock.lost)
  } finally {
    await lock.release()
  }
}
