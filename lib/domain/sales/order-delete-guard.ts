import { handPostedSalesInvoiceRefusalWhere, HAND_POST_RECORDED_REFUSAL } from '@/lib/domain/accounting/verify-absent'
import { withLedgerCheck } from '@/lib/domain/accounting/hand-post-instruction'
import { parseAllocationDebitPasses } from '@/lib/domain/accounting/allocation-debit-passes'
import type { Prisma } from '@/app/generated/prisma/client'
import { findDurableShadowRecords, type ShadowSubjectQuery } from '@/lib/domain/outbound-shadow/durable-evidence'
import { findOrderWarehouseShadowRecords, warehouseCreateObligationUnrecorded } from '@/lib/connectors/wms/producer-seam'
import { WMS_LOOKUP_CONFIRMED_ABSENT } from '@/lib/domain/wms/order-status-sweep'
import { provesNoRemoteWmsCall } from '@/lib/domain/wms/order-push-sweep'
import {
  MAY_HAVE_REACHED_LEDGER_WHERE,
  ledgerStanding,
  type LedgerStanding,
} from '@/lib/domain/accounting/ledger-standing'
import {
  UNRESOLVED_WC_ORDER_ROW_DESCRIPTIONS,
  UNRESOLVED_WC_ORDER_ROW_FAMILIES,
  unresolvedWcOrderRowWhere,
} from '@/lib/domain/sales/wc-sync-row-families'
import {
  DAILY_BATCH_REFERENCE_TYPE,
  EXTERNAL_DOCUMENT_EVIDENCE_REFERENCE_TYPES,
  SALES_ORDER_REFERENCE_TYPE,
  SHIPMENT_REFERENCE_TYPE,
} from '@/lib/domain/accounting/external-document-evidence'

/**
 * o3d-5r8 — hard-delete safety for sales orders.
 *
 * A hard delete removes the ONLY thing in IMS that points at whatever the posting
 * workers already put (or are about to put) in an external system. Once the order row
 * is gone there is no order id to reconcile against, no allocation to reverse, and the
 * back-reference writes fail silently — the external ledger/WMS keeps a document that
 * IMS can no longer see, let alone reverse.
 *
 * The protocol is: every worker that makes a remote call for an order must first CLAIM
 * that work in a row the deleter can see, taking the order's row lock so the claim and
 * the delete serialise. The deleter then takes the same lock and refuses while any claim
 * is live. The two claim rows are:
 *
 *  - AccountingSyncLog — written at enqueue time (queueAccountingSync), i.e. strictly
 *    before any remote call, and stays PENDING → PROCESSING → SYNCED for the whole flight.
 *    A live row therefore covers both "queued", "in flight" and "already posted".
 *  - WmsOrderPushLink — until o3d-5r8 the WMS create pass had NO such row before its
 *    remote call (the link was written only AFTER pushOrder returned), so the push sweep
 *    now claims the link under the order lock before calling the WMS.
 *
 * Daily batches (A1 revenue deferral / A2 inventory allocation / B shipment revenue+COGS)
 * are keyed by `referenceType='DailyBatch'` and a synthetic `<group>-<date>[-<8 hex digest>]`
 * referenceId, NOT by order id, so they cannot be found by an order-id lookup. They are
 * detected here from the batch reference the daily sync STAMPED on the row when it staged it
 * (revenueDeferredBatchRef / inventoryAllocatedBatchRef / Shipment.shipmentJournalBatchRef),
 * falling back for pre-o3d-0qoo rows to re-deriving that reference from the stage stamp
 * beside it (revenueDeferredDate / inventoryAllocatedDate / shipmentJournalDate).
 *
 * NOTE: this module only REFUSES. It does not reverse anything. Reversal semantics for
 * an already-posted A2 (so an allocated order can be withdrawn from the ledger rather
 * than merely protected from deletion) are tracked separately.
 */

/*
 * Which sync-log rows must block an irreversible delete: every row that MAY HAVE REACHED THE LEDGER
 * (`MAY_HAVE_REACHED_LEDGER_WHERE` in lib/domain/accounting/ledger-standing.ts) - everything except a
 * row PROVEN never to have been sent. (o3d-1e7sl / o3d-f709: this used to be a status list plus a
 * "carries an external id" arm, and a CANCELLED row without an id fell through both.)
 *
 * PENDING / PROCESSING / SYNCED are "queued, in flight, or already in the external ledger" —
 * obviously blocking.
 *
 * FAILED is here too (o3d-ju8t), because it does NOT mean "nothing was posted". The accounting
 * processors make the REMOTE CALL BEFORE persisting SYNCED and the externalTransactionId: see
 * lib/connectors/xero/sync-processor.ts, where processEntry posts and only then opens the
 * transaction that records the result. An exception in that persistence window is caught and the
 * same row can later terminalise as FAILED — with a real document sitting in the ledger.
 *
 * So FAILED spans two genuinely different situations, "rejected before any remote mutation" and
 * "remote document exists, writeback failed", and nothing durable distinguishes them today.
 * Treating it as proof of the first is reading absence of a success marker as a positive fact
 * about the external system, on a path that cannot be undone. It fails closed instead.
 *
 * The cost is that an order whose accounting genuinely failed pre-call cannot be hard-deleted
 * until someone resolves the row. That is the right side to err on for an irreversible
 * operation, and the blocker message says so. Recording pre-call rejection distinctly — so it
 * can be safely ignored here — is the rest of o3d-ju8t.
 */

/**
 * o3d-v7sy — the reference types this guard reads as evidence, re-exported from the constant
 * retention's exemption is keyed on.
 *
 * Every AccountingSyncLog query below is written with one of these three identifiers rather than a
 * string literal, so a fourth reference type cannot be added to this guard without joining the set
 * retention refuses to delete. Deleting a row this guard would have blocked on does not make it
 * fail — it makes it PERMIT an irreversible hard delete and strand the document.
 */
export const DELETE_GUARD_EVIDENCE_REFERENCE_TYPES = EXTERNAL_DOCUMENT_EVIDENCE_REFERENCE_TYPES

export type SalesOrderDeleteBlocker = {
  code:
    | 'wms_order_push_link'
    | 'wms_order_status_snapshot'
    | 'committed_shipment'
    | 'accounting_sync_live'
    // A durable shadow record (outbound_shadow_writes) for this order or its batch journals, read after the sync row itself has expired.
    | 'accounting_shadow_recorded'
    // A durable shadow record of the warehouse create, read when the order has no push link (the producer-side hold writes none).
    | 'wms_shadow_recorded'
    // A paid order with no push link and no shadow record while the warehouse is held: the record may have failed to write.
    | 'wms_create_unrecorded'
    | 'accounting_document_exists'
    | 'daily_batch_staged'
    | 'parked_refund'
    // o3d-272i: an invoice waiting for its WooCommerce number is not a parked refund, and the
    // operator must not be sent to the refund recovery inbox to look for it.
    | 'held_sales_invoice'
    // o3d-272i, THE FAIL-CLOSED BRANCH. `unresolvedWcOrderRowWhere` admits exactly the families
    // named in UNRESOLVED_WC_ORDER_ROW_FAMILIES, and every one of them has a description, so this
    // code is unreachable while that holds. It exists because the alternative to "unreachable" here
    // is "silently not a blocker": if the predicate ever widened — a clause dropped, a family added
    // without a description — a row it admitted would otherwise be read, matched against no known
    // family, and stepped over. A delete that proceeds because nothing recognised the evidence is
    // exactly the outcome this guard exists to prevent, so an unrecognised admitted row BLOCKS.
    | 'unresolved_wc_sync_row'
    // An order a webshop checkout made: its checkout holds the record of the payment, also while the money is still being taken.
    | 'webshop_checkout_order'
  message: string
}

