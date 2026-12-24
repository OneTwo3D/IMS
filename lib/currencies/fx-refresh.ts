import { isOutboundWriteHeldText } from '@/lib/security/outbound-write-hold-constants'
import { revalidatePath } from 'next/cache'
import { fxWriteStamp, withFxTableWriteLock } from '@/lib/currencies/fx-table-lock'
import { db } from '@/lib/db'
import { logActivity } from '@/lib/activity-log'
import { getBaseCurrencyCode } from '@/lib/base-currency'
import { notify } from '@/lib/notifications'
import { FX_SOURCE_CHANGED_MESSAGE, getFxRateSource, getFxRateSourceInTx } from '@/lib/currencies/fx-source'

// ---------------------------------------------------------------------------
// Core FX-rate refresh logic.
//
// This lives in a plain (non-'use server') module ON PURPOSE: it is invoked by
// the authed server action `fetchAllFxRates` and by the CRON_SECRET-gated cron
// route, but it must NOT itself be exposed as a callable server action. Placing
// it here keeps it out of the server-action manifest so an unauthenticated
// client cannot POST it directly to trigger FX writes / connector pushes.
// ---------------------------------------------------------------------------

/** Core FX rate fetching logic (no auth — used by cron and the server action). */
export async function fetchAllFxRatesInternal(): Promise<{
  success: boolean
  updated: string[]
  failed: string[]
  error?: string
  retryCount?: number
  skippedManualOverrides?: string[]
  pendingWcOrderRetry?: { attempted: number; imported: number; stillPending: number; failed: number } | null
  /** PRESENT ONLY WHEN NON-ZERO: connector FX pushes that failed (an error text a connector returned, or the fan-out threw), for a reason other than the outbound-write hold. Counted over every connector; the run is not rolled back. */
  connectorPushFailures?: number
  /** PRESENT ONLY WHEN NON-ZERO: connector FX push errors the outbound-write hold refused (nothing sent). */
  connectorPushHeld?: number
  /** PRESENT ONLY WHEN NON-ZERO: 1 when the retry of WooCommerce orders waiting for these rates threw (the throw is logged and does not roll the fetch back). */
  pendingWcOrderRetryFailures?: number
}> {
  try {
    // The FX source switch (default 'ecb' = everything below, unchanged). 'aelia' reads Aelia's rates through the helper plugin instead and never contacts frankfurter.
    if ((await getFxRateSource()) === 'aelia') return await refreshFromAelia()
    const baseCurrency = await getBaseCurrencyCode()
    const currencies = await db.currency.findMany({
      where: { active: true, code: { not: baseCurrency } },
      select: { code: true },
    })

    if (!currencies.length) return { success: true, updated: [], failed: [] }

    // Skip currencies whose latest rate is a manual override — the admin has
    // pinned that rate and doesn't want frankfurter to overwrite it. The
    // override stays in effect until they explicitly insert a fresh non-
    // override row via clearManualFxRate().
    const allCodes = currencies.map((c) => c.code)
    const overrideCodes = await getActiveOverrideCurrencies(allCodes)
    const codes = allCodes.filter((c) => !overrideCodes.has(c))

    if (!codes.length) {
      await recordFxFetchAttempt({
        status: 'skipped_manual_override',
        retryCount: 0,
        skippedManualOverrides: allCodes,
      })
      await logActivity({
        entityType: 'SYNC',
        tag: 'sync',
        action: 'fx_rates_fetched',
        description: `FX fetch skipped — all ${allCodes.length} currencies have manual overrides`,
      })
      return { success: true, updated: [], failed: [], retryCount: 0, skippedManualOverrides: allCodes }
    }
    const symbols = encodeURIComponent(codes.join(','))

    let res: Response | null = null
    let retryCount = 0
    for (let attempt = 1; attempt <= 3; attempt++) {
      retryCount = attempt
      res = await fetch(`https://api.frankfurter.dev/v1/latest?base=${encodeURIComponent(baseCurrency)}&symbols=${symbols}`, {
        signal: AbortSignal.timeout(15000),
      }).catch(() => null)
      if (res?.ok) break
      if (attempt < 3) await new Promise((resolve) => setTimeout(resolve, attempt * 1500))
    }

    if (!res?.ok) {
      const error = `API returned ${res?.status ?? 'no response'}`
      await recordFxFetchAttempt({
        status: 'failed',
        retryCount,
        failed: codes,
        error,
      })
      await logActivity({
        entityType: 'SYNC',
        tag: 'sync',
        action: 'fx_rates_fetched',
        level: 'ERROR',
        description: `FX rate refresh failed; existing rates remain in use for ${codes.length} currencies`,
        metadata: { failed: codes, status: res?.status ?? null, retryCount },
      })
      await notifyActiveAdmins({
        type: 'error',
        title: 'FX rate refresh failed',
        message: `Frankfurter FX refresh failed after ${retryCount} attempts. Existing rates remain in use for ${codes.join(', ')}.`,
        actionUrl: '/settings/accounting?tab=fx-rates',
      })
      return { success: false, updated: [], failed: codes, error, retryCount }
    }

    const data = await res.json()
    const rates = data?.rates ?? {}
    const updated: string[] = []
    const failed: string[] = []

    // The exclusive side of the rate table's stability lock: a running CSV import holds the table still (shared) and this write waits for it to finish.
    // THE CUTOVER BARRIER (the other half is setFxRateSource, which changes the source under this same exclusive lock): the source is re-read INSIDE the lock, and a switch to Aelia that committed while
    // frankfurter was being asked aborts the write, so no ECB row is stored after the switch.
    let sourceChanged = false
    await withFxTableWriteLock(async (tx) => {
      if ((await getFxRateSourceInTx(tx)) === 'aelia') { sourceChanged = true; return }
      for (const code of codes) {
        const rate = rates[code]
        if (typeof rate === 'number' && rate > 0) {
          await tx.fxRate.create({
            data: { fromCurrency: baseCurrency, toCurrency: code, rate, source: 'frankfurter', fetchedAt: fxWriteStamp() },
          })
          updated.push(code)
        } else {
          failed.push(code)
        }
      }
    })

    if (sourceChanged) {
      await logActivity({ entityType: 'SYNC', tag: 'sync', action: 'fx_rates_fetched', level: 'WARNING', description: `ECB FX refresh discarded: ${FX_SOURCE_CHANGED_MESSAGE}` })
      return { success: false, updated: [], failed: [], error: FX_SOURCE_CHANGED_MESSAGE, retryCount }
    }
    await recordFxFetchAttempt({
      status: failed.length ? 'partial' : 'success',
      retryCount,
      failed,
      skippedManualOverrides: Array.from(overrideCodes),
    })

    // Record last fetched timestamp
    await db.setting.upsert({
      where: { key: 'fx_last_fetched' },
      create: { key: 'fx_last_fetched', value: new Date().toISOString() },
      update: { value: new Date().toISOString() },
    })
    await logActivity({ entityType: 'SYNC', tag: 'sync', action: 'fx_rates_fetched', description: `Fetched FX rates for ${updated.length} currencies` })

    let pendingWcOrderRetry: { attempted: number; imported: number; stillPending: number; failed: number } | null = null
    let pendingWcOrderRetryFailures = 0
    if (updated.length > 0) {
      try {
        const { retryPendingWcOrdersWaitingForFx } = await import('@/lib/connectors/woocommerce/sync/order-import')
        pendingWcOrderRetry = await retryPendingWcOrdersWaitingForFx()
      } catch (e) {
        pendingWcOrderRetryFailures += 1
        await logActivity({
          entityType: 'SYNC',
          tag: 'sync',
          action: 'wc_order_fx_pending_retry',
          level: 'WARNING',
          description: `Failed to retry WooCommerce orders waiting for FX rates: ${String(e).slice(0, 240)}`,
        })
      }
    }

    // b8i6.2: fan the new rates out to every configured shopping connector via
    // the facade (each owns its own push + telemetry; a connector is skipped until it
    // gains an FX push). Failure here must never roll back the inbound fetch.
    let connectorPushFailures = 0
    let connectorPushHeld = 0
    if (updated.length) {
      try {
        const { pushFxRatesToConnectors } = await import('@/lib/shopping')
        // Each connector's failure is RETURNED (and logged FAILED by the facade), not thrown: fold it into the result so the cron answers it.
        const counted = countFxPushErrors(await pushFxRatesToConnectors())
        connectorPushFailures += counted.failures
        connectorPushHeld += counted.held
      } catch (e) {
        connectorPushFailures += 1
        await logActivity({
          entityType: 'SYNC',
          tag: 'sync',
          action: 'fx_rates_pushed',
          level: 'ERROR',
          description: `FX rate push threw: ${String(e).slice(0, 240)}`,
        })
      }
    }

    revalidatePath('/settings', 'layout')
    revalidatePath('/purchase-orders')
    return {
      success: true, updated, failed, retryCount, skippedManualOverrides: Array.from(overrideCodes), pendingWcOrderRetry,
      ...(connectorPushFailures > 0 ? { connectorPushFailures } : {}),
      ...(connectorPushHeld > 0 ? { connectorPushHeld } : {}),
      ...(pendingWcOrderRetryFailures > 0 ? { pendingWcOrderRetryFailures } : {}),
    }
  } catch (e) {
    const error = String(e)
    await recordFxFetchAttempt({
      status: 'failed',
      retryCount: 0,
      error,
    })
    await logActivity({ entityType: 'SYNC', tag: 'sync', action: 'fx_rates_fetched', level: 'ERROR', description: `Failed to fetch FX rates: ${error}` })
    await notifyActiveAdmins({
      type: 'error',
      title: 'FX rate refresh failed',
      message: `FX refresh failed before contacting Frankfurter: ${error.slice(0, 200)}`,
      actionUrl: '/settings/accounting?tab=fx-rates',
    })
    return { success: false, updated: [], failed: [], error, retryCount: 0 }
  }
}

