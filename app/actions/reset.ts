'use server'

import { PUSH_BASELINE_KEY } from '@/lib/mobile/push/settings'
import { revalidatePath } from 'next/cache'
import { db } from '@/lib/db'
import { lockStorefrontMappingWrites } from '@/lib/tax/storefront-mapping-write'
import { logActivity } from '@/lib/activity-log'
import { REMOVAL_NOTE_KEY_PREFIX } from '@/lib/domain/wms/removal-note-obligation'
import { lockPackScheduleSettings } from '@/lib/reconciliation-pack/schedule-lock'
import { lockIntegrationPluginSelection } from '@/lib/integration-plugin-selection-lock'
import {
  ACCOUNTING_BINDING_PIN_SETTING_KEYS,
  ACCOUNTING_BINDING_SETTING_KEYS,
  ACCOUNTING_BINDING_WITNESS_SETTING_KEYS,
  runOrderedAccountingBindingWrites,
} from '@/lib/connectors/accounting-binding-lock-order'
import { WC_COMPLETED_FULL_READ_INCOMPLETE_KEY, WC_COMPLETED_HISTORY_COVERED_KEY, WC_ORDER_RESET_MARKER_KEY } from '@/lib/connectors/woocommerce/sync/stock-held-orders'
import { WC_ORDER_SWEEP_LAST_SUCCESS_SETTING } from '@/lib/ops/read-sync-liveness-constants'
import { freshAuthFailureResult, requireFreshAdmin } from '@/lib/auth/server'
import { InvoiceDocumentsRetainedError, invoiceDocumentResetVerdict } from '@/lib/domain/invoice-documents/reset-guard'
import { AdvisoryLockWaitTimeoutError, lockResetInTransaction, withInvoiceDocumentResetLock } from '@/lib/domain/invoice-documents/reset-lock'
import { issueDestructiveActionCode, consumeDestructiveActionCode } from '@/lib/destructive-action-confirm'
import { drainAllDueOrderAttachmentFileDeletions, queueOrderAttachmentFilesInTx } from '@/lib/domain/order-attachments'
import {
  countUnrecordedIncidents,
  describePreservedUnrecordedIncidents,
  KEPT_UNRECORDED_POSTED_DOCUMENT_ACTIONS,
  RETIRED_UNRECORDED_POSTED_DOCUMENT_ACTIONS,
  UNRECORDED_POSTED_DOCUMENT_ACTIONS,
} from '@/lib/domain/accounting/unrecorded-posted-document'

export type ResetLevel = 'transactions' | 'products' | 'full'

const WC_ORDER_SYNC_STATE_KEYS = [
  'wc_initial_import_completed',
  'last_wc_order_sync_at',
  'last_wc_order_reconcile_at',
  WC_COMPLETED_HISTORY_COVERED_KEY,
  WC_COMPLETED_FULL_READ_INCOMPLETE_KEY,
  // The cancellation backstop's cursor and resumable backfill (WC_CANCELLATION_BACKSTOP_CURSOR_KEY / WC_CANCELLATION_BACKFILL_KEY in order-import.ts;
  // literals here because order-import is not importable into this action, a test pins them equal). Left in place, the backstop would resume
  // from its old cursor after a reset and never re-check cancellations of re-imported orders older than it.
  'wc_cancellation_backstop_cursor',
  'wc_cancellation_backstop_backfill',
  WC_ORDER_SWEEP_LAST_SUCCESS_SETTING,
  'wc_order_webhook_last_received_at',
  'wc_order_webhook_last_processed_at',
  'wc_webhook_last_received_at',
] as const

const WC_PRODUCT_SYNC_STATE_KEYS = [
  'last_wc_product_sync_at',
  'last_wc_product_reconcile_at',
  'wc_product_webhook_last_received_at',
  'wc_product_webhook_last_processed_at',
  'wc_webhook_last_received_at',
] as const

async function clearSettingKeys(keys: readonly string[]) {
  await db.setting.deleteMany({
    where: {
      key: { in: [...keys] },
    },
  })
}