/**
 * `YYYY-MM-DD` key for a daily-batch stage stamp. Mirrors the accounting invariant
 * suite's dateKey so both derive the same batch reference from the same stamp.
 */
export function dailyBatchDateKey(value: Date | string | null | undefined): string | null {
  if (!value) return null
  const date = typeof value === 'string' ? new Date(value) : value
  if (Number.isNaN(date.getTime())) return null
  return date.toISOString().slice(0, 10)
}

/**
 * Prisma `where` fragment matching the daily-batch referenceId a row was staged into.
 *
 * o3d-0qoo — TWO sources, and the match is their UNION:
 *
 *  - `persistedReferenceId`: the exact referenceId the daily sync stamped on the row inside
 *    the same transaction as the stage stamp. This is the reliable one, and the only one
 *    that survives a run crossing UTC midnight: both daily-sync implementations capture the
 *    batch date ONCE at run start and write the stage stamps with later new Date() calls, so
 *    a batch keyed A2-2026-07-20-<digest> can leave a stamp of 2026-07-21T00:0x:xxZ behind.
 *  - the derived shapes, in both forms that exist in the wild: the bare `<group>-<date>`
 *    (no digest) and the digest-suffixed `<group>-<date>-<8 hex>` Xero's
 *    buildDailyBatchReferenceId writes. Pre-migration rows have no persisted ref, so this is
 *    all they have.
 *
 * The union — rather than "persisted, else derived" — is deliberate. This guard's job is to
 * REFUSE an irreversible delete, so it must never match a strictly smaller set than it did
 * before the column existed; a persisted ref that somehow disagreed with a real log would
 * otherwise open exactly the hole this closes. Over-matching costs a false blocker, which an
 * operator can investigate. Under-matching costs a journal nothing can take back out.
 *
 * Returns null only when the row was never staged into that batch at all.
 */
export function dailyBatchReferenceWhere(
  group: 'A1' | 'A2' | 'B',
  stagedAt: Date | string | null | undefined,
  persistedReferenceId?: string | null,
): Prisma.AccountingSyncLogWhereInput | null {
  const alternatives: Prisma.AccountingSyncLogWhereInput[] = []
  if (persistedReferenceId) alternatives.push({ referenceId: persistedReferenceId })
  const key = dailyBatchDateKey(stagedAt)
  if (key) {
    const bare = `${group}-${key}`
    alternatives.push({ referenceId: bare }, { referenceId: { startsWith: `${bare}-` } })
  }
  if (alternatives.length === 0) return null
  return { OR: alternatives }
}

export type SalesOrderDeleteStageStamps = {
  revenueDeferredDate: Date | null
  inventoryAllocatedDate: Date | null
  // o3d-0qoo: the exact batch referenceIds, required rather than optional so that a caller
  // that forgets to select them fails to compile instead of silently falling back to the
  // derive-from-stamp path this issue exists to stop relying on.
  revenueDeferredBatchRef: string | null
  inventoryAllocatedBatchRef: string | null
  /**
   * o3d-i0o6 r2 — THE A2 JOURNAL'S OWN ROW ID, BECAUSE THE STAMP AND THE REF BOTH COME OFF.
   *
   * The A2 batch is DailyBatch-keyed, so it can only be reached from here through something the
   * order still carries — and until now that was the stamp and the batch ref, which are cleared
   * TOGETHER by the declared allocation rewrite (`resetAllocationAccountingIfStaged`) on an order
   * whose debit is standing. It clears them on purpose, so Group A2 comes back and posts the
   * increment, and it deliberately keeps the amount and this id. In that state the two-alternative
   * lookup below matched nothing at all, `dailyBatchReferenceWhere` returned null, the A2 blocker
   * was skipped, and an order whose value is sitting in a SYNCED batch journal could be HARD
   * DELETED — taking with it the only local record of the debit.
   *
   * The stamp says whether A2 still has work to do. WHICH JOURNAL CARRIES THIS ORDER'S POUNDS is a
   * different fact and this is the column that holds it, so it is what the blocker asks.
   *
   * Required, not optional, for the same reason the batch refs are: a caller that forgets to select
   * it must fail to compile rather than silently fall back to the stamp-derived path.
   */
  allocationBatchSyncLogId: string | null
  /**
   * o3d-i0o6 r3 (Codex HIGH 4) — AND THE JOURNALS OF EVERY *EARLIER* A2 PASS, WHICH THE TWO FIELDS
   * ABOVE FORGET.
   *
   * r2 closed the case where the stamp and the batch ref come off and the recorded journal id stays.
   * It did not close the one where there are SEVERAL journals: an incremental A2 pass OVERWRITES
   * both the batch ref and the journal id, so an order debited £50 under J1 and then £5 under J2
   * carries only J2. Let J2 be cancelled, rounded away (a pass whose window total was not positive
   * records no journal at all and NULLS the id) or simply absent, and the A2 blocker looked for
   * nothing — while J1 sits SYNCED in the ledger carrying £50 of this order's value. The order was
   * hard-deletable, and the delete takes the only local record of that £50 with it.
   *
   * This is the r3 root defect wearing a different hat — the latest pass overwriting the history —
   * so it is answered with the same evidence rather than a second predicate: every pass's own
   * journal id and batch reference, from `SalesOrder.allocationBatchPasses`. Nothing here reads a
   * snapshot field, so it does not matter that one connector's A2 snapshots carry a posted unit cost
   * and another's do not; the blocker is about journals, and every connector records those.
   *
   * Required, not optional, for the same reason the batch refs are: a caller that forgets to select
   * it must fail to compile rather than silently fall back to the latest-pass path.
   */
  allocationBatchPasses: unknown
}

/**
 * The sentence for a durable shadow record. Standing-accurate: a shadow says IMS did not send the posting, NOT that the document
 * is absent, so it is UNPROVEN and the instruction about reversing is conditional on the document existing.
 */
function describeDurableShadowBlocker(operations: readonly string[], what = 'accounting document'): string {
  const named = [...new Set(operations)].sort().join(', ')
  return `Cannot delete an order whose ${what} IMS recorded as a SHADOW instead of sending (${named}). `
    + 'The shadow record is kept after the sync log entry has expired, and it says nothing about whether the document exists: the writer that owns this '
    + 'operation in the current phase may have posted it, so its presence in the accounting system is UNPROVEN. Check the accounting system for it. '
    + 'If it exists there, it needs an explicit reversal or credit note; either way cancel the order instead of deleting it, which keeps the record.'
}

/**
 * Returns the reason a sales order must NOT be hard-deleted, or null when no external
 * document (or in-flight claim for one) references it.
 *
 * MUST be called inside the same transaction that takes the order's row lock and
 * performs the delete — the whole point is that a worker cannot slip a claim in between
 * the check and the delete.
 */
