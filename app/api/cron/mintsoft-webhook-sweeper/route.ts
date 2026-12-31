import { withMintsoftNoLogin } from '@/lib/connectors/mintsoft/api/auth-no-login'
import { verifyCron } from '@/lib/cron-auth'
import { enforceCronRateLimit } from '@/lib/cron-rate-limit'
import { enqueueMintsoftBookedInRecheckForAsn, sweepUnprocessedMintsoftBookedInEvents } from '@/lib/jobs/wms/process-mintsoft-booked-in-event'
import { runPostMaintenanceBookedInRecheck } from '@/lib/domain/wms/post-maintenance-recheck'
import { processMintsoftProductDiscontinueJobs } from '@/lib/connectors/mintsoft/sync/product-discontinue-jobs'
import { getMaintenanceModeResponse } from '@/lib/maintenance-mode'
import { isIntegrationPluginEnabled } from '@/lib/integration-plugins'
import { cronResultResponse, cronSkippedResponse } from '@/lib/ops/cron-response'
import { cronOutcome } from '@/lib/ops/cron-outcomes'

export async function GET(request: Request) {
  const cronErr = await verifyCron(request)
  if (cronErr) return cronErr
  const rateLimitErr = await enforceCronRateLimit('mintsoft-webhook-sweeper', { request })
  if (rateLimitErr) return rateLimitErr

  const maintenance = await getMaintenanceModeResponse('cron')
  if (maintenance) return maintenance

  if (!(await isIntegrationPluginEnabled('mintsoft'))) {
    return cronSkippedResponse('Mintsoft plugin disabled')
  }

  // o3d-hl8l r4: drain the post-maintenance re-check BEFORE the ordinary sweep. A callback refused
  // by the maintenance fence left no row, so the sweep below — which drains rows that exist — cannot
  // reach it; this recreates the trigger for every open ASN (both purchase-order and stock-transfer)
  // and the sweep then processes what it created. Hosted here rather than on the watchdog because
  // this job is `defaultEnabled: true` and runs every five minutes, so the recovery holds on an
  // installation that has configured nothing.
  const recheck = await withMintsoftNoLogin(() => runPostMaintenanceBookedInRecheck('mintsoft', {
    recheckAsn: (externalAsnId, options) => enqueueMintsoftBookedInRecheckForAsn(externalAsnId, options),
  }))

  const result = await withMintsoftNoLogin(() => sweepUnprocessedMintsoftBookedInEvents())
  // The discontinued marks owed by products archived in IMS, or back from it. Its own failure does not lose the sweep's result.
  const discontinuePushes = await processMintsoftProductDiscontinueJobs()
    .catch((error: unknown) => ({ error: error instanceof Error ? error.message : String(error) }))
  const body = { ...result, postMaintenanceRecheck: recheck, discontinuePushes }
  return cronResultResponse(body, { outcomeClass: cronOutcome('mintsoft-webhook-sweeper', body) })
}