// IMPORTANT:
// Keep this reset coverage in sync with prisma/schema.prisma. When models are
// added, removed, or relationships change, update the relevant reset scope
// below so the three UI options continue to match their labels.

type ResetGuards = {
  /** Throws once the reset's session lock has been lost: called between stages so a lost lock stops the reset before further deletes commit. */
  assertHeld: (context?: string) => void
}

async function clearTransactionScope(guards: ResetGuards) {
  guards.assertHeld('email and WMS state')
  // Email / notifications / transient operational state
  await db.emailOutbox.deleteMany({})
  await db.notificationReadReceipt.deleteMany({})
  await db.notification.deleteMany({})
  // Otherwise a reset would leave every previously announced failure marked as already announced.
  await db.needsAttentionAnnouncement.deleteMany({})
  // Scanner notifications: what they were about is being reset. The baseline marker goes too, or the next pass would announce whatever still matches.
  await db.pushDelivery.deleteMany({})
  await db.pushEvent.deleteMany({})
  await db.setting.deleteMany({ where: { key: PUSH_BASELINE_KEY } })

  // WMS operational state and history
  // Refund adoptions of a restocked returns-inbox arrival reference the inbox row AND the refund (both RESTRICT), so they go before either.
  await db.salesOrderRefundInboxAdoption.deleteMany({})
  await db.wmsReturnsInbox.deleteMany({})
  await db.wmsInboundReceiptEvent.deleteMany({})
  await db.wmsStockDiscrepancy.deleteMany({})
  await db.wmsStockAlertState.deleteMany({})
  await db.wmsStockSnapshot.deleteMany({})
  await db.wmsSyncLog.deleteMany({})
  await db.wmsSyncJob.deleteMany({})
  await db.wmsAsnLineMap.deleteMany({})
  await db.wmsAsnMap.deleteMany({})

  guards.assertHeld('stock sync state')
  // Generic stock sync operational state
  await db.integrationOutbox.deleteMany({})
  await db.stockSyncJob.deleteMany({})
  await db.stockSyncState.deleteMany({})

  guards.assertHeld('stock ledger')
  // Stock valuation / ledger
  // Shop refund records name products and warehouses; lines go with their record, and a booking is deleted first (it holds its line).
  await db.prestartRefundBooking.deleteMany({})
  await db.prestartRefund.deleteMany({})
  await db.payment.deleteMany({})
  await db.cogsEntry.deleteMany({})
  await db.costLayerSourceLine.deleteMany({})
  await db.costLayer.deleteMany({})
  await db.stockMovement.deleteMany({})

  // Sales: ONE TRANSACTION, because it is where the retained invoice documents meet the orders they reference (RESTRICT foreign keys).
  // It takes the reset's transaction-scoped exclusive lock and re-runs the document verdict INSIDE, so nothing depends on the pinned session
  // lock still being alive: a promotion cannot commit between the verdict and the order delete (it takes both keys shared), and a refusal
  // rolls the whole stage back. The stages before and after it are separate statements that commit one by one; see the note on resetDatabase.
  guards.assertHeld('sales')
  await db.$transaction(async (tx) => {
    await lockResetInTransaction(tx)
    const verdict = await invoiceDocumentResetVerdict(tx)
    if (!verdict.ok) throw new InvoiceDocumentsRetainedError(verdict.reason)
    // The WooCommerce stock guard's covered-history boundary rests on these orders and allocations. Date the reset BEFORE they go (a stock run
    // that began earlier can then never write a boundary back: its write is refused, and the read side distrusts any boundary older than this),
    // and drop the boundary in the same transaction.
    const resetAt = new Date().toISOString()
    await tx.setting.upsert({ where: { key: WC_ORDER_RESET_MARKER_KEY }, create: { key: WC_ORDER_RESET_MARKER_KEY, value: resetAt }, update: { value: resetAt } })
    await tx.setting.deleteMany({ where: { key: { in: [WC_COMPLETED_HISTORY_COVERED_KEY] } } })
    // Released-order records point at orders this reset deletes (stock-dirty-orders.ts).
    await tx.wcStockDirtyOrder.deleteMany({})
    await tx.shipmentLine.deleteMany({})
    await tx.shipment.deleteMany({})
    await tx.orderAllocation.deleteMany({})
    // Return expectations reference the refund and its lines (restrict), so they go first.
    await tx.returnExpectationWriteOff.deleteMany({})
    await tx.returnExpectationLine.deleteMany({})
    await tx.returnExpectation.deleteMany({})
    // Stored customer invoice documents are a statutory record (six years) and their foreign keys to orders and refunds are RESTRICT: deleted
    // only on a database declared disposable (the verdict above, in this transaction), otherwise the verdict has already refused.
    await tx.invoiceDocumentFetchState.deleteMany({})
    if (verdict.mayDeleteDocuments) await tx.salesOrderInvoiceDocument.deleteMany({})
    await tx.salesOrderRefundLine.deleteMany({})
    await tx.salesOrderRefund.deleteMany({})
    // Return cases go after the refunds and refund lines that name them, before the order lines they name (restrict).
    await tx.returnCaseEvent.deleteMany({})
    await tx.returnCaseReceipt.deleteMany({})
    await tx.returnCaseAmount.deleteMany({})
    await tx.returnCaseLine.deleteMany({})
    await tx.returnCase.deleteMany({})
    await tx.salesOrderLine.deleteMany({})
    // Sales-order attachment rows go with their orders (cascade); their files are QUEUED for deletion in this same transaction, so they are removed even if the process dies after the commit.
    await queueOrderAttachmentFilesInTx(tx, 'sales')
    await tx.salesOrder.deleteMany({})
    // Operator answers for WooCommerce order lines belong to the orders just deleted.
    await tx.euVatGiftCardLineResolution.deleteMany({})
  }, { timeout: 600_000, maxWait: 30_000 })
  // The warehouse links and the operator query tasks (wms_operator_tasks, ON DELETE CASCADE from the order) went with the orders; their merged-line removal obligations live in `settings` and must go too, or the
  // push sweep would raise an old task about a deleted order. (The sweep also drops any obligation whose link or order is gone, so the gap
  // between the transaction above and this delete cannot raise one.)
  await db.setting.deleteMany({ where: { key: { startsWith: REMOVAL_NOTE_KEY_PREFIX } } })

  guards.assertHeld('purchasing')
  // Purchasing
  // Before the return lines it references (RESTRICT). The cost layers that reference it were deleted in the stock ledger stage above.
  await db.purchaseReturnReplacementValue.deleteMany({})
  await db.purchaseReturnLine.deleteMany({})
  await db.purchaseReturn.deleteMany({})
  // Before the bills, the credit notes and the order lines they reference.
  await db.purchaseOrderLineShortClosingBill.deleteMany({})
  await db.purchaseOrderLineShortClosing.deleteMany({})
  // No foreign key to them, but a first load requires it empty as well.
  await db.poShortCreditRequest.deleteMany({})
  await db.purchaseInvoiceLine.deleteMany({})
  await db.purchaseInvoice.deleteMany({})
  await db.purchaseReceiptLine.deleteMany({})
  await db.purchaseReceipt.deleteMany({})
  await db.freightCostLine.deleteMany({})
  await db.landedCostLink.deleteMany({})
  await db.purchaseOrderFxLock.deleteMany({})
  await db.purchaseFxVarianceShadow.deleteMany({})
  await db.landedFloorCogsShadow.deleteMany({})
  await db.purchaseFxNonImsBillApproval.deleteMany({})
  await db.purchaseFxNonImsBillApprovalHistory.deleteMany({})
  await db.purchaseOrderLineShortNote.deleteMany({})
  await db.purchaseOrderLine.deleteMany({})
  // Purchase-order attachment rows cascade with the orders; their files are queued in the same transaction as the delete. Then every queued file is drained.
  await db.$transaction(async (tx) => {
    await queueOrderAttachmentFilesInTx(tx, 'purchase')
    await tx.purchaseOrder.deleteMany({})
  })
  await drainAllDueOrderAttachmentFileDeletions()

  guards.assertHeld('manufacturing and warehouse ops')
  // Manufacturing / warehouse ops
  await db.productionOrder.deleteMany({})
  await db.quarantineHold.deleteMany({})
  await db.stockLevel.deleteMany({})
  await db.inventoryTransitSnapshot.deleteMany({})
  await db.stockTransferTransitRevaluation.deleteMany({})
  await db.parcelLineSave.deleteMany({})
  await db.stockTransferLine.deleteMany({})
  await db.stockTransfer.deleteMany({})
  await db.stockCountLineSave.deleteMany({})
  await db.stockCountLine.deleteMany({})
  await db.stockCount.deleteMany({})

  guards.assertHeld('sync and audit history')
  // Sync / audit history
  await db.shoppingSyncLog.deleteMany({})
  await db.accountingSyncLog.deleteMany({})

  // A RESET CLEARS IMS. IT CANNOT CLEAR XERO (o3d-550x; Codex r3 medium, Codex HIGH).
  //
  // Everything else on this list describes something that lives in this database, so deleting it is the
  // whole point of a reset. The unrecorded-posted-document records do not: each one says AN EFFECT
  // LANDED OUTSIDE IMS and its sync row can never name it, and nothing in IMS can re-derive it. That is
  // the same sentence that earned them the retention exemption, and a factory reset is not a weaker
  // eraser than a 90-day sweep; it is a stronger one.
  //
  // "AN EFFECT", NOT "A DOCUMENT" — round 3, Codex MEDIUM. The breadcrumb once kept the Xero sentence
  // for every preserved row: each was described as a document still standing in a ledger. The action
  // does not mean only that. The same name covers the four no-identifier operations in
  // lib/domain/accounting/unrecorded-posted-document.ts — a bill attachment, a stored invoice PDF, an
  // invoice email QUEUED to a customer, a WooCommerce note — none of which is a ledger document and
  // one of which is not even finished.
  //
  // AND ROUND 3'S ANSWER TO THAT WAS A HEDGE, NOT A FIX (round 6, Codex MEDIUM). It replaced the one
  // false sentence with "THEY ARE NOT ALL LEDGER DOCUMENTS. Some name a document … The rest name an
  // effect …" over a SINGLE count. That is true of the set and useless about any member of it: an
  // install whose only preserved incident is a queued INVOICE_EMAIL still got a paragraph asserting
  // that some of them are documents standing in a ledger, when none of them is — and this breadcrumb
  // is exempt from retention and from the reset, so it is permanent evidence for a document that
  // never existed. The record's own `metadata.type` is what settles it, and the record builder writes
  // that field, so the counts below are classified rather than aggregated: a kind with nothing in it
  // now emits no sentence at all. A row whose type cannot be read is counted as UNCLASSIFIED and
  // never guessed into either bucket.
  //
  // EVERY ACTION, FROM THE ONE PLACE THEY ARE NAMED. An exemption that spells out a single constant
  // reads as complete: it compiles, its test passes, and it is wrong only for the member the author
  // was not thinking about. So this imports `UNRECORDED_POSTED_DOCUMENT_ACTIONS` rather than naming
  // its members, and the next connector to grow one of these is protected by an edit in a single
  // module rather than by somebody remembering this line exists.
  //
  // An earlier answer was that the reset "deletes the sync rows too", so the record has nothing left to
  // point at. Read the other way round, that is the argument FOR keeping it: after the reset there is no
  // sync row, no accounting event and no external id anywhere in IMS, so this row is not one of several
  // traces of the document — it is the only one that ever existed, and the wording is self-contained
  // (both ids, the reference it was for, and what to do about it), so it still means exactly what it
  // meant before the rest of the row's world was deleted.
  //
  // The direct-create marker, the exemption's other half, is deliberately NOT kept: it is an open
  // obligation about a sales order that this reset is deleting, so the thing it asks for cannot be done
  // and nothing is lost by discharging it.
  //
  // WHERE AN OPERATOR SEES IT AFTERWARDS: /activity — filter level ERROR or tag `sync`, or search for
  // either action name or any of the ledger ids; the description is the full incident and its remedy.
  // The breadcrumb below puts the count in the same list so nobody has to know to look, and it names
  // BOTH actions because a breadcrumb that names one is the same defect as an exemption that does.
  // KEPT, not just the live actions: a retired connector's incident records are kept and counted too —
  // no remedy is rendered for them any more, but each is still the only trace of an effect its ledger
  // accepted.
  await db.activityLog.deleteMany({ where: { action: { notIn: [...KEPT_UNRECORDED_POSTED_DOCUMENT_ACTIONS] } } })
  // findMany, not count: the breadcrumb can no longer be written from an integer, because which
  // sentence each row earns is decided by its own metadata. The population is bounded by what
  // survived the delete above — incidents this rare are units, not pages.
  const preservedRows = await db.activityLog.findMany({
    where: { action: { in: [...UNRECORDED_POSTED_DOCUMENT_ACTIONS] } },
    select: { metadata: true },
  })
  // Counted, not classified: their metadata was written by code this build no longer has, so the
  // breadcrumb names how many there are and where to find them rather than what each one is.
  const retiredPreserved = await db.activityLog.count({
    where: { action: { in: [...RETIRED_UNRECORDED_POSTED_DOCUMENT_ACTIONS] } },
  })
  if (preservedRows.length > 0 || retiredPreserved > 0) {
    const counts = countUnrecordedIncidents(preservedRows)
    const retiredSentence = retiredPreserved > 0
      ? `${retiredPreserved} further record(s) of the same kind, written by an accounting connector this `
        + 'build no longer ships, were also kept. IMS shows no remedy for them; each is the only local trace '
        + 'of an effect that ledger accepted. Search this log for '
        + `${RETIRED_UNRECORDED_POSTED_DOCUMENT_ACTIONS.map((action) => `"${action}"`).join(' or ')}.`
      : ''
    await logActivity({
      entityType: 'SYSTEM',
      tag: 'sync',
      action: 'database_reset_preserved_unrecorded_documents',
      level: 'WARNING',
      description: [
        preservedRows.length > 0 ? describePreservedUnrecordedIncidents(counts) : '',
        retiredSentence,
      ].filter(Boolean).join(' '),
      metadata: {
        preserved: preservedRows.length,
        ledgerDocuments: counts.LEDGER_DOCUMENT,
        ledgerDocumentsWithoutIdentifier: counts.LEDGER_DOCUMENT_NO_IDENTIFIER,
        // o3d-batch-ret r10: a DRAFT moved no balances and an unrecorded posting mode cannot say
        // whether one did. Folding either into `ledgerDocuments` is the falsehood this round removed
        // from the sentence, so it must not survive in the number beside it.
        ledgerDrafts: counts.LEDGER_DRAFT,
        ledgerOutcomeUnrecorded: counts.LEDGER_OUTCOME_UNRECORDED,
        ledgerNonDocuments: counts.LEDGER_NON_DOCUMENT,
        noIdentifierSideEffects: counts.NO_IDENTIFIER_SIDE_EFFECT,
        unclassified: counts.UNCLASSIFIED,
        retiredConnectorRecords: retiredPreserved,
        actions: [...KEPT_UNRECORDED_POSTED_DOCUMENT_ACTIONS],
      },
    })
  }

  // Reset WooCommerce transaction intake state so orders can be imported from
  // scratch after a transaction reset.
  await clearSettingKeys(WC_ORDER_SYNC_STATE_KEYS)
}

