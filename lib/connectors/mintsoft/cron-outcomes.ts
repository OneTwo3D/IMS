import type { WmsDispatchSweepResult } from '@/lib/domain/wms/dispatch-sweep'
import type { ProcessMintsoftBookedInEventsResult } from '@/lib/jobs/wms/process-mintsoft-booked-in-event'
import type { runPostMaintenanceBookedInRecheck } from '@/lib/domain/wms/post-maintenance-recheck'
import { counts, enumResult, from, structural } from '@/lib/ops/cron-outcome-helpers'
import type { MintsoftBundleVerifyResult } from './sync/bundle-sync'
import type { MintsoftProductSyncResult } from './sync/product-sync'
import type { MintsoftDiscontinueRunSummary } from './sync/product-discontinue-jobs'
import type { MintsoftReturnsSyncResult } from './sync/returns-sync'
import type { MintsoftStockSyncResult } from './sync/stock-sync'

/**
 * THE EXIT-STATUS MAPPING OF THE MINTSOFT CRON ROUTES (see lib/ops/cron-outcomes.ts for the contract and the other routes).
 * Each entry says how that route's own result reports failure; lib/ops/cron-outcomes.ts spreads this object into the registry.
 */

type MintsoftStockSyncCronResult = {
  ran: number
  due: number
  details: Array<Pick<MintsoftStockSyncResult, 'bindingId' | 'warehouseCode' | 'status' | 'totalChecked' | 'mismatched' | 'errors' | 'jobId' | 'stockEnqueueFailures' | 'stockEnqueueHeld'> & { skippedReason: string | null }>
}
type MintsoftWebhookSweeperCronResult = ProcessMintsoftBookedInEventsResult & {
  postMaintenanceRecheck: Awaited<ReturnType<typeof runPostMaintenanceBookedInRecheck>>
  discontinuePushes: Partial<MintsoftDiscontinueRunSummary> & { error?: string }
}

export const mintsoftCronOutcomes = {
  // status: SKIPPED | SUCCEEDED | PARTIAL | FAILED; errors: number
  'mintsoft-bundle-verify': (r: MintsoftBundleVerifyResult) => enumResult(r, ['errors']),
  // status enum; errors: number; outboundHeld: number; systemicSuppressed: links left undead-lettered by a pass read as a connector-wide fault (already counted in `errors`, so the run is PARTIAL and fails: an outage handled gracefully is still an outage)
  'mintsoft-dispatch-sync': (r: WmsDispatchSweepResult) => enumResult(r, ['errors']),
  // status enum; errors: number
  'mintsoft-product-verify': (r: MintsoftProductSyncResult) => enumResult(r, ['errors']),
  // status enum; errors: number
  'mintsoft-returns-sync': (r: MintsoftReturnsSyncResult) => enumResult(r, ['errors']),
  // one result per binding: status enum and errors: number; stockEnqueueFailures: storefront stock enqueues that failed after an applied alignment (the store keeps the old quantity: an oversell window after an align-down)
  'mintsoft-stock-sync': (r: MintsoftStockSyncCronResult) => from(r, ...r.details.map((detail) => enumResult(detail, ['errors', 'stockEnqueueFailures']))),
  // failed: number (booked-in events that failed to process); stockEnqueueFailures: processed receipts whose storefront stock enqueue failed; error texts in the recheck
  // and in the discontinued-mark drain (discontinuePushes: errors, deadLettered, error)
  'mintsoft-webhook-sweeper': (r: MintsoftWebhookSweeperCronResult) => from(r, counts(r, ['failed', 'stockEnqueueFailures', 'deadLettered']), structural(r)),
}
