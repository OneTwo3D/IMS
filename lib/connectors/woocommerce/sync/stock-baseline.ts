import type { db } from '@/lib/db'
import { WC_SETTINGS_VERSION_KEY, WC_SYNC_ADVISORY_LOCK_KEY } from '../sync-lock'
import { encodeStockBaseline, trustedStockBaselineMs, WC_COMPLETED_HISTORY_COVERED_KEY, WC_STOCK_BASELINE_KEY } from './stock-held-orders'

type BaselineDb = Pick<typeof db, '$transaction'>

export type ApplyStockBaselineResult =
  | { success: true; changed: boolean; atMs: number | null }
  | { success: false; error: string; code: string }

const EXPLICIT_OFFSET_ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:?\d{2})$/i

/**
 * Validate and store the stock baseline (see BASELINE-COVERED COMPLETED ORDERS in stock-held-orders.ts); '' clears it. The caller has already
 * checked permission. The value must carry an explicit UTC offset (an offset-less string would be read in the server's zone) and may not be in
 * the future. It is stored with the connection generation read INSIDE the credential-mutation lock. A change also deletes the proven
 * completed-history boundary in the same transaction, so the next read is exhaustive again; an unchanged value writes nothing.
 */
export async function applyStockBaseline(database: BaselineDb, atIso: string, nowMs: number = Date.now()): Promise<ApplyStockBaselineResult> {
  const raw = (atIso ?? '').trim()
  let atMs: number | null = null
  if (raw !== '') {
    if (!EXPLICIT_OFFSET_ISO.test(raw)) {
      return { success: false, error: 'Enter the baseline as an ISO timestamp with an explicit UTC offset, for example 2026-06-01T09:30:00Z.', code: 'wc_stock_baseline_invalid' }
    }
    atMs = Date.parse(raw)
    if (Number.isNaN(atMs)) return { success: false, error: 'The stock baseline must be a valid date and time.', code: 'wc_stock_baseline_invalid' }
    if (atMs > nowMs) return { success: false, error: 'The stock baseline cannot be in the future: it is when you counted or opened IMS stock.', code: 'wc_stock_baseline_future' }
  }
  const changed = await database.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(${WC_SYNC_ADVISORY_LOCK_KEY})`
    const rows = await tx.setting.findMany({ where: { key: { in: [WC_SETTINGS_VERSION_KEY, WC_STOCK_BASELINE_KEY] } } })
    const version = rows.find((r) => r.key === WC_SETTINGS_VERSION_KEY)?.value ?? '0'
    const current = trustedStockBaselineMs(rows.find((r) => r.key === WC_STOCK_BASELINE_KEY)?.value, version)
    if (current === atMs) return false
    if (atMs === null) await tx.setting.deleteMany({ where: { key: WC_STOCK_BASELINE_KEY } })
    else {
      const value = encodeStockBaseline(atMs, version)
      await tx.setting.upsert({ where: { key: WC_STOCK_BASELINE_KEY }, create: { key: WC_STOCK_BASELINE_KEY, value }, update: { value } })
    }
    await tx.setting.deleteMany({ where: { key: WC_COMPLETED_HISTORY_COVERED_KEY } })
    return true
  })
  return { success: true, changed, atMs }
}