type FxRefreshResult = Awaited<ReturnType<typeof fetchAllFxRatesInternal>>

/** The error texts of every connector's FX push, split into those the outbound-write hold refused and the rest. */
function countFxPushErrors(results: ReadonlyArray<{ errors: string[] }>): { failures: number; held: number } {
  let failures = 0
  let held = 0
  for (const entry of results) {
    for (const text of entry.errors) {
      if (isOutboundWriteHeldText(text)) held += 1
      else failures += 1
    }
  }
  return { failures, held }
}

/** Aelia's own update time older than this at read time is warned about. */
const AELIA_OLD_UPDATE_WARNING_MS = 48 * 60 * 60 * 1000

/**
 * THE WARNING ITSELF REFUSES NOTHING: what is stored is decided by lib/currencies/aelia-ingest.ts, which refuses an answer older than the newest stored Aelia rate. Called once per refresh that read Aelia, so it repeats no more often than the refresh runs. An old update time means either that
 * the store's currency switcher stopped updating or that the answer came from a cache.
 */
async function warnIfAeliaUpdateIsOld(updatedAt: Date): Promise<void> {
  const ageMs = Date.now() - updatedAt.getTime()
  if (ageMs <= AELIA_OLD_UPDATE_WARNING_MS) return
  const message = `Aelia last updated its exchange rates ${Math.floor(ageMs / 3_600_000)} hours ago (${updatedAt.toISOString()}). IMS keeps using the latest rates it has stored; rates older than those are refused. Check the currency switcher's rate update on the store, and that the onetwoInventory Helper plugin is 1.5.4 or later.`
  try {
    await logActivity({ entityType: 'SYNC', tag: 'sync', action: 'fx_rates_fetched', level: 'WARNING', description: message })
    await notifyActiveAdmins({ type: 'warning', title: 'Aelia exchange rates are old', message, actionUrl: '/settings/accounting?tab=fx-rates' })
  } catch (e) {
    // The read is already dealt with: a warning that cannot be written must not turn the refresh into a failure.
    console.error('[fx-refresh] could not warn about old Aelia rates:', e)
  }
}

