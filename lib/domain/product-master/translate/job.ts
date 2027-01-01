import { db } from '@/lib/db'
import { WEBSHOP_STATUS_NOT_HIDDEN } from '@/lib/products/lifecycle'
import { PRODUCT_TRANSLATE_LOCK_KEY } from '@/lib/db/advisory-locks'
import { acquirePinnedAdvisoryLockOrNull } from '@/lib/db/pinned-advisory-lock'
import { getSettingValue } from '@/lib/settings-store'
import { fieldsOf, heldByPerson, sourceHashOf } from '../copy/service'
import { SOURCE_LOCALE } from '../copy/types'
import { getProductMasterMap } from '../settings'
import { createTranslateClient, type TranslateClient } from './client'
import { draftTranslation, MIN_CALL_MS } from './draft'
import { TARGET_LOCALES, type TargetLocale } from './glossary'
import { getTranslationConfig, translationSwitchesOn } from './settings'

/**
 * THE HOURLY DRAFTING (`product-translate`): translations that are out of date first, then the missing ones, oldest first, of products that are neither archived nor a Component and whose English copy is
 * approved. One run at a time, so that two never pay for the same draft. What fails waits (1 hour, doubled each time up to a week, or until the English changes), so that it does not block
 * those behind it.
 */
export const DEFAULT_DRAFTS_PER_RUN = 10
/**
 * THE LONGEST A RUN TAKES: every call starts before RUN_MS is over and is cut off at it (draft.ts), so RUN_MS (240 s) plus the saving of one draft and of the failure record (database only,
 * seconds): below the 300 s the shortest proxy set-up in front of the route waits (others wait 600 s). No call starts with less than MIN_CALL_MS (90 s) left, so none starts after 150 s; how long a real call
 * takes is not measured yet.
 *
 * A LOST LOCK is noticed between calls only, so up to one call (CALL_MS) late, and a second run may pay for the same draft in that time. Saving stays safe through the copy's version.
 */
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
  /** Calls whose cost could not be booked: their reservations stay, so the day's budget runs out early. */
  unbooked: number
  /** Stopped for the run's time or the cap of calls; what was paid for is remembered. */
  unfinished: number
  /** Deleted, or without an approved English copy, by the time its turn came. */
  gone: number
  /** Failed before and not due again yet. */
  waiting: number
  /** Work is left. */
  more: boolean
  stopped: null | 'not_configured' | 'settings_unreadable' | 'budget_spent' | 'model_error' | 'not_master' | 'switch_off' | 'time' | 'lock_lost'
}
export type ProductTranslateJobResult = { skipped: 'switch_off' | 'already_running' | 'not_master' } | ProductTranslateSummary

