/**
 * WHAT TO DO WITH AN UNSELLABLE UNIT THAT IS AT THE 3PL (switch return_condition_check_enabled). Pure, no imports, so the restock dialog can
 * show the same words the server refuses with (the dashboard hands the dialog the route the server computed, `wmsWriteOffRoute`).
 *
 * Quarantine is kept in IMS only, so a unit held at the 3PL is never quarantined: it is restocked as Sellable into the bound warehouse (which
 * also clears a refund's return in transit) and written off, promptly. WHO books the write-off depends on the binding:
 *  - ALIGNED: the binding aligns IMS to the warehouse system (ALIGN_TO_WMS) AND align-down can run (its stock-sync cron enabled, binding and connection active, alignment
 *    confirmed, an active align-down reason with an account, thresholds set, the inventory account mapped where the reason-cost rule needs
 *    it). The 3PL writes the unit off there; a later stock sync, once it has seen the same difference twice, aligns IMS down under the
 *    align-down reason. An IMS adjustment as well would be undone: the next sync books it back as a stock gain.
 *  - ALIGNED_SYNC_NOW: aligned and every static condition for align-down holds, but the connector's stock-sync cron is off. The per-binding
 *    Sync now button does not read the cron's enablement, so it CAN align down. The advice is therefore the ALIGNED one with Sync now as the
 *    trigger (not an IMS adjustment): advising a manual adjustment here would let a Sync now pressed after the 3PL's write-off and before
 *    the adjustment book the same unit off twice.
 *  - ALIGNED_MANUAL: aligned, but align-down cannot run even from Sync now (`why` names a missing binding condition, never the cron). The 3PL writes it off there AND IMS is adjusted by
 *    hand, which also clears the discrepancy.
 *  - IMS_MASTER: NOTIFICATION_ONLY or DISABLED, or the binding/connection is inactive (nothing aligns).
 *    Also a warehouse that is ONLY a binding's returns warehouse (Returns go to): the stock sync never aligns it, so nothing writes the unit off there for you. A real write-off at the 3PL and an
 *    IMS stock adjustment.
 *  - UNKNOWN: no binding known, or several that disagree. Both routes are given.
 * NOTE ON WHAT THIS MODELS. The facts are STATIC (the binding, its reason, thresholds, the job, the inventory account). A per-product hold the
 * align-down plan applies at run time (a delta beyond the thresholds, reserved stock, open goods-in, a despatch in flight, the same-difference-twice wait,
 * and the inventory-account hold, which fires only when the write-off would post to the ledger with a non-zero value) is NOT modelled: the ALIGNED
 * and ALIGNED_SYNC_NOW advice names those holds instead. Sync now needs the `settings.company` permission and an enabled connector plugin, and the
 * button is unavailable for an inactive or DISABLED binding (both IMS_MASTER here).
 * Either way the units leave at FIFO cost (the warehouse's oldest open layers), not necessarily at the returned unit's own layer.
 */

export type WmsStockMode = 'ALIGNED' | 'ALIGNED_SYNC_NOW' | 'ALIGNED_MANUAL' | 'IMS_MASTER' | 'UNKNOWN'

export type WmsWriteOffRoute = {
  mode: WmsStockMode
  /** ALIGNED_MANUAL only: why align-down cannot run. */
  why?: string
  /**
   * ALIGNED and ALIGNED_SYNC_NOW only: the reason-cost rule is on and no inventory account is mapped. Align-down then holds a write-off that would
   * post to the ledger (and an IMS adjustment is refused the same way), but not one that would not post, so it is no reason to adjust in IMS:
   * the advice says to map the account first and keeps the align route.
   */
  inventoryAccountUnmapped?: true
}

/** What decides the route for one binding, as read by the server. */
export type WmsBindingWriteOffFacts = {
  stockSyncMode: string | null | undefined
  active: boolean
  connectionActive: boolean
  alignmentConfirmed: boolean
  alignDownReason: { active: boolean; accountCode: string | null } | null
  thresholdsConfigured: boolean
  /** True when the reason-cost rule is on and no inventory account is mapped: align-down would hold the write-off. */
  inventoryAccountMissing: boolean
  /** The connector's stock-sync cron is enabled. Off does not stop the per-binding Sync now button, which does not read it. */
  stockSyncScheduled: boolean
}

/** The route for one binding. Pure. */
export function wmsWriteOffRoute(facts: WmsBindingWriteOffFacts | null | undefined): WmsWriteOffRoute {
  if (!facts) return { mode: 'UNKNOWN' }
  if (!facts.active || !facts.connectionActive) return { mode: 'IMS_MASTER' }
  if (facts.stockSyncMode === 'NOTIFICATION_ONLY' || facts.stockSyncMode === 'DISABLED') return { mode: 'IMS_MASTER' }
  if (facts.stockSyncMode !== 'ALIGN_TO_WMS') return { mode: 'UNKNOWN' }
  const why = !facts.alignmentConfirmed
    ? 'its alignment is not confirmed yet (dry run)'
    : !facts.alignDownReason
      ? 'it has no align-down reason'
      : !facts.alignDownReason.active
        ? 'its align-down reason is inactive'
        : !facts.alignDownReason.accountCode
          ? 'its align-down reason has no account'
          : !facts.thresholdsConfigured
            ? 'it needs both discrepancy thresholds (absolute and percent) set'
            : null
  if (why) return { mode: 'ALIGNED_MANUAL', why }
  const unmapped = facts.inventoryAccountMissing ? { inventoryAccountUnmapped: true as const } : {}
  return facts.stockSyncScheduled ? { mode: 'ALIGNED', ...unmapped } : { mode: 'ALIGNED_SYNC_NOW', ...unmapped }
}