async function clearProductScope() {
  // Product-connected integration mappings
  await db.wmsProductLink.deleteMany({})
  await db.wmsBundleLink.deleteMany({})
  await db.shoppingProductLink.deleteMany({})
  await db.shoppingCustomerLink.deleteMany({})

  // Product master data
  await db.supplierProduct.deleteMany({})
  await db.productComponent.deleteMany({})
  await db.productOption.deleteMany({})
  await db.bomItem.deleteMany({})

  // Delete variants first, then parents
  await db.product.deleteMany({ where: { type: 'VARIANT' } })
  await db.product.deleteMany({})

  await db.bom.deleteMany({})

  // Preserve user accounts by detaching any supplier-portal users before
  // deleting supplier records.
  await db.user.updateMany({
    where: { supplierId: { not: null } },
    data: { supplierId: null },
  })

  await db.supplier.deleteMany({})
  await db.customer.deleteMany({})

  // Customer/supplier email hygiene should not survive once those master
  // records have been cleared.
  await db.emailSuppression.deleteMany({})

  // Reset WooCommerce product intake state so a fresh catalog import does not
  // reuse stale cursors from before the reset.
  await clearSettingKeys(WC_PRODUCT_SYNC_STATE_KEYS)
}

async function clearFullScope() {
  // Auth/session state not part of the user account record itself
  await db.oneTimeToken.deleteMany({})
  await db.session.deleteMany({})

  // Connector / integration configuration and mappings
  await db.shoppingStatusMapping.deleteMany({})
  // The mappings and the tax-rate writer's change records go together, under the shared apply lock: a reset that deleted the mappings under a running WooCommerce tax-rate apply would take away
  // the ownership its next send rests on (the apply re-reads it before each send, but only a coordinated delete leaves no gap between that read and the send).
  await db.$transaction(async (tx) => {
    await lockStorefrontMappingWrites(tx)
    await tx.shoppingTaxRateMapping.deleteMany({})
    await tx.wooTaxRateWrite.deleteMany({})
  })
  await db.externalWmsBinding.deleteMany({})
  await db.wmsConnection.deleteMany({})
  await db.accountingAccount.deleteMany({})
  await db.xeroTaxRateList.deleteMany({})
  await db.xeroTaxRate.deleteMany({})

  // Core company configuration / reference data
  await db.purchaseUnit.deleteMany({})
  await db.fxRate.deleteMany({})
  await db.currency.deleteMany({})
  await db.taxRate.deleteMany({})
  await db.adjustmentReason.deleteMany({})
  await db.supplierReturnReason.deleteMany({})
  await db.documentTemplate.deleteMany({})
  // THE TWO HALVES OF A CONNECTOR BINDING GO TOGETHER — ONE TRANSACTION, PIN BEFORE TOKEN (o3d-9tbz r7).
  //
  // A binding is two rows in two tables: the token in `accounting_tokens`, and the
  // `xero_expected_tenant_id` pin in `settings`. Since r6 the sync READS ONE AS EVIDENCE ABOUT THE
  // OTHER — a token row carrying a connection generation with no pin beside it means the pin was
  // removed on its own, so the binding is unverifiable and every Xero sync halts, with a message about
  // restored backups and hand-run deletes. That inference is only sound while every writer moves both
  // halves together, and this one did not: the token was deleted six statements earlier, outside the
  // transaction that deleted the settings.
  //
  // A reset cannot be told from tampering by a MARKER — a marker is a thing the tamper case can arrive
  // carrying too. What distinguishes it is that a reset removes BOTH halves, so it leaves no token row
  // for the halt to ask about. Two things make that true of every interleaving, not just the quiet one:
  //
  //   ONE TRANSACTION, so a failure between the two deletes cannot commit half of it.
  //   THE PIN FIRST, because under READ COMMITTED each statement takes its OWN snapshot, and a
  //   concurrent OAuth callback can still commit a whole binding between them. Deleting the pin first
  //   makes every outcome a safe one. If the callback committed early enough for the wipe to take its
  //   pin, it committed early enough for the delete below to take its token as well, so both go. If it
  //   commits after the wipe, its pin survives; its token then either survives with it (a row inserted
  //   after the delete's snapshot is outside it) or is deleted, leaving a PIN WITH NO TOKEN — an
  //   instance that reports "not connected" and is repaired by connecting again, not one that halts.
  //   The old order guaranteed the opposite and only the opposite: the callback's pin was always the
  //   one wiped and its token always the one left behind, which is exactly the state the halt refuses,
  //   reported to an operator who had done nothing but reset a database.
  //
  // Still under the plugin-selection lock: deleting the settings rows deletes the plugin_* rows, which
  // is a connector change (to "none") for anything reading them — the third of the three real bypasses
  // the orphan-cancel sweep's row locks had to fence (o3d-osl8 round 6, finding 2). A concurrent cancel
  // then either commits before this or waits for it, instead of deciding what to discard from a
  // selection this is deleting underneath it.
  //
  // ...AND IT TAKES THE BINDING ROWS BY NAME, IN THE CANONICAL ORDER, BEFORE IT WIPES ANYTHING ELSE
  // (o3d-2w2j r2, Codex MEDIUM).
  //
  // The first round of the lock-order work EXCLUDED this writer, on the ground that it "deletes whole
  // TABLES, not the named rows of one binding, so there is nothing for the helper to key on". That
  // reason is wrong, and it is wrong in the direction that matters: `setting.deleteMany({})` is not an
  // absence of row acquisitions, it is EVERY row acquisition, taken in scan order — the pin and the
  // release witness among them.
  //
  // THE CYCLE THAT MAKES IT CONCRETE. In the legitimate released state the pin row is ABSENT while the
  // token's release receipt and the `xero_pin_release_witness` row both exist. A concurrent consent
  // INSERTs the pin, which fires `xero_pin_write_consumes_release` (20260819210000): the trigger
  // UPDATEs `accounting_tokens` — taking the token row — and then DELETEs the witness, which this wipe
  // is already holding. This wipe then reaches `accountingToken.deleteMany` and waits on that token.
  // Witness-then-token here, token-then-witness there; PostgreSQL breaks it by killing one of them,
  // and both of them are on the path an operator takes when they are already mid-incident.
  //
  // SO: pin, token, witness — the one order, through the one helper — and then everything else with
  // those keys EXCLUDED. The exclusion is load-bearing, not tidiness: a bare `deleteMany({})` after
  // the token delete could still block on a binding row held by an uncommitted consent while this
  // transaction held the token, which is the same cycle one statement later. And the r7 property is
  // preserved and sharpened rather than lost — both pins are still deleted BEFORE the token row, so a
  // consent that commits in between leaves a pin with no token ("not connected", repaired by
  // connecting again) and never a token with no pin (the halt).
  await db.$transaction(async (tx) => {
    await lockIntegrationPluginSelection(tx)
    // This wipe deletes the scheduled reconciliation pack's rows with the rest: fenced like every other writer of them.
    await lockPackScheduleSettings(tx)
    await runOrderedAccountingBindingWrites({
      pin: () => tx.setting.deleteMany({ where: { key: { in: [...ACCOUNTING_BINDING_PIN_SETTING_KEYS] } } }),
      token: () => tx.accountingToken.deleteMany({}),
      witness: () => tx.setting.deleteMany({ where: { key: { in: [...ACCOUNTING_BINDING_WITNESS_SETTING_KEYS] } } }),
    })
    await tx.setting.deleteMany({ where: { key: { notIn: [...ACCOUNTING_BINDING_SETTING_KEYS] } } })
  })
  await db.warehouse.deleteMany({})
  await db.organisation.deleteMany({})
}