export type ProductTranslateOptions = { client?: TranslateClient; clock?: () => Date; limit?: number; runMs?: number; timer?: () => number; productIds?: readonly string[] }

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
    where: { locale: SOURCE_LOCALE, state: 'APPROVED', product: { ...WEBSHOP_STATUS_NOT_HIDDEN, ...(productIds ? { id: { in: [...productIds] } } : {}) } },
  })
  const translations = await db.productCopy.findMany({
    where: { locale: { in: [...TARGET_LOCALES] }, productId: { in: sources.map((source) => source.productId) } },
    select: { productId: true, locale: true, stale: true, lockedByPerson: true, editedHere: true, origin: true, originUnknown: true, state: true, updatedById: true, sentBackSourceHash: true },
  })
  const stored = new Map(translations.map((copy) => [`${copy.productId}:${copy.locale}`, copy]))
  const hashes = new Map(sources.map((source) => [source.productId, sourceHashOf(fieldsOf(source))]))
  const found: Candidate[] = []
  const failures: Failures = {}
  let waiting = 0
  for (const source of sources) {
    for (const locale of TARGET_LOCALES) {
      const key = `${source.productId}:${locale}`
      const copy = stored.get(key)
      if (copy && (!copy.stale || heldByPerson(copy, hashes.get(source.productId)!))) continue
      const before = recorded[key]
      const failed = before && before.hash === hashes.get(source.productId) ? before : undefined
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
  return { found, failures, hashes, waiting }
}

async function run(options: ProductTranslateOptions, lockLost: () => boolean): Promise<ProductTranslateJobResult> {
  const timer = options.timer ?? Date.now
  const deadline = timer() + (options.runMs ?? RUN_MS)
  if ((await getProductMasterMap()).translations !== 'ims') return { skipped: 'not_master' }
  const summary: ProductTranslateSummary = { drafted: 0, unchanged: 0, locked: 0, conflicts: 0, tooLarge: 0, modelErrors: 0, errors: 0, unbooked: 0, unfinished: 0, gone: 0, waiting: 0, more: false, stopped: null }
  const configured = await getTranslationConfig()
  if (!configured.ok) return { ...summary, stopped: configured.unreadable ? 'settings_unreadable' : 'not_configured' }
  // One configuration for the whole run: the model that is called is the one whose prices are booked.
  const { config } = configured
  const client = options.client ?? createTranslateClient({ apiKey: config.apiKey, model: config.model, timeoutMs: CALL_MS })
  const clock = options.clock ?? (() => new Date())
  const limit = options.limit ?? DEFAULT_DRAFTS_PER_RUN
  const recorded = parsed(await getSettingValue(FAILURES_KEY))
  const { found, failures, hashes, waiting } = await candidates(clock(), options.productIds, recorded)
  summary.waiting = waiting
  let written = JSON.stringify(recorded)
  /** A record that cannot be written is counted, and the run goes on; the next write holds it too. */
  const keep = async () => {
    const value = JSON.stringify(failures)
    if (value === written) return
    try {
      await db.setting.upsert({ where: { key: FAILURES_KEY }, create: { key: FAILURES_KEY, value }, update: { value } })
      written = value
    } catch {
      summary.errors += 1
    }
  }
  let taken = 0
  for (const { productId, locale } of found) {
    if (taken >= limit) break
    if (lockLost()) summary.stopped = 'lock_lost'
    else if (deadline - timer() < MIN_CALL_MS) summary.stopped = 'time'
    if (summary.stopped) break
    taken += 1
    const key = `${productId}:${locale}`
    let failed = false
    try {
      const result = await draftTranslation({ productId, locale, client, clock, config, approvedOnly: true, deadline, timer, stop: lockLost, onUnbooked: () => { summary.unbooked += 1 } })
      if (result.ok) {
        summary[result.unchanged ? 'unchanged' : 'drafted'] += 1
        delete failures[key]
      } else if (result.code === 'locked') summary.locked += 1
      else if (result.code === 'conflict' || result.code === 'busy') summary.conflicts += 1
      else if (result.code === 'not_found' || result.code === 'no_source' || result.code === 'not_approved') summary.gone += 1
      else if (result.code === 'budget_spent') {
        if (result.tooLarge) summary.tooLarge += 1
        else summary.stopped = 'budget_spent'
        // Recorded also where it had already paid for something: it would be begun and paid again each day, ahead of those behind it.
        failed = Boolean(result.tooLarge || result.spent)
      } else if (result.code === 'stopped') {
        if (result.why === 'stop') summary.stopped = 'lock_lost'
        // The lock of this one copy, not the run's: somebody else may have it now.
        else if (result.why === 'copy_lock') summary.conflicts += 1
        else {
          summary.unfinished += 1
          if (result.why === 'time') summary.stopped = 'time'
          // One that had the whole run, or all the calls a draft may make, waits its turn behind the others.
          failed = result.why === 'calls' || taken === 1
        }
      } else if (result.code === 'model_error') {
        summary.modelErrors += 1
        failed = true
        if (summary.modelErrors >= MODEL_ERRORS) summary.stopped = 'model_error'
      } else summary.stopped = result.code
    } catch {
      // Nothing of the error is kept: it may hold the key or product text.
      summary.errors += 1
      failed = true
    }
    // Once for each, and written at once: a run that dies must not pay for the same failures again.
    if (failed) {
      failures[key] = { hash: hashes.get(productId)!, n: (failures[key]?.n ?? 0) + 1, at: clock().getTime() }
      await keep()
    }
    if (summary.stopped) break
  }
  summary.more = found.length > taken || summary.unfinished > 0 || summary.stopped === 'budget_spent'
  await keep()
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