/** One route for several bindings: theirs when they agree, else UNKNOWN. */
export function combineWmsWriteOffRoutes(routes: readonly WmsWriteOffRoute[]): WmsWriteOffRoute {
  if (routes.length === 0) return { mode: 'UNKNOWN' }
  const first = routes[0]
  return routes.every((r) => r.mode === first.mode && r.why === first.why && r.inventoryAccountUnmapped === first.inventoryAccountUnmapped) ? first : { mode: 'UNKNOWN' }
}

const PROMPTLY = 'Do it promptly: until it is written off the unit still counts as sellable stock.'

const ADJUST_IN_IMS = 'write it off in IMS with a stock adjustment in that warehouse (a reason mapped to your write-off account)'

const MAP_INVENTORY_ACCOUNT_FIRST = 'Map the inventory account in the accounting settings first: until it is mapped, a write-off that would post to the ledger is held by the stock sync and refused as an IMS adjustment alike. '

function routeAdvice(route: WmsWriteOffRoute): string {
  const prefix = route.inventoryAccountUnmapped ? MAP_INVENTORY_ACCOUNT_FIRST : ''
  return `${prefix}${routeAdviceBody(route)}`
}

function routeAdviceBody(route: WmsWriteOffRoute): string {
  switch (route.mode) {
    case 'ALIGNED':
      return 'This warehouse is aligned to the warehouse system, so have the 3PL write the unit off there (or confirm the warehouse system does not count it): a later stock sync, once it has seen the same difference twice, aligns IMS down and books the write-off under the binding\'s align-down reason (mapped to your write-off account). Do not also make a stock adjustment in IMS: the next sync would book it back as a stock gain, leaving an extra write-off and gain in the ledger. Align-down can still hold a difference (one larger than the thresholds, stock reserved for orders, open goods-in or a despatch not yet recorded), so if the stock does not come down, check the open discrepancies.'
    case 'ALIGNED_SYNC_NOW':
      return 'This warehouse is aligned to the warehouse system, but its scheduled stock sync is switched off, so IMS aligns down only when someone presses Sync now on the binding (on the warehouse system page under Integrations; it needs the company-settings permission, so ask an administrator if you do not have it). Have the 3PL write the unit off there (or confirm the warehouse system does not count it), then press Sync now on that binding: once it has seen the same difference on two runs (press it a second time after the first) it aligns IMS down and books the write-off under the binding\'s align-down reason (mapped to your write-off account). Do not also make a stock adjustment in IMS: Sync now would then book an extra write-off, or the unit back as a stock gain, leaving both in the ledger. Align-down can still hold a difference (one larger than the thresholds, stock reserved for orders, open goods-in or a despatch not yet recorded), so if the stock does not come down, check the open discrepancies.'
    case 'ALIGNED_MANUAL':
      return `This warehouse is aligned to the warehouse system, but its stock sync cannot write the unit off by itself, and pressing Sync now will not either (${route.why ?? 'align-down cannot run'}). Have the 3PL write the unit off there (or confirm the warehouse system does not count it), then ${ADJUST_IN_IMS}; that also clears the discrepancy.`
    case 'IMS_MASTER':
      return `IMS is the stock master for this warehouse (or its binding is inactive), so nothing books the write-off for you: have the 3PL make a real write-off in the warehouse system (or confirm it does not count the unit), and ${ADJUST_IN_IMS}.`
    default:
      return `How it is written off depends on the warehouse's binding: if its stock is aligned to the warehouse system and align-down can run, the 3PL writes it off there and a later stock sync (the scheduled job, or Sync now on the binding) books it in IMS under the align-down reason (do not also adjust in IMS); otherwise the 3PL writes it off there and you ${ADJUST_IN_IMS}.`
  }
}

/** The write-off half of the advice for a route. */
export function wmsUnsellableWriteOffAdvice(route: WmsWriteOffRoute): string {
  return `${routeAdvice(route)} The write-off is valued at FIFO (the warehouse's oldest open layers), not necessarily at the returned unit's own layer. ${PROMPTLY}`
}

/** The returns-inbox refusal for an UNSELLABLE unit held at the 3PL. */
export function wmsUnsellableReturnRefusal(route: WmsWriteOffRoute): string {
  return `This return is at the 3PL warehouse, and quarantine is kept in IMS only: the warehouse system would still count the unit, and stock alignment would book it into the bound warehouse a second time. Restock it as Sellable into the warehouse this return is staged in instead (the bound warehouse, or the binding's returns warehouse; that also clears a return in transit). ${wmsUnsellableWriteOffAdvice(route)} Nothing was recorded.`
}

/** The refund-dialog refusal for an UNSELLABLE return of units that shipped from a WMS-bound warehouse. */
export function wmsUnsellableRefundRefusal(route: WmsWriteOffRoute, returnsWarehouseCodes: readonly string[] = []): string {
  // With a returns warehouse set on the binding, the units come back there (not into the bound warehouse): name it.
  const target = returnsWarehouseCodes.length > 0
    ? `the binding's returns warehouse (${returnsWarehouseCodes.join(', ')}), where its returns are booked`
    : 'that warehouse'
  return `These units shipped from a 3PL warehouse (bound to the warehouse system), so they go back to the 3PL, and quarantine is kept in IMS only: the warehouse system would count them again and stock alignment would book them into the bound warehouse a second time. Record the refund as Sellable into ${target} (or with no stock return). ${wmsUnsellableWriteOffAdvice(route)} Nothing was recorded.`
}