export async function sendDatabaseResetCode(): Promise<{ success: boolean; email?: string; expiresInSec?: number; error?: string; code?: string; reason?: string }> {
  try {
    const session = await requireFreshAdmin()
    const email = session.user.email
    const issued = await issueDestructiveActionCode({
      purpose: 'database_reset',
      userId: session.user.id,
      email,
      subject: 'Database reset confirmation code',
      intro: 'A database reset was requested from the onetwoInventory Settings page.',
    })
    if (!issued.success) return { success: false, error: issued.error }
    return { success: true, email: issued.email, expiresInSec: issued.expiresInSec }
  } catch (e) {
    const freshAuthFailure = freshAuthFailureResult(e)
    if (freshAuthFailure) return freshAuthFailure
    return { success: false, error: String(e) }
  }
}

/**
 * WHAT A RESET GUARANTEES, AND WHAT IT CANNOT. The stages are separate statements and (apart from the sales stage) commit one by one, as they always
 * have. The sales stage, where the retained invoice documents meet the orders that reference them, is ONE transaction that takes its own exclusive
 * lock and re-runs the document verdict inside, so it either deletes consistently or rolls back, whether or not the pinned session lock is alive.
 * `assertHeld` between stages stops the reset when that session lock is lost. What can still be left partial: if the reset stops (a lost lock, a
 * refusal in the sales stage, a crash), the stages that already committed (email, WMS, stock sync, stock ledger, payments) stay deleted and the
 * rest are untouched; every stage is idempotent, so running the reset again completes it (and on a database that holds retained invoice documents
 * and is not declared disposable it refuses up front, before any deletion, as it does on the first run).
 */