/**
 * The scheduled refresh when the FX source is Aelia: ONE read of the helper plugin (no retries here; the next scheduled run is the retry), then lib/currencies/aelia-ingest.ts validates and stores.
 * No frankfurter fallback exists on this path: a read or a currency that cannot be had is reported and the existing rates stay in use. The IMS -> WooCommerce rate push is not run (Aelia owns the rates).
 */
async function refreshFromAelia(): Promise<FxRefreshResult> {
  const [{ readAeliaRatesFromWc }, { ingestAeliaRates, AeliaRefusedError }] = await Promise.all([
    import('@/lib/connectors/woocommerce/aelia-rates'),
    import('@/lib/currencies/aelia-ingest'),
  ])
  const fail = async (error: string, failed: string[] = []): Promise<FxRefreshResult> => {
    await recordFxFetchAttempt({ status: 'failed', retryCount: 1, failed, error })
    await logActivity({
      entityType: 'SYNC', tag: 'sync', action: 'fx_rates_fetched', level: 'ERROR',
      description: `Aelia FX rate read failed; existing rates remain in use: ${error.slice(0, 240)}`,
    })
    await notifyActiveAdmins({
      type: 'error',
      title: 'FX rate refresh failed',
      message: `Reading Aelia's exchange rates failed: ${error.slice(0, 200)}. Existing rates remain in use.`,
      actionUrl: '/settings/accounting?tab=fx-rates',
    })
    return { success: false, updated: [], failed, error, retryCount: 1 }
  }

  const read = await readAeliaRatesFromWc()
  if (!read.ok) return fail(read.message)

  let result: Awaited<ReturnType<typeof ingestAeliaRates>>
  try {
    result = await ingestAeliaRates(read.body)
  } catch (e) {
    if (e instanceof AeliaRefusedError && e.reason === 'source_changed') {
      // THE OTHER HALF OF THE CUTOVER BARRIER: the source was switched back while this read was in flight; the ingest wrote nothing. Not a failure of the store, so no alert.
      await logActivity({ entityType: 'SYNC', tag: 'sync', action: 'fx_rates_fetched', level: 'WARNING', description: `Aelia FX refresh discarded: ${e.message}` })
      return { success: false, updated: [], failed: [], error: e.message, retryCount: 1 }
    }
    if (e instanceof AeliaRefusedError) return fail(`${e.reason}: ${e.message}`)
    throw e
  }

  const failed = result.refused.flatMap((r) => (r.currency ? [r.currency] : []))
  await recordFxFetchAttempt({
    status: result.refused.length ? 'partial' : 'success',
    retryCount: 1,
    failed,
    skippedManualOverrides: result.skippedManualOverrides,
    error: result.refused.map((r) => `${r.currency ?? '?'}: ${r.reason}`).join('; ').slice(0, 500),
  })
  // Aelia's freshness, in Aelia's own time (not the time IMS looked): what the health check judges.
  await setSetting('fx_aelia_last_update_at', result.updatedAt.toISOString())
  await setSetting('fx_aelia_last_read_at', new Date().toISOString())
  await logActivity({
    entityType: 'SYNC', tag: 'sync', action: 'fx_rates_fetched',
    level: result.refused.length ? 'WARNING' : 'INFO',
    description: `Read Aelia FX rates (Aelia updated ${result.updatedAt.toISOString()}): ${result.written.length} stored, ${result.unchanged.length} already stored, ${result.skippedManualOverrides.length} pinned, ${result.refused.length} refused`,
    metadata: { refused: result.refused.map((r) => ({ currency: r.currency, reason: r.reason })) },
  })
  await warnIfAeliaUpdateIsOld(result.updatedAt)

  let pendingWcOrderRetry: { attempted: number; imported: number; stillPending: number; failed: number } | null = null
  let pendingWcOrderRetryFailures = 0
  if (result.written.length > 0) {
    try {
      const { retryPendingWcOrdersWaitingForFx } = await import('@/lib/connectors/woocommerce/sync/order-import')
      pendingWcOrderRetry = await retryPendingWcOrdersWaitingForFx()
    } catch (e) {
      pendingWcOrderRetryFailures += 1
      await logActivity({
        entityType: 'SYNC', tag: 'sync', action: 'wc_order_fx_pending_retry', level: 'WARNING',
        description: `Failed to retry WooCommerce orders waiting for FX rates: ${String(e).slice(0, 240)}`,
      })
    }
  }
  revalidatePath('/settings', 'layout')
  revalidatePath('/purchase-orders')
  return { success: true, updated: result.written, failed, retryCount: 1, skippedManualOverrides: result.skippedManualOverrides, pendingWcOrderRetry, ...(pendingWcOrderRetryFailures > 0 ? { pendingWcOrderRetryFailures } : {}) }
}

