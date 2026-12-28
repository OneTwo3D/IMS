import { verifyCron } from '@/lib/cron-auth'
import { enforceCronRateLimit } from '@/lib/cron-rate-limit'
import { getMaintenanceModeResponse } from '@/lib/maintenance-mode'
import { processRefundReservationReleaseOutbox, processRefundUnmatchedWarningOutbox } from '@/lib/domain/sales/refund-reservation-release-outbox'
import { finishCaseShopPayments } from '@/lib/domain/returns/case-shop-payment-rest'
import { retryWaitingRefundAccounting } from '@/lib/domain/sales/waiting-refund-retry'
import { cronResultResponse } from '@/lib/ops/cron-response'
import { cronOutcome } from '@/lib/ops/cron-outcomes'

// o3d-67y: durable backstop for post-refund stock-reservation release. Unconditional
// (no accounting/WMS connector dependency) — re-running allocation is a pure internal
// stock operation, so this drain must run on every store regardless of which
// integrations are enabled. Idempotent: a job whose reservation was already released
// by the immediate post-refund attempt is a harmless no-op; a job left behind by a
// post-commit throw or a crash recovers here.
export async function GET(request: Request) {
  const cronErr = await verifyCron(request)
  if (cronErr) return cronErr
  const rateLimitErr = await enforceCronRateLimit('refund-reservation-release', { request })
  if (rateLimitErr) return rateLimitErr
  const maintenance = await getMaintenanceModeResponse('cron')
  if (maintenance) return maintenance

  // FIRST: finish the refunds whose accounting is still owed (a success releases their reservations at once). A throw
  // here must not stop the drain below.
  const accountingRetry = await retryWaitingRefundAccounting().catch((error: unknown) => {
    console.error('[refund] the automatic refund accounting retry did not run', error)
    return { attempted: 0, succeeded: 0, refused: 0, error: 'the automatic refund accounting retry did not run' }
  })
  // Return case refunds a shop refund or a person paid, stopped before their entries or their second request. A throw must not stop the drain.
  const shopPayments = await finishCaseShopPayments().catch((error: unknown) => {
    console.error('[return-cases] unfinished shop payments were not completed', error)
    return { queued: 0, requested: 0, failed: 0, waiting: 0, error: 'unfinished shop payments were not completed' }
  })
  const release = await processRefundReservationReleaseOutbox()
  // Separate row/duty: deliver durable unmatched-refund-line WARNINGs without re-running allocation (r10).
  const unmatchedWarnings = await processRefundUnmatchedWarningOutbox()
  const body = { accountingRetry, shopPayments, release, unmatchedWarnings }
  return cronResultResponse(body, { outcomeClass: cronOutcome('refund-reservation-release', body) })
}
