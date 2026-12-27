/**
 * NO-REFUND CLOSE OF A PARTLY SHIPPED ORDER WHOSE INVOICE IS GONE.
 *
 * An unpaid order whose revenue was deferred from its invoice (`INVOICE` basis) and whose invoice was then deleted in IMS or
 * voided in Xero has no document left to credit. If part of it already shipped, IMS refuses to cancel it (a dispatched
 * shipment is an irreversible fact) and a refund would credit an invoice that no longer exists, so before this action the
 * unshipped remainder kept its reservation and its Allocated Inventory debit for good. The owner's ruling: close it with NO
 * refund, status COMPLETED, releasing the reservation.
 *
 * This module is the ONE definition of who may be closed that way, as a pure function over facts the caller read under the order
 * lock (the action) or without it (the page, to decide whether to show the button). Nothing here reads the database.
 */

/** Statuses a partly shipped order can be closed from. A held order is released first; a finished one is not partly shipped. */
export const NO_REFUND_CLOSE_FROM_STATUSES: ReadonlySet<string> = new Set(['PROCESSING', 'ALLOCATED', 'PICKING', 'PACKING'])

export type NoRefundCloseFacts = {
  status: string
  archived: boolean
  refundStatus: string
  /** An EU withdrawal request holds the order and is not approved. */
  withdrawalUndecided: boolean
  /** A return case put the order on hold (lib/domain/returns/return-hold.ts). */
  returnCaseHold: boolean
  /** `isInvoiceGoneDeferral` of the order's deferral columns. */
  invoiceGone: boolean
  /** The order's warehouse push link, if any (state and whether the warehouse holds an order for it). */
  wmsLink: NoRefundCloseWmsLink | null
  /** Every shipment of the order. */
  shipments: ReadonlyArray<{ status: string; shipmentJournalDate: Date | string | null }>
}

/**
 * What the close needs to know about the order's warehouse push link. `dispatchedCallFloor` / `pushedAt` / `externalOrderId` are the three columns of
 * `wmsOrderMayExist` / `wmsCreateOutcomeIsAmbiguous` (lib/domain/wms/order-push-sweep.ts, which this pure module cannot import without a cycle; a test pins
 * `createNeverDispatched` to those two functions). `sentScopeDespatched` says whether the warehouse still holds anything for this order.
 */
export type NoRefundCloseWmsLink = {
  state: string
  externalOrderId: string | null
  dispatchedCallFloor: number
  pushedAt: Date | string | null
  despatchSettledAt: Date | string | null
  /** The link's scope changed locally and the change has not been sent, or it is frozen because it could not be: the warehouse's picture of this order is not IMS's. */
  scopeOpen: boolean
  /**
   * Everything the warehouse was sent (the mixed scope's lines, or a whole-order push's sent lines) has been despatched, per component requirement, by the
   * shipments the link's own despatch applications name (`wmsSentScopeDespatched`). False when that cannot be proven.
   */
  sentScopeDespatched: boolean
}

/** No warehouse order exists AND no create was ever dispatched (same answer as `!wmsOrderMayExist && !wmsCreateOutcomeIsAmbiguous`). */
export function createNeverDispatched(link: Pick<NoRefundCloseWmsLink, 'externalOrderId' | 'dispatchedCallFloor' | 'pushedAt'>): boolean {
  return link.externalOrderId === null && link.pushedAt === null && link.dispatchedCallFloor === 0
}

/**
 * Has the link's scope a change that has not reached the warehouse (or could not be taken)? The ONE rule the no-refund close and the completed-order
 * leftovers release share. A frozen scope, a live amend lease and an unsafe line snapshot always count. `scopeDirtyAt` counts ONLY for a MIXED link: every
 * shipment writer (a despatch included) sets it, and only the amend pass clears it, which with the mixed-warehouse switch off, or once the order is out of
 * the statuses the pass selects, never happens for a whole-order link, so there it is permanently set after a despatch and says nothing about what the
 * warehouse holds. (Whether everything sent was despatched is judged separately, from the despatch records.)
 *
 * An unsafe line snapshot normally counts, but NOT for the one that a create or adoption leaves behind (no trusted read-back of the warehouse's line ids,
 * `lineSnapshotToken` null, no live lease) once `sentScopeDespatched` proves the warehouse despatched everything that was sent: the mark only says the
 * recorded warehouse line ids cannot be trusted, nothing is left at the warehouse to pick, and nothing else ever clears it after a despatch, so counting it
 * would refuse the order for good. An amend of unknown outcome keeps a token (its quantities may differ from what IMS recorded) and always counts; so does a
 * live lease, a frozen scope, and everything when `sentScopeDespatched` is false (partial or unproven despatch).
 */
export function warehouseScopeOpen(
  link: { scopeMode: string | null; scopeDirtyAt: Date | null; scopeFrozenAt: Date | null; amendLeaseOwner: string | null; amendLeaseExpiresAt: Date | null; lineSnapshotUnsafeAt: Date | null; lineSnapshotToken?: string | null },
  now: Date = new Date(),
  sentScopeDespatched = false,
): boolean {
  const leaseLive = link.amendLeaseOwner !== null && link.amendLeaseExpiresAt !== null && link.amendLeaseExpiresAt > now
  const unsafeSnapshotBlocks = link.lineSnapshotUnsafeAt !== null
    && !(sentScopeDespatched && !leaseLive && link.lineSnapshotToken === null && link.amendLeaseExpiresAt === null)
  return link.scopeFrozenAt !== null
    || unsafeSnapshotBlocks
    || leaseLive
    || (link.scopeMode === 'MIXED' && link.scopeDirtyAt !== null)
}

