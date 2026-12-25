import { verifyCron } from '@/lib/cron-auth'
import { enforceCronRateLimit } from '@/lib/cron-rate-limit'
import { db } from '@/lib/db'
import { getMaintenanceModeResponse } from '@/lib/maintenance-mode'
import { isIntegrationPluginEnabled } from '@/lib/integration-plugins'
import { runCronWithLogging } from '@/lib/ops/cron-run'
import { sweepDispatchEligibleWithdrawals, sweepWithdrawalSuppressions } from '@/lib/connectors/woocommerce/sync/withdrawal'
import { drainWcOrderAdmissionRefusals } from '@/lib/connectors/woocommerce/sync/order-admission'
import { cronRunResponse } from '@/lib/ops/cron-response'
import { cronOutcome } from '@/lib/ops/cron-outcomes'

// Called by cron with Authorization: Bearer $CRON_SECRET.
export async function GET(request: Request) {
  const cronErr = await verifyCron(request)
  if (cronErr) return cronErr
  const rateLimitErr = await enforceCronRateLimit('wc-withdrawal-sweep', { request })
  if (rateLimitErr) return rateLimitErr
  const maintenance = await getMaintenanceModeResponse('cron')
  if (maintenance) return maintenance

  // Persisted through runCronWithLogging, not just returned: the installer
  // invokes cron with `curl -o /dev/null`, so a bare JSON body is discarded.
  // A broken WooCommerce credential would otherwise leave suppressed orders
  // unimported indefinitely while the job kept reporting 200.
  const { runId, result, outcomeClass, responseStatus } = await runCronWithLogging({
    jobName: 'wc-withdrawal-sweep',
    run: async () => {
      // Same kill switches as wc-reconcile. This job calls the WooCommerce API
      // and can import orders, so a stale crontab must not keep it running
      // while synchronisation is deliberately paused.
      if (!(await isIntegrationPluginEnabled('woocommerce'))) {
        return { skipped: true, reason: 'Shopping plugin disabled' }
      }
      const enabled = await db.setting.findUnique({ where: { key: 'wc_sync_enabled' } })
      if (enabled?.value !== 'true') {
        return { skipped: true, reason: 'WC sync disabled' }
      }

      // The erasure sweep (WooCommerce anonymisation, a FOURTH by-id backstop) is ALWAYS attempted after the withdrawal work below, even when that work
      // fails: a permanently unresolved withdrawal makes this job throw on every tick, and the sweep must not be starved by it. The withdrawal failure is
      // re-raised afterwards with the erasure outcome attached, so this job's status and health semantics for the withdrawal part are unchanged.
      const { runWithErasureSweepAlways } = await import('@/lib/connectors/woocommerce/sync/anonymisation-sweep')
      return await runWithErasureSweepAlways(async () => {
        const sweep = await sweepWithdrawalSuppressions()

        // o3d-rbyg round 2: and the other direction — orders IMS has ALREADY pushed, which no
        // tombstone covers because the push screen only looks at what it is about to push. This is
        // the only place that asks WooCommerce about them, and it lives HERE rather than in the
        // dispatch sweep on purpose: a storefront outage must not be able to interfere with dispatch
        // reconciliation shop-wide. It rotates a bounded slice per run (see the function's bound).
        //
        // Run AFTER the suppression sweep and independently of it: a failure to screen the dispatch
        // set must not lose the suppression sweep's work, and vice versa.
        let recon: Awaited<ReturnType<typeof sweepDispatchEligibleWithdrawals>> | null = null
        let reconError: string | null = null
        try {
          recon = await sweepDispatchEligibleWithdrawals()
        } catch (error) {
          reconError = error instanceof Error ? error.message : String(error)
          console.error('[wc-withdrawal-sweep] dispatch-eligible withdrawal screen failed:', error)
        }

        // A THIRD by-id backstop rides this job, for the same reason the two above do, and it rides this job for the same reason the withdrawal sweep
        // exists at all (o3d-tj6v r5): an order the "Import order statuses" boundary refused was
        // ACKNOWLEDGED, so WooCommerce never pushes it again, and the pull cursors have moved past
        // it. Nothing that depends on a `?modified_after=` sweep can reach it. This drain re-reads
        // each refused order BY ID and puts it back through the ordinary gated importer.
        //
        // Run even when the withdrawal sweep found nothing, and its own unresolved count is reported
        // rather than thrown: a WooCommerce outage already surfaces through the sweep above, and
        // failing this job on an order that is simply still excluded would make a correct refusal
        // look like a broken cron every fifteen minutes.
        const admissionRefusals = await drainWcOrderAdmissionRefusals()

        // A FOURTH by-id backstop: the despatches of orders first seen already completed that IMS could not book for want of stock (o3d-hqvrp.92). Bounded
        // (attempts and age); counts only, and never fails this job: an order still owed is listed under Sync > Exceptions.
        let outsideImsDespatchError: string | null = null
        let outsideImsDespatches: Awaited<ReturnType<typeof import('@/lib/connectors/woocommerce/sync/outside-ims-despatch').retryOwedOutsideImsDespatches>> | undefined
        try {
          outsideImsDespatches = await (await import('@/lib/connectors/woocommerce/sync/outside-ims-despatch')).retryOwedOutsideImsDespatches()
        } catch (error) {
          console.error('[wc-withdrawal-sweep] owed despatch retry failed:', error)
          outsideImsDespatchError = error instanceof Error ? error.message : String(error)
        }

        // A FIFTH by-id backstop: release the stock reserved for an UNPAID order once the store's own hold-stock period has passed and the store still shows it unpaid
        // (behind wc_release_unpaid_pending_reservations_enabled, off by default; read-only against the store). Bounded per run; a failure is reported below and never
        // stops the other backstops.
        let unpaidRelease: Awaited<ReturnType<typeof import('@/lib/connectors/woocommerce/sync/unpaid-reservation-release').releaseExpiredUnpaidReservations>> | undefined
        let unpaidReleaseError: string | null = null
        try {
          unpaidRelease = await (await import('@/lib/connectors/woocommerce/sync/unpaid-reservation-release')).releaseExpiredUnpaidReservations()
        } catch (error) {
          console.error('[wc-withdrawal-sweep] unpaid reservation release failed:', error)
          unpaidReleaseError = error instanceof Error ? error.message : String(error)
        }

        // Unresolved rows are orders we could not prove are safe to import. A
        // silent 200 here is exactly how a credential outage hides.
        if (sweep.unresolved > 0) {
          throw new Error(
            `${sweep.unresolved} withdrawal suppression(s) could not be resolved against WooCommerce `
            + `(scanned ${sweep.scanned}, imported ${sweep.imported}, still withdrawn ${sweep.stillWithdrawn})`,
          )
        }
        // Same rule for the dispatch screen: an unread slice means already-pushed orders went
        // unexamined this run, and the cursor was HELD rather than rotated past them. That is safe,
        // and it is exactly the state that must not report 200 for a week.
        if (reconError || (recon && recon.unresolved > 0)) {
          throw new Error(
            reconError
              ? `The dispatch-eligible withdrawal screen failed: ${reconError}`
              : `${recon?.unresolved} dispatch-eligible order(s) could not be screened against WooCommerce `
                + `(scanned ${recon?.scanned}, withdrawn ${recon?.withdrawn}, applied ${recon?.applied}) `
                + '— the rotation cursor was held, so they are re-screened next run',
          )
        }
        // The owed-despatch retry is counted, not swallowed: a run that could not retry (or whose attempts failed outright) must not answer 200.
        if (outsideImsDespatchError || (outsideImsDespatches && outsideImsDespatches.failed > 0)) {
          throw new Error(
            outsideImsDespatchError
              ? `The owed first-seen despatch retry failed: ${outsideImsDespatchError}`
              : `${outsideImsDespatches?.failed} owed first-seen despatch(es) could not be retried `
                + `(scanned ${outsideImsDespatches?.scanned}, booked ${outsideImsDespatches?.booked}, still owed ${outsideImsDespatches?.stillOwed}); they stay listed under Sync > Exceptions and are retried next run`,
          )
        }
        // Counted, not swallowed: an unpaid order whose store read or release failed is retried next run, but the run must not answer 200 for a week.
        if (unpaidReleaseError || (unpaidRelease && (unpaidRelease.failed > 0 || unpaidRelease.holdPeriodProblem))) {
          throw new Error(
            unpaidReleaseError
              ? `The release of expired unpaid-order reservations failed: ${unpaidReleaseError}`
              : unpaidRelease?.holdPeriodProblem
                ? `The unpaid-order reservation release is switched on but cannot work: ${unpaidRelease.holdPeriodProblem}`
              : `${unpaidRelease?.failed} unpaid order(s) could not be checked or released (scanned ${unpaidRelease?.scanned}, released ${unpaidRelease?.released}); they are retried next run`,
          )
        }
        return { ...sweep, dispatchScreen: recon ?? undefined, admissionRefusals, outsideImsDespatches, unpaidReservationRelease: unpaidRelease }
      })
    },
    outcomeOf: (result) => cronOutcome('wc-withdrawal-sweep', result),
  })

  return cronRunResponse({ runId, result, outcomeClass, responseStatus })
}