export async function findSalesOrderDeleteBlocker(
  tx: Prisma.TransactionClient,
  orderId: string,
  stamps: SalesOrderDeleteStageStamps,
): Promise<SalesOrderDeleteBlocker | null> {
  // Blockers are COLLECTED, not returned on first hit (o3d-eu0r r2). Several can apply at once —
  // a WMS snapshot alongside a PROCESSING or FAILED accounting row is ordinary — and the remedies
  // are NOT interchangeable. Returning the WMS one first told an operator to cancel while an
  // accounting call was still in flight or its outcome unknown, which is exactly how a cancelled
  // IMS order ends up with a live invoice in the ledger. They are ranked below by how severe the
  // required remedy is, so the operator is always told the most binding thing first.
  const blockers: SalesOrderDeleteBlocker[] = []

  // 0. Durable external-document markers, checked FIRST because they are the only evidence here
  // that survives retention (o3d-v7sy). Everything else in this guard reads AccountingSyncLog,
  // and purgeExpiredData deletes those rows past the retention window (six months by default).
  // An old order can therefore hold a real invoice in the external ledger, have no retained sync
  // row, and pass every other check — hard-deleted, stranding the document with no IMS order
  // behind it. accountingInvoiceId lives on the order itself and is never purged.
  //
  // accountingInvoiceId ONLY — deliberately NOT invoicedAt. generateInvoiceNumber sets invoicedAt
  // when it merely assigns a LOCAL invoice number (app/actions/sales.ts ~2680), and that action is
  // available even with accounting sync disabled. Treating it as external-post evidence would make
  // an otherwise deletable order with no payments, no sync logs and no accounting document
  // permanently undeletable.
  const invoiced = await tx.salesOrder.findUnique({
    where: { id: orderId },
    select: { accountingInvoiceId: true },
  })
  if (invoiced?.accountingInvoiceId) {
    blockers.push({
      code: 'accounting_document_exists',
      message:
        withLedgerCheck(`Cannot delete an order with an accounting document already posted `
        + `(invoice ${invoiced.accountingInvoiceId}). It needs an explicit reversal or credit note `
        + `in the accounting system first — cancelling the order does NOT reverse a posted invoice.`),
    })
  }

  // 1a. A WMS status snapshot is independent evidence that the warehouse holds this order
  // (o3d-eu0r). WmsOrderStatusSnapshot is populated by looking storefront-linked orders up in
  // the WMS, so it can carry a confirmed externalOrderId with NO push link — an order the WMS
  // knows about that this IMS never pushed. Worse, its FK is onDelete: Cascade, so deleting the
  // order silently erases the only local record that the remote order exists.
  //
  // order-status-sweep writes an empty externalOrderId in TWO different situations, and only one
  // of them is safe to delete on:
  //   - an AUTHORITATIVE lookup that found no such order  -> lastError = WMS_LOOKUP_NOT_FOUND
  //   - a lookup that ERRORED                             -> lastError = the exception message
  // Nothing ever removes either row. Blocking on both made an order that never reached the WMS
  // permanently undeletable; blocking on neither lets a genuine remote order be orphaned when the
  // lookup merely failed. So: positive evidence blocks, an authoritative MISSING does not, and
  // anything else — an error, or no marker at all — FAILS CLOSED (o3d-eu0r).
  //
  // STILL OPEN (o3d-x9nc): fetchOrderStatus returns null for BOTH "definitively absent" and
  // "ambiguous" (several merged candidates matching one reference), so both land on the same
  // WMS_LOOKUP_NOT_FOUND placeholder and an ambiguous result is still read as safe to delete.
  // Distinguishing them needs a persisted tri-state outcome rather than this lastError literal,
  // which is a stopgap — two files agreeing on a string, which is why it is exported rather than
  // duplicated.
  const snapshot = await tx.wmsOrderStatusSnapshot.findUnique({
    where: { orderId },
    select: {
      connectorLabel: true,
      externalOrderNumber: true,
      externalOrderId: true,
      statusLabel: true,
      lastError: true,
    },
  })
  if (snapshot && !snapshot.externalOrderId && snapshot.lastError !== WMS_LOOKUP_CONFIRMED_ABSENT) {
    blockers.push({
      code: 'wms_order_status_snapshot',
      message:
        `Cannot delete an order whose ${snapshot.connectorLabel} status lookup did not complete `
        + `(${snapshot.lastError ?? 'no result recorded'}). Until a lookup authoritatively reports the `
        + 'order is absent, it may still exist in the warehouse — re-run the status sweep, then retry.',
    })
  }
  if (snapshot?.externalOrderId) {
    const ref = snapshot.externalOrderNumber || snapshot.externalOrderId
    blockers.push({
      code: 'wms_order_status_snapshot',
      message:
        `Cannot delete an order the warehouse management system already holds `
        + `(${snapshot.connectorLabel} order ${ref}, ${snapshot.statusLabel}). Cancel the order instead `
        + 'so the WMS order is withdrawn — deleting would erase the only local record of it.',
    })
  }

  // 1b. WMS push link. The link row is the push sweep's claim: it exists from immediately before
  // the remote create until the order is withdrawn, so ANY link means the WMS may hold
  // (or be about to be handed) this order.
  //
  // ONE EXCEPTION (o3d-92fu): a VALIDATION_FAILED disposition the push sweep CREATED — no link
  // existed, so nothing had been claimed and buildPushInput threw on local data (a line with no
  // SKU) before pushOrder could be invoked. Without it, a purely local data error made an order
  // permanently undeletable: the failure aged into DEAD_LETTER, which this guard blocks on and
  // which the create pass will never retry.
  //
  // THE RULE IS NOT "attempts === 0" (o3d-2k5r). Read that way, this guard hard-deleted orders the
  // warehouse was fulfilling: claimForCreate writes its PENDING_CREATE claim at the schema default
  // of attempts 0 BEFORE the remote call, the increment that would record the call lives in a catch
  // whose write is `.catch(() => {})`-swallowed and does not run at all on a process kill, and the
  // disposition write then converted that claim while preserving attempts 0. Absence of a marker
  // was being read as a positive answer about a remote system.
  //
  // ONLY AN ABSENT LINK PROVES NOTHING WAS CALLED. Any pre-existing link — including a bare
  // PENDING_CREATE claim — is AMBIGUOUS, and the rule that says so lives in one place, next to the
  // writer that has to uphold it, so this reader cannot re-derive a weaker one.
  const pushLink = await tx.wmsOrderPushLink.findUnique({
    where: { orderId },
    select: { state: true, externalOrderNumber: true, externalOrderId: true, dispatchedCallFloor: true, pushedAt: true },
  })
  if (pushLink && !provesNoRemoteWmsCall(pushLink)) {
    const ref = pushLink.externalOrderNumber ?? pushLink.externalOrderId
    // Name what actually blocks. Citing `attempts` alone printed "0 push attempts were made" for a
    // link carrying a real WMS order id — a refusal whose own reason argued for the delete.
    const evidence = ref
      ? `WMS order ${ref}`
      : pushLink.pushedAt
        ? 'a push to the warehouse is recorded against it'
        : `${pushLink.dispatchedCallFloor} create call(s) to the warehouse may already have been dispatched`
    blockers.push({
      code: 'wms_order_push_link',
      message: pushLink.state === 'AMBIGUOUS_CREATE'
        // o3d-2k5r r4: its own message, because the generic one prescribes a remedy that cannot be
        // performed here. "Cancel the order so the WMS order is withdrawn" needs an external id to
        // withdraw, and the defining feature of this state is that IMS never learned one — a cancel
        // would report success having withdrawn nothing.
        ? 'Cannot delete an order whose WMS create was dispatched with no recorded outcome '
          + `(push state ${pushLink.state}). The warehouse may be holding an order for it under a `
          + 'reference IMS never learned, so a cancel here would withdraw nothing. Resolve it in the '
          + 'WMS first — the push chip carries the reference to search for and what to do with what '
          + 'you find.'
        : pushLink.state === 'VALIDATION_FAILED'
        ? `Cannot delete an order that may already have reached the warehouse management system `
          + `(${evidence}, and its payload only became invalid afterwards). A failed or unfinished push `
          + 'does not prove nothing was created — cancel the order instead so the WMS order is withdrawn.'
        : `Cannot delete an order that has been claimed for or sent to the warehouse management system `
          + `(push state ${pushLink.state}${ref ? `, WMS order ${ref}` : ''}). Cancel the order instead so the WMS order is withdrawn.`,
    })
  }

  // THE WAREHOUSE SHADOW. While the producer-side hold stands for the warehouse the push sweep records a SHADOW of the order create instead
  // of making a link, so "no push link" no longer proves that nothing was called: the writer that owns order creation in this phase (the
  // bridge) may well have created the warehouse order. The durable record is the evidence IMS has, and an irreversible delete refuses on it.
  // Asked only when the hold is enforced for the warehouse (switch off: nothing here changes, byte for byte), and a read that cannot be made
  // throws rather than reading as "none recorded".
  if (!pushLink) {
    const warehouseShadows = await findOrderWarehouseShadowRecords(tx, orderId)
    if (warehouseShadows.length > 0) {
      blockers.push({
        code: 'wms_shadow_recorded',
        message: 'Cannot delete an order whose warehouse push IMS recorded as a SHADOW instead of sending '
          + `(${[...new Set(warehouseShadows.map((record) => record.operation))].sort().join(', ')}). IMS holds no push link for it, and that does not say the warehouse has no order: `
          + 'the writer that owns this operation in the current phase may have created it. Check the warehouse for it and cancel the order instead of deleting it, which keeps the record.',
      })
    } else if (await warehouseCreateObligationUnrecorded(tx as never, orderId)) {
      // The record of a held create is best-effort: a transient failure to write it leaves exactly this shape. Without it "no link, no record" would
      // read as "nothing was called" and the delete would destroy the only local trace of an order the bridge may have created.
      blockers.push({
        code: 'wms_create_unrecorded',
        message: 'Cannot delete a paid order while writes to the warehouse are held on this installation: IMS keeps no push link for it and holds no record of what it declined to push, '
          + 'so it cannot tell whether the writer that owns order creation in this phase made a warehouse order for it. Check the warehouse and cancel the order instead of deleting it.',
      })
    }
  }

  // 2. Accounting documents keyed by this order (or by one of its shipments).
  const shipments = await tx.shipment.findMany({
    where: { orderId },
    // shipmentJournalDate / shipmentJournalBatchRef are for the Group B check further down,
    // and `status` for the committed-shipment blocker immediately below — read here so the
    // guard makes one shipment query rather than three.
    select: { id: true, status: true, shipmentJournalDate: true, shipmentJournalBatchRef: true },
  })
  const shipmentIds = shipments.map((shipment) => shipment.id)

  // 1c. A COMMITTED (non-PENDING) shipment is LOCAL evidence that fulfilment has started
  // (o3d-2y1c). Until now this query existed only to collect shipment ids for the accounting
  // checks, and nothing here blocked on a shipment at all — so a delete of an ALLOCATED order
  // holding a PICKING or PACKED shipment reached `salesOrderLine.deleteMany` and died on
  // `ShipmentLine.lineId`'s ON DELETE RESTRICT. The operator saw a raw foreign-key violation
  // rather than a reason, and the whole transaction rolled back.
  //
  // The FK firing is the database doing its job; the fix is to refuse BEFORE it, with a message
  // naming what blocks the delete and what can be done about it. This runs inside the same
  // order-row lock as every other blocker, so a shipment confirmed between the check and the
  // delete cannot slip through.
  //
  // PENDING is deliberately NOT a blocker. A PENDING shipment is a draft `confirmSalesOrderShipments`
  // generated from the allocation rows, it is not a commitment anywhere else in the codebase
  // (see UNCOMMITTED_SHIPMENT_STATUS), and `releaseOrderAllocationsInTx` — which the deleter calls
  // before deleting the lines — retires every unbacked draft via `reconcilePendingShipments`, whose
  // ShipmentLine rows cascade from Shipment. So the drafts are already gone by the time the lines
  // are deleted, and blocking on them would make every ordinary confirmed-allocation order
  // permanently undeletable. That half of the original o3d-2y1c report was fixed by PR #615.
  //
  // SHIPPED is included and is the most binding of the three: the stock has physically left, the
  // dispatch stock movements and FIFO consumption are done, and the allocation rows those cost
  // snapshots resolve through would go with the order. It can also now sit on an ALLOCATED (i.e.
  // status-deletable) order, because `reconcileOrderAfterShipment` no longer promotes an order that
  // shipped short to SHIPPED (o3d-0i5y) — so this blocker is what keeps that new state safe.
  const committedShipments = shipments.filter((shipment) => String(shipment.status) !== 'PENDING')
  if (committedShipments.length > 0) {
    const byStatus = new Map<string, number>()
    for (const shipment of committedShipments) {
      const status = String(shipment.status)
      byStatus.set(status, (byStatus.get(status) ?? 0) + 1)
    }
    const summary = [...byStatus.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([status, count]) => `${count} ${status.toLowerCase()}`)
      .join(', ')
    const hasDispatched = byStatus.has('SHIPPED')
    blockers.push({
      code: 'committed_shipment',
      message:
        `Cannot delete an order the warehouse has already started fulfilling (${summary}). `
        + (hasDispatched
          // Cancelling does NOT undo a dispatch — cancelSalesOrderFulfillmentState deletes the
          // PENDING/PICKING/PACKED shipments and leaves SHIPPED ones alone — so do not offer it
          // as the remedy for goods that have physically left.
          ? 'A dispatched shipment is stock that has already left the building, and its cost '
            + 'entries resolve through this order’s allocation rows — deleting the order would '
            + 'strand them. Raise a refund or return for the dispatched units instead; an order '
            + 'that has shipped is never a candidate for hard deletion.'
          // PICKING/PACKED only: cancellation is a real, atomic remedy — it deletes those
          // shipments in the same transaction as the allocation release.
          : 'A picked or packed shipment is stock the warehouse is already holding against this '
            + 'order. Cancel the order instead — cancelling deletes its picked and packed shipments '
            + 'and releases the reservations in one step. To keep the order and clear this blocker '
            + 'instead, use "Reopen for repack" on each picked/packed shipment (o3d-2k5): that reverts '
            + 'it to a PENDING draft, and a PENDING draft is deliberately not a blocker here.'),
    })
  }
  // A SALES INVOICE AN OPERATOR HAND-POSTED (posting refusal handled_manually / suppressed / claimed): it may stand in the ledger under a number IMS never
  // asked about, so no sync-row standing - a VERIFIED_ABSENT stamp included - can license the delete. (A model a test double lacks is skipped.)
  const refusalModel = tx.accountingPostingRefusal as typeof tx.accountingPostingRefusal | undefined
  const handPostedInvoice = refusalModel
    ? await refusalModel.findFirst({ where: handPostedSalesInvoiceRefusalWhere(orderId) as Prisma.AccountingPostingRefusalWhereInput, select: { id: true } })
    : null
  if (handPostedInvoice) {
    blockers.push({ code: 'accounting_sync_live', message: HAND_POST_RECORDED_REFUSAL })
  }
  const orderKeyed: Prisma.AccountingSyncLogWhereInput[] = [
    { referenceType: SALES_ORDER_REFERENCE_TYPE, referenceId: orderId },
  ]
  if (shipmentIds.length > 0) {
    orderKeyed.push({ referenceType: SHIPMENT_REFERENCE_TYPE, referenceId: { in: shipmentIds } })
  }
  // WHICH ROWS BLOCK: every row that MAY HAVE REACHED THE LEDGER, asked of the ledger-standing module
  // (`MAY_HAVE_REACHED_LEDGER_WHERE`), not of a status list (o3d-1e7sl, slice 1c of o3d-f709).
  //
  // The predicate this replaced was "a live status OR carries an external id", and it was the
  // laundering this module exists to end. A CANCELLED row with NO id matched neither arm, so the
  // blocker for it disappeared - and three different things leave that shape:
  //
  //   * a row an OPERATOR settled as NOT_POSTED (ASSERTED_NOT_POSTED). The old comment here called that
  //     "the one place in this guard where a human's word, and not evidence, is what lets a delete
  //     through". It is no longer: C1 says a person's NOT_POSTED is not proof (a lost response, a late
  //     webhook and a hand-post all leave the same row), so it KEEPS BLOCKING.
  //   * a FAILED row that a sale cancellation retired. FAILED itself blocks (o3d-ju8t: "failed" does
  //     not mean "not posted"), and cancelling it cannot have established otherwise.
  //   * a claimed PROCESSING row that was retired while its worker may have been mid-post (o3d-sref).
  //
  // What stays deletable is exactly what the ledger-standing module PROVES unsent: the orphan sweep's
  // stamped pre-call cancellations, a never-claimed PENDING row retired by a sale cancellation, a
  // BILL_PAYMENT supersession, and a payment IMS verified gone from the ledger (VERIFIED_REVERSAL).
  //
  // The id half of the old predicate is subsumed: a posted-then-cancelled row KEEPS the id Xero issued
  // (a failed follow-up reverts a posted row to PENDING keeping it, and the orphan sweep can then
  // retire it), and it is still matched, because a CANCELLED row naming a document is not proven
  // absent from the ledger unless it was VERIFIED_REVERSAL (o3d-v7sy).
  //
  // NOT COVERED (o3d-sref): a STALE PROCESSING claim retired to CANCELLED before its worker wrote a
  // result is now UNKNOWN (no pre-call stamp) and therefore blocks; a late remote success is no longer
  // stranded by a vanished blocker. The processors fencing their writeback is the rest of that issue.
  const candidateDocuments = await tx.accountingSyncLog.findMany({
    where: {
      OR: orderKeyed,
      AND: [MAY_HAVE_REACHED_LEDGER_WHERE],
    },
    // o3d-anu8 / o3d-1e7sl: every column `ledgerStanding` reads, because SYNCED-plus-an-external-id
    // is written by TWO things - the connector's own writeback after the ledger answered, and an
    // operator typing a document id into the settlement dialog - and CANCELLED-plus-no-id by three.
    select: {
      id: true, connector: true, type: true, status: true, externalTransactionId: true,
      settlementBasis: true, abandonedBeforeRemoteCall: true,
    },
  })

  // THE DURABLE SHADOW RECORD (outbound_shadow_writes), asked AFTER the sync rows. A shadowed posting leaves a CANCELLED /
  // HELD_SHADOW sync row that expires with the retention window (it holds no ledger claim) and a shadow record that persists.
  // A shadow does not say the document is absent from the ledger - the writer that owns the operation in this phase may have
  // posted it - so once the sync row is gone THIS record is the only evidence left, and an irreversible delete must still
  // refuse. Skipped only when a retained sync row already blocked as a shadow (same fact, one sentence).
  const shadowQueries: ShadowSubjectQuery[] = [
    { subjectType: SALES_ORDER_REFERENCE_TYPE, exactIds: [orderId] },
    ...(shipmentIds.length > 0 ? [{ subjectType: SHIPMENT_REFERENCE_TYPE, exactIds: shipmentIds }] : []),
  ]
  const retainedShadowRow = candidateDocuments.some((row) => ledgerStanding(row) === 'SHADOW_NOT_SENT_BY_IMS')
  if (!retainedShadowRow) {
    const durable = await findDurableShadowRecords(tx, 'xero', shadowQueries)
    if (durable.length > 0) {
      blockers.push({ code: 'accounting_shadow_recorded', message: describeDurableShadowBlocker(durable.map((record) => record.operation)) })
    }
  }

  // Order matters: with several rows, findFirst could return a merely QUEUED one ahead of a
  // POSTED one and advise cancelling a document that is already in the ledger. Posted evidence
  // wins, then asserted claims, then unproven (FAILED / CANCELLED-without-proof), then in-flight,
  // then queued - most severe remedy first.
  //
  // A connector-CONFIRMED row ranks above an operator-ASSERTED post (o3d-anu8): both block, but the
  // confirmed one is the row to show, because its instruction rests on something the ledger said.
  const rank = (standing: LedgerStanding, status: string): number => {
    if (standing === 'CONFIRMED_POSTED') return 0
    if (standing === 'ASSERTED_POSTED') return 1
    if (standing === 'ASSERTED_NOT_POSTED') return 2
    // UNKNOWN covers a FAILED row and a CANCELLED row nobody proved pre-call.
    if (standing === 'UNKNOWN' || standing === 'PROVEN_NOT_POSTED' || standing === 'SHADOW_NOT_SENT_BY_IMS') return 3
    return status === 'PROCESSING' ? 4 : 5
  }
  const standings = candidateDocuments.map((row) => ({ row, standing: ledgerStanding(row) }))
  const ranked = [...standings].sort((a, b) => rank(a.standing, a.row.status) - rank(b.standing, b.row.status))[0] ?? null
  const liveDocument = ranked?.row ?? null
  if (liveDocument && ranked) {
    const documentStanding = ranked.standing
    const named = liveDocument.externalTransactionId?.trim() ?? ''
    blockers.push({
      code: 'accounting_sync_live',
      message: documentStanding === 'CONFIRMED_POSTED'
        // The remedy depends on whether the document is ALREADY IN THE LEDGER. cancelOrderInvoiceSync
        // retires PENDING / FAILED / stale-PROCESSING rows and explicitly leaves SYNCED alone, because
        // a cancel-after-post needs an explicit reversal. Telling an operator to cancel a posted
        // document leaves a live receivable against a CANCELLED order.
        ? withLedgerCheck(`Cannot delete an order whose ${liveDocument.connector} accounting document (${liveDocument.type}) `
          + `is already POSTED${named ? ` as ${named}` : ''}. `
          + 'It needs an explicit reversal or credit note in the accounting system — '
          + 'cancelling the order does NOT reverse a posted document.')
        : documentStanding === 'ASSERTED_POSTED'
          // o3d-anu8: SAY WHOSE CLAIM IT IS. "is already POSTED as X" is a statement about the ledger,
          // and on a settled row nobody has read the ledger: a human typed X in, IMS made no call and
          // compared no figure. The blocker is the same (the order must not be deleted while a document
          // may stand against it) but the instruction is not - "reverse it" assumes the document exists,
          // which is the very thing that has not been established.
          ? `Cannot delete an order whose ${liveDocument.connector} accounting document (${liveDocument.type}) an OPERATOR `
            + `recorded as POSTED${named ? ` (${named})` : ''}. `
            + 'That is an assertion, not a confirmation: IMS did not verify this settlement against the ledger and read no document, so this id '
            + 'is what somebody typed in. Open it in the accounting system first. If it exists there, it needs an '
            + 'explicit reversal or credit note, and cancelling the order does not undo a posted document. If it does not '
            + 'exist there, the settlement was recorded in error and that is what has to be corrected before anything is deleted.'
          : documentStanding === 'ASSERTED_NOT_POSTED'
            // o3d-1e7sl (C1): a person's "NOT POSTED" is a claim, not proof, and it KEEPS BLOCKING. Say
            // that it is a claim, that IMS has not checked, and never that nothing was posted.
            ? `Cannot delete an order whose ${liveDocument.connector} accounting document (${liveDocument.type}) an OPERATOR `
              + 'settled as NOT POSTED. That is an assertion, not proof: IMS did not verify the settlement against the accounting system, and a lost '
              + 'response or a late webhook leaves the same row behind, so whether the document reached the ledger is '
              + 'UNPROVEN. Check the accounting system for it. If it exists there, it needs an explicit reversal or credit note. '
              + 'If it does not exist and this is a sales invoice, an Admin or Manager can use "Verify absent in the accounting system" on the order page: IMS asks the '
              + 'accounting system read-only and, only if it answers that no such document exists, the order can then be hard-deleted. Otherwise cancel '
              + 'the order instead, which keeps the record.'
            : documentStanding === 'SHADOW_NOT_SENT_BY_IMS'
              // A shadow: IMS did not send it, but the owner of the operation may have. Unproven, and it blocks.
              ? `Cannot delete an order whose ${liveDocument.connector} accounting document (${liveDocument.type}) IMS recorded as a SHADOW instead of sending. `
                + 'That says nothing about whether the document exists: the writer that owns this operation in the current phase may have posted it, so its '
                + 'presence in the accounting system is UNPROVEN. Check the accounting system for it. If it exists there, it needs an explicit reversal or '
                + 'credit note; either way cancel the order instead of deleting it, which keeps the record.'
            : liveDocument.status === 'FAILED'
              ? `Cannot delete an order whose ${liveDocument.connector} accounting document (${liveDocument.type}) is FAILED. `
                + 'A failed sync does not prove nothing was posted — the remote call happens before the result is written back, '
                + 'so the document may exist in the ledger. Check the connector, then resolve the sync log.'
              : liveDocument.status === 'PROCESSING'
                // A claimed PROCESSING row is deliberately NOT retired by cancellation — the remote call
                // may be in flight — so promising a cancel would be wrong here too.
                //
                // "Wait for it to settle" is only true while the row's connector is ENABLED. Since
                // o3d-sref the orphan sweep no longer retires a stale claim, so a row belonging to a
                // switched-off connector stays PROCESSING indefinitely: no processor runs for it, and
                // nothing else terminalises it. Telling that operator to wait is advice that provably
                // cannot work, which is how a blocker becomes a dead end — so both cases are named.
                ? `Cannot delete an order whose ${liveDocument.connector} accounting document (${liveDocument.type}) `
                  + `is IN FLIGHT. If ${liveDocument.connector} is still the active accounting connector, wait `
                  + 'for it to settle, then delete the order, or reverse the document ONLY if it posted. If it has been '
                  + 'switched off, this will NOT settle on its own: it can only be reclaimed by making '
                  + `${liveDocument.connector} the EXCLUSIVELY active connector again — enabling it alongside `
                  + 'another one is not enough, because only one accounting connector is ever dispatched to. '
                  + 'If that is not possible, this order cannot currently be deleted (o3d-osl8): check the '
                  + 'ledger for the document, because whether it exists decides whether deleting the order '
                  + 'would strand it.'
                : documentStanding === 'LIVE_WORK'
                  ? `Cannot delete an order with accounting documents queued to ${liveDocument.connector} `
                    + `(${liveDocument.type}, ${liveDocument.status}). Cancel the order instead so the document is retired before it posts.`
                  // UNKNOWN on a row that is neither FAILED nor in flight: a CANCELLED row no writer proved
                  // pre-call (the cancellation may have retired a request already on the wire), or a row
                  // whose basis this build does not recognise. Never "nothing was posted".
                  : `Cannot delete an order whose ${liveDocument.connector} accounting document (${liveDocument.type}, `
                    + `${liveDocument.status}) is not PROVEN to have stayed out of the accounting system: the row was `
                    + 'retired or settled without a recorded pre-call proof, and a cancellation may have retired a request '
                    + 'that was already on the wire. Whether the document exists is UNPROVEN - check the accounting system '
                    + `for it. If it exists there, it needs an explicit reversal or credit note${named ? ` (${named})` : ''}. `
                    + 'If it does not exist and this is a CANCELLED sales invoice, an Admin or Manager can use "Verify absent in the accounting system" on the order page '
                    + '(IMS asks the accounting system read-only; only a definite "no such document" lets the order be hard-deleted). Otherwise cancel the order instead.',
    })
  }

  // 3. Daily batches. These are DailyBatch-keyed, so they are unreachable by order id — match
  // them on the batch reference the daily sync stamped on the row when it staged it, or, for
  // pre-o3d-0qoo rows that have none, on one re-derived from the stage stamp. A live batch
  // log means this order's value is inside a journal that is queued or already in the
  // ledger, and nothing here can take it back out.
  //
  // Group B (shipment revenue recognition + COGS) is checked alongside A1/A2 because it is
  // the same kind of claim: a DailyBatch-keyed journal that carries THIS order's value and
  // cannot be un-posted from here. Its stage stamp lives on the shipments rather than the
  // order, and its FK cascades, so deleting the order erases the only local record of what
  // the journal was built from.
  // o3d-i0o6 r3 (Codex HIGH 4): the journals and batch references of EVERY recorded A2 pass. An
  // unreadable history yields nothing extra rather than throwing — this guard's job is to add
  // alternatives to a lookup, and the latest-pass columns beside it are unaffected.
  const a2Passes = parseAllocationDebitPasses(stamps.allocationBatchPasses) ?? []
  const a2PassJournalIds = [...new Set(
    a2Passes.map((pass) => pass.syncLogId).filter((id): id is string => !!id),
  )]
  const a2PassBatchRefs = [...new Set(
    a2Passes.map((pass) => pass.batchRef).filter((ref): ref is string => !!ref),
  )]

  const stagedBatches: Array<{
    group: 'A1' | 'A2' | 'B'
    type: string
    label: string
    stagedAt: Date | null
    persistedRef: string | null
    /**
     * o3d-i0o6 r2: the sync row's own PRIMARY KEY, where the order records one. Only Group A2 has
     * such a column today; it is on the shared shape so the next group that records one has
     * somewhere to put it rather than a second lookup beside this one.
     */
    persistedLogId?: string | null
    /** o3d-i0o6 r3: every journal id this order's recorded A2 passes named, earlier ones included. */
    passJournalIds?: readonly string[]
    /** o3d-i0o6 r3: every batch reference those passes named, for a journal found by name not id. */
    passBatchRefs?: readonly string[]
  }> = [
    {
      group: 'A1',
      type: 'DAILY_BATCH_REVENUE_DEFERRAL',
      label: 'A1 revenue deferral',
      stagedAt: stamps.revenueDeferredDate,
      persistedRef: stamps.revenueDeferredBatchRef,
    },
    {
      group: 'A2',
      type: 'DAILY_BATCH_INVENTORY_ALLOC',
      label: 'A2 inventory allocation',
      stagedAt: stamps.inventoryAllocatedDate,
      persistedRef: stamps.inventoryAllocatedBatchRef,
      // Survives the un-stage that clears the two above (o3d-i0o6 r2).
      persistedLogId: stamps.allocationBatchSyncLogId,
      // o3d-i0o6 r3: and every EARLIER pass's journal and batch reference, which the single columns
      // beside them were overwritten by. See `SalesOrderDeleteStageStamps.allocationBatchPasses`.
      passJournalIds: a2PassJournalIds,
      passBatchRefs: a2PassBatchRefs,
    },
    // One entry per journalled shipment: two shipments of the same order can be staged into
    // two different Group B batches (they are staged as they ship), so a single stamp cannot
    // stand for the order.
    ...shipments
      .filter((shipment) => shipment.shipmentJournalDate || shipment.shipmentJournalBatchRef)
      .map((shipment) => ({
        group: 'B' as const,
        type: 'DAILY_BATCH_GROUP_B',
        label: 'B shipment revenue/COGS',
        stagedAt: shipment.shipmentJournalDate,
        persistedRef: shipment.shipmentJournalBatchRef,
      })),
  ]
  // Several shipments of one order commonly land in the SAME Group B batch, and each would
  // otherwise repeat an identical query and push an identical blocker.
  const seenBatchKeys = new Set<string>()
  for (const batch of stagedBatches) {
    const batchKey = `${batch.group}|${batch.persistedRef ?? ''}|${batch.persistedLogId ?? ''}`
      + `|${(batch.passJournalIds ?? []).join(',')}|${(batch.passBatchRefs ?? []).join(',')}`
      + `|${dailyBatchDateKey(batch.stagedAt) ?? ''}`
    if (seenBatchKeys.has(batchKey)) continue
    seenBatchKeys.add(batchKey)
    const referenceWhere = dailyBatchReferenceWhere(batch.group, batch.stagedAt, batch.persistedRef)
    // o3d-i0o6 r2: the recorded row id is a THIRD alternative, and the only one that survives an
    // un-stage. A group with neither a reference nor an id has nothing to look for; one with only
    // the id looks by the id alone, which is the post-rewrite shape.
    //
    // o3d-i0o6 r3: FOUR alternatives now, and they are a UNION for the reason the original two were
    // (see `dailyBatchReferenceWhere`) — under-matching costs a journal nothing can take back out,
    // over-matching costs a false blocker an operator can investigate. The two added ones are every
    // EARLIER pass's journal id and batch reference, which the single columns were overwritten by.
    const logIds = [...new Set([
      ...(batch.persistedLogId ? [batch.persistedLogId] : []),
      ...(batch.passJournalIds ?? []),
    ])]
    const passRefs = (batch.passBatchRefs ?? []).filter((ref) => ref !== batch.persistedRef)
    const alternatives: Prisma.AccountingSyncLogWhereInput[] = [
      ...(referenceWhere ? [referenceWhere] : []),
      ...(logIds.length > 0 ? [{ id: { in: logIds } }] : []),
      ...(passRefs.length > 0 ? [{ referenceId: { in: passRefs } }] : []),
    ]
    const batchWhere: Prisma.AccountingSyncLogWhereInput | null = alternatives.length === 0
      ? null
      : alternatives.length === 1 ? alternatives[0] : { OR: alternatives }
    if (!batchWhere) continue
    // o3d-f709 / o3d-1e7sl - THE SAME "MAY HAVE REACHED THE LEDGER" MATCH AS THE DOCUMENT QUERY ABOVE.
    //
    // It was an AND of a status set until o3d-f709: a CANCELLED batch row was excluded outright, EVEN
    // ONE CARRYING THE JOURNAL ID XERO ISSUED (a posted row put BACK to PENDING by a failed follow-up
    // keeps its id, and `cancelOrphanedRowsUnderLock` retired it to CANCELLED without clearing it). Slice
    // 1c closes the other half: a CANCELLED row with NO id was still "deliberately not a blocker" because
    // that is the shape a NOT_POSTED settlement leaves, and C1 says that assertion is not proof. The
    // orphan sweep's own cancellation of a batch row is stamped pre-call and stays deletable.
    const liveBatch = await tx.accountingSyncLog.findFirst({
      where: {
        type: batch.type as Prisma.AccountingSyncLogWhereInput['type'],
        referenceType: DAILY_BATCH_REFERENCE_TYPE,
        // SPREAD FIRST, and the standing test goes in `AND` rather than beside it: this spread
        // may bring its own top-level `OR` (the alternatives, or dailyBatchReferenceWhere), so a
        // sibling `OR` key here would be OVERWRITTEN by it - silently, and in the permissive direction.
        ...batchWhere,
        AND: [MAY_HAVE_REACHED_LEDGER_WHERE],
      },
      select: {
        id: true, connector: true, referenceId: true, status: true, externalTransactionId: true,
        settlementBasis: true, abandonedBeforeRemoteCall: true,
      },
    })
    if (!liveBatch) {
      // The same durable fact for a batch journal: its sync row may be gone, its shadow record persists.
      const key = dailyBatchDateKey(batch.stagedAt)
      const bare = key ? `${batch.group}-${key}` : null
      const durable = await findDurableShadowRecords(tx, 'xero', [{
        subjectType: DAILY_BATCH_REFERENCE_TYPE,
        exactIds: [...(batch.persistedRef ? [batch.persistedRef] : []), ...passRefs, ...(bare ? [bare] : [])],
        idPrefixes: bare ? [`${bare}-`] : [],
      }])
      if (durable.length > 0) {
        blockers.push({ code: 'accounting_shadow_recorded', message: describeDurableShadowBlocker(durable.map((record) => record.operation), `the ${batch.label} daily accounting batch journal`) })
      }
      continue
    }
    const batchStanding = ledgerStanding(liveBatch)
    blockers.push({
      code: 'daily_batch_staged',
      message:
        `Cannot delete an order included in the ${batch.label} daily accounting batch ` +
        `(${liveBatch.connector} ${liveBatch.referenceId}, ${liveBatch.status}). ` +
        // C1 / Codex r2: the reversal instruction is UNCONDITIONAL only when the ledger said it posted
        // (CONFIRMED_POSTED). On every other standing the journal may never have been posted (a claimed row the
        // orphan sweep retired after a connector switch, an operator's claim either way, queued work), and telling
        // finance to reverse an entry that does not exist creates an erroneous one - so it is conditional on existence.
        (batchStanding === 'CONFIRMED_POSTED'
          ? 'The batch journal cannot be un-posted from here — cancel the order and have finance reverse the batch entry.'
          : (batchStanding === 'SHADOW_NOT_SENT_BY_IMS'
            ? 'IMS recorded this batch journal as a SHADOW instead of sending it (writes to the accounting system are held on this installation), so whether it is in '
              + 'the accounting system is UNPROVEN: the writer that owns this operation in the current phase may have posted it. '
            : batchStanding === 'ASSERTED_NOT_POSTED' || batchStanding === 'UNKNOWN'
            ? 'Whether this batch journal reached the accounting system is UNPROVEN (an operator settled it as not posted, '
              + 'or it was retired with no recorded pre-call proof). '
            : batchStanding === 'ASSERTED_POSTED'
              ? 'An operator recorded this batch journal as posted by typing its id in; IMS did not verify it against the ledger. '
              : 'This batch journal is queued or in flight and has not been confirmed as posted. ')
            + 'Check the accounting system for that journal. Reverse it ONLY if it exists there; otherwise there is '
            + 'nothing to undo. Either way, cancel the order instead of deleting it (a posted journal cannot be un-posted from here).'),
    })
  }

  // o3d-7yf / o3d-iup: a deliberately PARKED WooCommerce refund — a monetary-only refund the order
  // cannot tax uniformly, or a PENDING/FAILED amount mismatch — creates NO SalesOrderRefund, so the
  // caller's `_count.refunds` check cannot see it. Deleting the order cascades its
  // ShoppingOrderLink and orphans the park, so retryRefundSyncPark can never resolve the WC link,
  // stranding a refund whose money has already left the business.
  //
  // This runs on `tx`, inside the same order-row lock as every other blocker (o3d-5r8). Reading it
  // on the unlocked client would reopen exactly the window that lock exists to close: a park
  // written between the check and the delete would be missed.
  //
  // entityId scoping already excludes the entity-less missing-FX rows.
  //
  // o3d-272i: THE SET IS THE SAME, THE SENTENCE IS NOT. This predicate used to be a hand-written
  // copy of the pre-recordKind refund-park shape, and it therefore also matched a HELD SALES INVOICE
  // (o3d-k26m.6) — which is the right set to block a delete on, for the same reason and then some:
  // deleting an order whose invoice is waiting for a number strands an invoice that will never post.
  // What was wrong was that it told the operator the order had "an unresolved WooCommerce refund
  // parked for review" and sent them to the refund recovery inbox, which does not list holds and
  // never will. So the widest correct set is kept, taken from the one place it is defined, and each
  // family gets its own sentence and its own remedy.
  const unresolvedWcRows = await tx.shoppingSyncLog.findMany({
    where: { ...unresolvedWcOrderRowWhere(), entityId: orderId },
    select: { recordKind: true },
    distinct: ['recordKind'],
  })
  if (unresolvedWcRows.length > 0) {
    const kinds = new Set(unresolvedWcRows.map((row) => row.recordKind))
    for (const family of UNRESOLVED_WC_ORDER_ROW_FAMILIES) {
      if (!kinds.has(family)) continue
      const description = UNRESOLVED_WC_ORDER_ROW_DESCRIPTIONS[family]
      blockers.push({ code: description.deleteBlockerCode, message: description.deleteMessage })
      kinds.delete(family)
    }
    // Whatever the predicate admitted that nothing above described. Unreachable today — see the
    // `unresolved_wc_sync_row` note on SalesOrderDeleteBlocker['code'] — and deliberately still here.
    if (kinds.size > 0) {
      blockers.push({
        code: 'unresolved_wc_sync_row',
        message: 'This order carries an unresolved WooCommerce sync row of a kind this build does not '
          + `recognise (${[...kinds].map((kind) => kind ?? 'unstamped').sort().join(', ')}), so it cannot say `
          + 'what deleting the order would strand. Resolve it in the sync exceptions inbox, or report this.',
      })
    }
  }

  // Read under the order's lock, like the rest. A capture can still be out: no receipt is written yet, so the order looks unpaid to every other check.
  if (await tx.cartCheckout.findUnique({ where: { salesOrderId: orderId }, select: { id: true } })) {
    blockers.push({ code: 'webshop_checkout_order', message: 'This order was made by a webshop checkout, which holds the record of the payment of the shopper, so it cannot be deleted. Cancel it instead.' })
  }

  if (blockers.length === 0) return null

  // Most binding remedy first. A posted document needs a finance reversal; an ambiguous FAILED
  // one needs the connector checked before anything else is done; an in-flight one needs waiting.
  // Only once none of those apply is "cancel the order" the right advice — so WMS evidence and
  // merely-queued accounting work rank last, because cancelling genuinely resolves them.
  //
  // A RECORD, NOT AN ARRAY WITH AN `indexOf` (o3d-272i). This was `REMEDY_ORDER.indexOf(code)` with
  // `-1` folded to "last", so a code added to the union and forgotten here did not fail anything —
  // it silently ranked below every real blocker and an operator was shown the wrong remedy. A
  // `Record` over the code union does not compile until the new code is ranked.
  const REMEDY_RANK: Record<SalesOrderDeleteBlocker['code'], number> = {
    // A parked refund outranks everything: the money has ALREADY left the business, and unlike
    // the others, cancelling the order does not resolve it (o3d-7yf/o3d-iup).
    parked_refund: 0,
    // o3d-272i: ranks immediately below a parked refund and above the ledger blockers. Nothing has
    // posted for a held invoice and no money has moved, so it is less binding than a refund that
    // has already left — but, exactly like one, CANCELLING THE ORDER DOES NOT RESOLVE IT, which is
    // what separates both from everything below.
    held_sales_invoice: 1,
    // The unrecognised-family fail-closed branch. Ranked with the two families it stands in for:
    // the whole point of it is that the build cannot say what the row is, so it must not be
    // presented as the mildest thing on the list.
    unresolved_wc_sync_row: 2,
    accounting_document_exists: 3,
    daily_batch_staged: 4,
    accounting_sync_live: 5,
    accounting_shadow_recorded: 5,
    // o3d-2y1c: ranks below the accounting blockers (whose remedies are a ledger reversal or
    // waiting on an in-flight call) and above the WMS ones. A dispatched shipment is a physical
    // fact about goods; a WMS record is a fact about a document, and cancelling resolves the
    // latter. Ranked as one code rather than splitting SHIPPED out, because both variants of the
    // message are more specific than either WMS message.
    committed_shipment: 6,
    wms_order_status_snapshot: 7,
    wms_order_push_link: 8,
    // The same rank as a push link: a warehouse record IMS holds instead of a link.
    wms_shadow_recorded: 8,
    wms_create_unrecorded: 8,
    // Last: cancelling is the whole answer, so anything that asks for more is told first.
    webshop_checkout_order: 9,
  }
  const severity = (blocker: SalesOrderDeleteBlocker) => REMEDY_RANK[blocker.code]
  return [...blockers].sort((a, b) => severity(a) - severity(b))[0]
}