/**
 * Of the given currency codes, return the set whose latest FxRate row is a
 * manual override. The fetch loop calls this so it can skip those currencies
 * without overwriting the admin-pinned rate.
 */
async function getActiveOverrideCurrencies(codes: string[]): Promise<Set<string>> {
  if (!codes.length) return new Set()
  // For each currency, take the latest row and check `manualOverride`. Done
  // in SQL to avoid loading every historical row.
  const rows = await db.$queryRaw<Array<{ toCurrency: string; manualOverride: boolean }>>`
    SELECT DISTINCT ON ("toCurrency") "toCurrency", "manualOverride"
    FROM "fx_rates"
    WHERE "toCurrency" = ANY(${codes}::text[])
    ORDER BY "toCurrency", "fetchedAt" DESC, "seq" DESC
  `
  return new Set(rows.filter((r) => r.manualOverride).map((r) => r.toCurrency))
}

type FxFetchAttemptStatus = 'success' | 'partial' | 'failed' | 'skipped_manual_override'

async function setSetting(key: string, value: string): Promise<void> {
  await db.setting.upsert({
    where: { key },
    create: { key, value },
    update: { value },
  })
}

async function recordFxFetchAttempt(input: {
  status: FxFetchAttemptStatus
  retryCount: number
  failed?: string[]
  skippedManualOverrides?: string[]
  error?: string
}): Promise<void> {
  const now = new Date().toISOString()
  await Promise.all([
    setSetting('fx_last_fetch_attempt_at', now),
    setSetting('fx_last_fetch_attempt_status', input.status),
    setSetting('fx_last_fetch_retry_count', String(input.retryCount)),
    setSetting('fx_last_fetch_failed_currencies', (input.failed ?? []).join(',')),
    setSetting('fx_last_fetch_skipped_manual_overrides', (input.skippedManualOverrides ?? []).join(',')),
    setSetting('fx_last_fetch_error', input.error ?? ''),
  ])
}

async function notifyActiveAdmins(params: Omit<Parameters<typeof notify>[0], 'userId'>): Promise<void> {
  const admins = await db.user.findMany({
    where: { role: 'ADMIN', active: true },
    select: { id: true },
  })
  await Promise.all(admins.map((admin) => notify({ ...params, userId: admin.id })))
}