export type NoRefundCloseAssessment = { eligible: true } | { eligible: false; reason: string }

/**
 * Is the warehouse order behind this link proven FINISHED, so that the warehouse can no longer pick goods for the order? The one repo rule for it
 * (the no-refund close and the completed-order leftovers release share it). Eligible = finished or nothing live: CANCELLED at the warehouse, a failed
 * or parked push that provably created nothing, or a SYNCED / MERGED order whose whole sent scope was despatched and applied with no unsent scope change.
 * Everything else (an order still open there, a create in flight or of unknown outcome, an unfinished despatch, a changed scope) is "may still pick".
 */
export function assessWarehouseOrderFinished(link: NoRefundCloseWmsLink, thenDo = 'close the order here'): NoRefundCloseAssessment {
  // CANCELLED: the warehouse order was withdrawn. VALIDATION_FAILED / DEAD_LETTER leave nothing behind ONLY when no warehouse order exists and no create was
  // ever dispatched: the push sweep also parks DEAD_LETTER when a real warehouse order may exist (a cancel it could not confirm, a merged or foreign id, an exhausted
  // verify), and a closed order leaves the dispatch poll, so a later despatch would never be seen.
  if (link.state === 'CANCELLED') return { eligible: true }
  if (link.state === 'VALIDATION_FAILED' || link.state === 'DEAD_LETTER') {
    if (createNeverDispatched(link)) return { eligible: true }
    return {
      eligible: false,
      reason: 'The warehouse push for this order failed or was parked, but it may already have created an order there (an id is recorded, a create was dispatched, or a cancel was not confirmed). Check with the warehouse first: if it holds no order for this one, cancel or clear the push, then ' + thenDo + '.',
    }
  }
  // SYNCED / MERGED with the warehouse's part despatched and applied: nothing more will come from it and IMS never cancels it there, so it is not "live"
  // unless the scope changed or part of it is still undespatched.
  if ((link.state === 'SYNCED' || link.state === 'MERGED') && link.sentScopeDespatched && !link.scopeOpen) return { eligible: true }
  return {
    eligible: false,
    reason: link.despatchSettledAt || link.sentScopeDespatched || link.scopeOpen
      ? 'IMS cannot show that everything the warehouse was sent has been despatched (part of it is undespatched, the sent scope changed afterwards, or the despatch was not recorded against this order). Check with the warehouse first, then ' + thenDo + '.'
      : 'The warehouse still holds an order for this one that has not finished despatching, and the part not despatched would stay live there. Let the warehouse finish it, or have it cancelled at the warehouse, then ' + thenDo + '.',
  }
}

/** The `action` of the activity-log entry the close writes. It is only the entry the operator reads: a repeated close is recognised by the durable `noRefundClosedAt` column, not by this row. */
export const NO_REFUND_CLOSE_ACTION = 'closed_without_refund_invoice_gone'

export const NO_REFUND_CLOSE_WITHDRAWAL_REFUSAL =
  'This order is under an EU withdrawal hold, so it cannot be closed without a refund. If the request was rejected or otherwise resolved, use Release withdrawal hold on the order, then close it. If it is not decided yet, decide it in WooCommerce first.'

export function assessNoRefundClose(facts: NoRefundCloseFacts): NoRefundCloseAssessment {
  if (facts.archived) return { eligible: false, reason: 'This order is archived; unarchive it before closing it.' }
  // Before the status: a held order is told what releasing the hold depends on.
  if (facts.withdrawalUndecided) return { eligible: false, reason: NO_REFUND_CLOSE_WITHDRAWAL_REFUSAL }
  if (!NO_REFUND_CLOSE_FROM_STATUSES.has(facts.status)) {
    return {
      eligible: false,
      reason: facts.status === 'ON_HOLD'
        ? facts.returnCaseHold
          ? 'This order is on hold for a return case. Withdraw the return case on its case page, which releases the hold, then close it. A case that can no longer be withdrawn releases the hold once a refund has taken its units off the order: request that refund from the case first.'
          : 'This order is on hold. Release the hold first, then close it.'
        : `This order is ${facts.status}; only a partly shipped order that is still being fulfilled can be closed without a refund.`,
    }
  }
  if (!facts.invoiceGone) {
    return {
      eligible: false,
      reason: 'Closing without a refund is only for an order whose accounting invoice has been voided or deleted. This order\'s invoice still stands (or was never deferred from), so credit it with a refund instead.',
    }
  }
  if (facts.refundStatus === 'FULL') return { eligible: false, reason: 'This order has already been refunded in full.' }
  const dispatched = facts.shipments.filter((shipment) => shipment.status === 'SHIPPED')
  if (dispatched.length === 0) return { eligible: false, reason: 'Nothing on this order has shipped yet, so it can be cancelled instead (no refund needed once the invoice is gone).' }
  if (dispatched.some((shipment) => shipment.shipmentJournalDate == null)) {
    return { eligible: false, reason: 'A shipment of this order has been dispatched but its accounting has not been journaled yet. Close the order after the daily accounting run has journaled that shipment.' }
  }
  if (facts.shipments.some((shipment) => shipment.status === 'PICKING' || shipment.status === 'PACKED')) {
    return { eligible: false, reason: 'A shipment of this order is being picked or packed. Dispatch it, or reopen it for repack and discard it, then close the order.' }
  }
  const link = facts.wmsLink
  if (link) {
    const finished = assessWarehouseOrderFinished(link)
    if (!finished.eligible) return finished
  }
  return { eligible: true }
}