export async function resetDatabase(level: ResetLevel, confirmationCode: string): Promise<{ success: boolean; error?: string; code?: string; reason?: string }> {
  try {
    const session = await requireFreshAdmin()
    if (!confirmationCode || confirmationCode.trim().length < 6) {
      return { success: false, error: 'Email confirmation code is required.' }
    }
    // THE INVOICE-DOCUMENT RESET LOCK, EXCLUSIVE, before the preflight and through every delete: a fetch promoting a document between the preflight
    // and the deletes would otherwise make the order delete fail part-way. A fetch that meets it promotes nothing and is retried.
    const outcome = await withInvoiceDocumentResetLock(async (lock): Promise<{ success: false; error: string } | null> => {
      // BEFORE the confirmation code is spent and before anything is deleted: stored invoice documents are retained records.
      const documentVerdict = await invoiceDocumentResetVerdict()
      if (!documentVerdict.ok) return { success: false, error: documentVerdict.reason }
      const confirmed = await consumeDestructiveActionCode({
        purpose: 'database_reset',
        token: confirmationCode,
        userId: session.user.id,
      })
      if (!confirmed) {
        return { success: false, error: 'Email confirmation code is invalid or expired.' }
      }

      if (level === 'transactions' || level === 'products' || level === 'full') {
        await clearTransactionScope(lock)
      }

      if (level === 'products' || level === 'full') {
        lock.assertHeld('product scope')
        await clearProductScope()
      }

      if (level === 'full') {
        lock.assertHeld('full scope')
        await clearFullScope()
      }

      return null
    }).catch((error): { success: false; error: string } => {
      if (error instanceof InvoiceDocumentsRetainedError) return { success: false, error: error.message }
      if (error instanceof AdvisoryLockWaitTimeoutError) return { success: false, error: 'Another operation is holding the database reset lock. Nothing was deleted; try again in a moment.' }
      throw error
    })
    if (outcome) return outcome

    revalidatePath('/')
    if (level !== 'full') {
      await logActivity({ entityType: 'SYSTEM', tag: 'system', action: 'database_reset', level: 'WARNING', description: `Database reset: ${level} (transactions/products/full)` })
    }
    return { success: true }
  } catch (e) {
    const freshAuthFailure = freshAuthFailureResult(e)
    if (freshAuthFailure) return freshAuthFailure
    await logActivity({ entityType: 'SYSTEM', tag: 'system', action: 'database_reset', level: 'ERROR', description: `Failed to reset database: ${String(e)}` })
    return { success: false, error: String(e) }
  }
}
