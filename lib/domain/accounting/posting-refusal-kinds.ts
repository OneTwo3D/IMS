/**
 * o3d-j625 r6/r7 — WHICH REFUSED POSTINGS CLEAR THEMSELVES, WHICH IMS RETRIES BUT MAY NEVER CLEAR, AND
 * WHICH ONLY A PERSON CAN CLOSE.
 *
 * Owner decisions: 2026-09-18 "Mark as handled"; 2026-09-19 "Handled + stop retry", which superseded part
 * of the first. Every refusal row names the SITE that refused, as one of the kinds below, and the kind —
 * never the row's text — decides whether the inbox offers "Mark as handled":
 *
 *   auto     a path in IMS raises the SAME posting again (same key, lib/accounting/posting-key.ts) AND
 *            nothing can make that path refuse for ever. Leaves the list when the posting is queued
 *            (every row is created through createAccountingSyncLogRow, which clears it). No button.
 *   retried  IMS retries the same posting, but the retry CAN get stuck — it replays the chart/connector the
 *            posting was built for (a switch makes it refuse for ever), gives up after N attempts, or only
 *            runs for today's date. The button IS offered: marking it handled records that it was posted
 *            by hand AND suppresses the posting key, so IMS's own retry of it is refused from then on
 *            (lib/domain/accounting/posting-suppression.ts) and it can never be posted twice. If IMS posts
 *            it first, the row clears itself as `queued`.
 *   cancelled IMS decided NOT to send this posting and cancelled its queued row; IMS does not retry it, but
 *            marking it handled cannot suppress the key (the key is reused by successive postings of one
 *            document, so a suppression would block the next, legitimate one). A person checks the ledger
 *            and records anything genuinely owed by hand; the button is offered, as for `manual`.
 *   manual   nothing in IMS raises that posting again — re-running the source action creates a DIFFERENT
 *            posting (a new receipt, a new return, a new bill) or cannot run twice. Post it by hand, then
 *            mark it handled (which suppresses the key too).
 *
 * Keyed per SITE where one posting type is refused from sites that differ: a held WooCommerce invoice is
 * retried by the release sweep, a manual order's invoice is not. IMPORT-FREE, so the client inbox can read
 * it. tests/accounting/posting-refusal-kinds.test.ts pins the classification, and help-docs/xero-sync.md's
 * tables are checked against it.
 */
export type RefusalClearing = 'auto' | 'retried' | 'manual' | 'cancelled'

export type KindSpec = {
  type: string
  referenceType: string
  clearing: RefusalClearing
  /** What raises the posting again, and (for `retried`) how that retry can get stuck; or why nothing does. */
  how: string
}

export const POSTING_REFUSAL_KINDS = {
  // ── auto ────────────────────────────────────────────────────────────────────────────────────────────
  tax_rate_sync: {
    type: 'TAX_RATE_SYNC', referenceType: 'TaxRate', clearing: 'auto',
    how: 'IMS no longer pushes tax rates to the accounting system (it is the tax-rate master), so nothing raises this posting again; a refusal recorded earlier was closed when the writer was retired. No action is offered.',
  },
  // ── retried (IMS retries, but the retry can get stuck) ──────────────────────────────────────────────
  sales_invoice_held_release: {
    type: 'SALES_INVOICE', referenceType: 'SalesOrder', clearing: 'retried',
    how: 'The WooCommerce reconcile sweep retries the held invoice, but always for the connector it was built for — after a permanent connector switch it is refused on every run.',
  },
  sales_invoice_update: {
    type: 'SALES_INVOICE_UPDATE', referenceType: 'SalesOrder', clearing: 'retried',
    how: 'Re-saving the order queues the update again, but it is refused for as long as the invoice belongs to a connector that is no longer active.',
  },
  purchase_invoice_update: {
    type: 'PURCHASE_INVOICE_UPDATE', referenceType: 'PurchaseOrder', clearing: 'retried',
    how: 'Re-saving the bill queues the update again, but it is refused for as long as the bill belongs to a connector that is no longer active.',
  },
  invoice_payment_receipt: {
    type: 'INVOICE_PAYMENT', referenceType: 'SalesOrder', clearing: 'retried',
    how: 'The receipt is registered again only when the invoice\'s deferred-receipt recovery runs, which does not happen for every invoice.',
  },
  credit_note_allocation: {
    type: 'PURCHASE_CREDIT_NOTE_ALLOCATION', referenceType: 'SupplierCreditNote', clearing: 'retried',
    how: 'The credit-note allocation sweep retries it, but refuses on every run until both documents are recorded as belonging to the active connector.',
  },
  unrealised_fx_journal: {
    type: 'UNREALISED_FX_JOURNAL', referenceType: 'FxRevaluation', clearing: 'retried',
    how: 'Retired: IMS no longer queues this posting (Xero revalues open foreign balances itself) and the revaluation run queues nothing, so nothing raises it any more. A row here predates the retirement, or is the reversal of a revaluation that had already posted to Xero, which the row names; mark it handled once that revaluation has been dealt with in Xero.',
  },
  landed_cost_cogs_journal: {
    type: 'COGS_JOURNAL', referenceType: 'PurchaseOrder', clearing: 'retried',
    how: 'A retrospective landed-cost COGS adjustment is retried by the landed-cost journal outbox, which gives up after a fixed number of attempts. A floored supplier credit to cost of sales (switch landed_cost_floor_cogs_enabled) is target-state: the next receipt or landed-cost recalculation of the order queues what is still owed; nothing retries it in between. One the producer hold recorded as a shadow is settled and is never queued later.',
  },
  landed_cost_transit_journal: {
    type: 'STOCK_IN_TRANSIT', referenceType: 'PurchaseOrder', clearing: 'retried',
    how: 'The landed-cost journal outbox retries it, but gives up after a fixed number of attempts.',
  },
  bill_payment_ledger_settled: {
    type: 'BILL_PAYMENT', referenceType: 'PurchaseInvoice', clearing: 'cancelled',
    how: 'Not in this case: the sync worker found the bill already settled, overpaid by this payment, or voided in the accounting system and sent nothing, and the cancelled payment is never retried by IMS. Only marking the bill paid again queues another (which clears this item), and that needs the bill to read unpaid in IMS again. Check the bill\'s payments there, then mark this item handled. (Its own class, not nothing-posts-it-again, because this posting\'s key is reused by successive payments of a bill, so marking it handled records no suppression.)',
  },
  refund_credit_note: {
    type: 'CREDIT_NOTE', referenceType: 'SalesOrderRefund', clearing: 'retried',
    how: 'The Retry button on refund accounting queues it again, but always for the connector the refund was staged for — after a connector switch it is refused every time, and while an earlier attempt FAILED, was cancelled without proof or was recorded as not posted it is refused too (the row then says what to do). The row leaves the list when that button finds the credit note queued or posted, when it is marked handled, or when the refund is deleted.',
  },
  refund_cogs_reversal: {
    type: 'COGS_REVERSAL', referenceType: 'SalesOrderRefund', clearing: 'retried',
    how: 'The Retry button on refund accounting queues it again, but always for the connector the refund was staged for — after a connector switch it is refused every time.',
  },
  refund_unearned_reversal: {
    type: 'UNEARNED_REV_REVERSAL', referenceType: 'SalesOrderRefund', clearing: 'retried',
    how: 'The Retry button on refund accounting queues it again, but always for the connector the refund was staged for — after a connector switch it is refused every time.',
  },
  // ── manual ──────────────────────────────────────────────────────────────────────────────────────────
  sales_invoice_order: {
    type: 'SALES_INVOICE', referenceType: 'SalesOrder', clearing: 'manual',
    how: 'The invoice is queued once, when the order is created or finalised, and nothing queues it again.',
  },
  sales_invoice_import: {
    type: 'SALES_INVOICE', referenceType: 'SalesOrder', clearing: 'manual',
    how: 'The invoice is queued once, when the WooCommerce order is imported, and nothing queues it again.',
  },
  stock_adjustment_journal: {
    type: 'INVENTORY_ADJUSTMENT', referenceType: 'StockMovement', clearing: 'manual',
    how: 'The journal is queued once, with the stock movement; nothing queues it again for that movement.',
  },
  returns_inbox_restock_journal: {
    type: 'INVENTORY_ADJUSTMENT', referenceType: 'WmsReturnsInbox', clearing: 'manual',
    how: 'The journal is queued once, with the restock; the returns-inbox item is then closed, so restocking again is not possible.',
  },
  return_writeoff_journal: {
    type: 'INVENTORY_ADJUSTMENT', referenceType: 'ReturnExpectationWriteOff', clearing: 'manual',
    how: 'The journal (DR Cost of goods sold / CR Stock in Transit) is queued once, with the write-off, and IMS does not queue it again if the accounting system rejects it afterwards; the write-off itself cannot be repeated.',
  },
  return_case_goods_in_journal: {
    type: 'COGS_REVERSAL', referenceType: 'ReturnCaseReceipt', clearing: 'manual',
    how: 'The journal (DR Inventory / CR Cost of goods sold) is queued with the booking of the returned goods; booking them again is not possible. For units booked before the order was invoiced, the nightly batch credits them itself once it is invoiced, so claim the entry before posting it by hand; if the batch journals the shipment while the entry is claimed, it stays yours to post. A warranty replacement goes to the warranty cost account instead of Cost of goods sold. Taking the booking back ends the debt.',
  },
  return_case_goods_in_undo_journal: {
    type: 'COGS_REVERSAL', referenceType: 'ReturnCaseReceiptReversal', clearing: 'manual',
    how: 'The journal (DR Cost of goods sold / CR Inventory) is queued once, when a booking of returned goods is taken back; nothing queues it again.',
  },
  refund_adoption_reclass_journal: {
    type: 'INVENTORY_ADJUSTMENT', referenceType: 'SalesOrderRefund', clearing: 'manual',
    how: 'IMS queues no journal for this: a refund that adopts an already restocked arrival raises this owed-posting record once (not at all where every adopted arrival was taken whole and its restock journal credited the COGS account), and it stays in the inbox until it is marked handled. Deleting the refund closes the record.',
  },
  purchase_order_cancellation_reversal: {
    type: 'INVENTORY_ADJUSTMENT', referenceType: 'PurchaseOrder', clearing: 'manual',
    how: 'Retired. Cancelling a part-received purchase order now closes it short and queues no reversal, so nothing raises this posting any more; the kind stays so a row already in the inbox can still be marked handled.',
  },
  supplier_return_reversal: {
    type: 'INVENTORY_ADJUSTMENT', referenceType: 'PurchaseReturn', clearing: 'manual',
    how: 'The reversal is queued once, with the return; raising the return again would be a second return.',
  },
  po_short_write_off_journal: {
    type: 'INVENTORY_ADJUSTMENT', referenceType: 'PurchaseOrderShortWriteOff', clearing: 'manual',
    how: 'The journal is queued once, with the closing of the missing units; a closing whose journal is refused is not saved at all.',
  },
  po_short_write_off_undo_journal: {
    type: 'INVENTORY_ADJUSTMENT', referenceType: 'PurchaseOrderShortWriteOffUndo', clearing: 'manual',
    how: 'The reversing journal is queued once, with the undo of the closing; an undo whose journal cannot be queued is not saved at all.',
  },
  stock_receipt_journal: {
    type: 'STOCK_RECEIPT', referenceType: 'PurchaseOrder', clearing: 'manual',
    how: 'The journal is queued once, with the receipt; receiving again is a different receipt.',
  },
  purchase_invoice: {
    type: 'PURCHASE_INVOICE', referenceType: 'PurchaseInvoice', clearing: 'manual',
    how: 'The bill is queued once, when it is created; creating it again would be a second bill.',
  },
  realised_fx_bill_payment: {
    type: 'REALISED_FX_JOURNAL', referenceType: 'PurchaseInvoice', clearing: 'manual',
    how: 'Retired: Xero books the realised gain/loss itself, at the settlement rate IMS sends on the payment. IMS no longer queues it (when the bill is paid or otherwise), so nothing raises it any more; the kind stays so a row already in the inbox can still be marked handled.',
  },
  realised_fx_receipt: {
    type: 'REALISED_FX_JOURNAL', referenceType: 'Payment', clearing: 'manual',
    how: 'Retired: Xero books the realised gain/loss itself, at the settlement rate IMS sends on the payment. IMS no longer queues it (when the receipt settles or otherwise), so nothing raises it any more; the kind stays so a row already in the inbox can still be marked handled.',
  },
  manufacturing_journal: {
    type: 'MANUFACTURING_JOURNAL', referenceType: 'ProductionOrder', clearing: 'manual',
    how: 'The journal is queued once, when the production order completes, which cannot happen twice.',
  },
  manufacturing_reclass: {
    type: 'MANUFACTURING_RECLASS', referenceType: 'ProductionOrder', clearing: 'manual',
    how: 'The reclass is queued once for this cost change; a later cost change is a different reclass.',
  },
  purchase_fx_variance: {
    type: 'PURCHASE_FX_VARIANCE', referenceType: 'PurchaseOrder', clearing: 'manual',
    how: 'IMS queues only what is still owed whenever the bill or its receipts change, or when `npm run purchase-fx:reconcile -- --po <order> --apply` is run; a copy keyed into the ledger by hand as well would be booked twice.',
  },
  // Named by its refusing SITE only (the nightly unwind and its Allocated reversal retry pass `refusalKindOverride`); the enqueue's default for this posting
  // is the manual kind below, never this one.
  allocation_reversal_unwind: {
    type: 'ALLOCATION_REVERSAL', referenceType: 'SalesOrder', clearing: 'auto',
    how: 'The nightly unwind retries the order\'s whole open Allocated debit every night (one key per order); the row leaves this list when a retry queues. There is no button: the retry owns it.',
  },
  // Named by its refusing SITE only: a re-allocation trim on an order whose revenue was deferred from its invoice. The nightly unwind is the only path
  // for that order's Allocated reversal, so there is no hand-post and nothing to mark handled; the row clears when the order's whole-open reversal queues
  // or finds nothing open (no later enqueue carries the trim's own token).
  allocation_reversal_trim: {
    type: 'ALLOCATION_REVERSAL', referenceType: 'SalesOrder', clearing: 'auto',
    how: 'A re-allocation trim\'s own reversal on an order whose revenue was deferred from its invoice is not raised again by the trim; the order\'s whole open debit is reversed by its later cancel, close without refund, refund or revenue-deferral unwind, and the nightly run retries it every night for a cancelled, closed-without-refund or completed order (capped at what is open, so it is credited once), so this row stands until a reversal queues or the debit is found not open. A refund\'s written-down relief (its reversal journal will never exist) files the same row, on an order of any revenue basis, and the nightly run reverses the open debit of a completed or delivered order for it once nothing is left to ship (a cancelled order that is not deferred from its invoice is not retried: a full refund clears it). There is no button: do not post it by hand, that reversal would be raised again.',
  },
  allocation_reversal: {
    type: 'ALLOCATION_REVERSAL', referenceType: 'SalesOrder', clearing: 'manual',
    how: 'A re-allocation trim\'s own reversal (an order whose revenue was not deferred from its invoice) is not raised again by the trim; the whole open debit is reversed by the order\'s later cancel, close without refund, refund or revenue-deferral unwind, and the nightly run retries a cancelled or closed-without-refund order whose invoice is gone until it is raised. Do not post it by hand: that reversal would be raised again.',
  },
  // ── cancelled: a daily batch IMS refused to post because the incumbent writer's era owns it (a durable shadow record names the batch) ──
  daily_batch_deferral_incumbent_era: {
    type: 'DAILY_BATCH_REVENUE_DEFERRAL', referenceType: 'DailyBatch', clearing: 'cancelled',
    how: 'IMS did not post the revenue deferral (Group A1) for work of the parallel run: a shadow record of the same batch shows IMS held it while the incumbent writer owned the work, so it may already be in the accounting system. IMS does not retry it: check the accounting system for the journal before anything is done about it.',
  },
  daily_batch_inventory_alloc_incumbent_era: {
    type: 'DAILY_BATCH_INVENTORY_ALLOC', referenceType: 'DailyBatch', clearing: 'cancelled',
    how: 'IMS did not post the allocated-inventory reclassification (Group A2) for work of the parallel run: a shadow record of the same batch shows IMS held it while the incumbent writer owned the work, so it may already be in the accounting system. IMS does not retry it: check the accounting system for the journal before anything is done about it.',
  },
  daily_batch_group_b_incumbent_era: {
    type: 'DAILY_BATCH_GROUP_B', referenceType: 'DailyBatch', clearing: 'cancelled',
    how: 'IMS did not post the shipment revenue and COGS journal (Group B) for work of the parallel run: a shadow record of the same batch shows IMS held it while the incumbent writer owned the work, so it may already be in the accounting system. IMS does not retry it: check the accounting system for the journal before anything is done about it.',
  },
  daily_batch_grir_reclass_incumbent_era: {
    type: 'DAILY_BATCH_GRIR_RECLASS', referenceType: 'DailyBatch', clearing: 'cancelled',
    how: 'IMS did not send this GR/IR reclass: its day was held as a shadow while the incumbent writer owned the work, so the purchase orders it covers began in the incumbent\'s era. The incumbent posts no GR/IR reclass, so nothing in Xero offsets it. IMS leaves each of those orders WHOLE on Stock in Transit (its other movements, including later ones, are marked too and never posted). Leave it unsent: a hand entry of one half of an order would leave a residual. The only way back is the documented undo of an incumbent-era marking (the installation guide).',
  },
  daily_batch_inventory_reconciliation_incumbent_era: {
    type: 'DAILY_BATCH_INVENTORY_RECONCILIATION', referenceType: 'DailyBatch', clearing: 'cancelled',
    how: 'IMS did not post the inventory reconciliation sweep for work of the parallel run: a shadow record of the same batch shows IMS held it while the incumbent writer owned the work, so it may already be in the accounting system. IMS does not retry it: check the accounting system for the journal before anything is done about it.',
  },
  daily_batch_cogs_reconciliation_incumbent_era: {
    type: 'DAILY_BATCH_COGS_RECONCILIATION', referenceType: 'DailyBatch', clearing: 'cancelled',
    how: 'IMS did not post the COGS reconciliation sweep for work of the parallel run: a shadow record of the same batch shows IMS held it while the incumbent writer owned the work, so it may already be in the accounting system. IMS does not retry it: check the accounting system for the journal before anything is done about it.',
  },
  daily_batch_transit_reconciliation_incumbent_era: {
    type: 'DAILY_BATCH_TRANSIT_RECONCILIATION', referenceType: 'DailyBatch', clearing: 'cancelled',
    how: 'IMS did not post the Stock in Transit reconciliation sweep for work of the parallel run: a shadow record of the same batch shows IMS held it while the incumbent writer owned the work, so it may already be in the accounting system. IMS does not retry it: check the accounting system for the journal before anything is done about it.',
  },
  // ── manual, held shadow: the fallback for a posting refused over a shadow that has no kind of its own ──────────────────────────────────
  // Named by its refusing SITE only (the held-shadow refusal writers pass it through `heldShadowRefusalKind`); no posting type is `HELD_SHADOW`, so the
  // enqueue's default never returns it. It exists so EVERY held-shadow inbox row can be taken and marked handled, whatever its posting type.
  held_shadow_prior_attempt: {
    type: 'HELD_SHADOW', referenceType: '*', clearing: 'manual',
    how: 'The posting was refused because a shadow record shows IMS held the same work while the incumbent writer owned it, so it may already be in the accounting system, and nothing in IMS raises it again. Taking it for hand posting and marking it handled (which also stops IMS ever posting it) is for the case where the accounting system proves to lack it and it was posted by hand.',
  },
} as const satisfies Record<string, KindSpec>

export type PostingRefusalKind = keyof typeof POSTING_REFUSAL_KINDS

/** Kinds only a refusing SITE names (through `refusalKindOverride`); `defaultPostingRefusalKind` never returns them, so they may share a posting with a markable kind. */
export const SITE_NAMED_ONLY_KINDS: readonly PostingRefusalKind[] = ['allocation_reversal_unwind', 'allocation_reversal_trim', 'held_shadow_prior_attempt']

/** Kinds whose remedy FORBIDS a hand post, so the inbox sink does not put the take-and-check preamble in front of it (held_shadow_prior_attempt's remedy invites a hand post, so it keeps the preamble). */
export const FORBIDS_HAND_POST_KINDS: readonly PostingRefusalKind[] = ['allocation_reversal_unwind', 'allocation_reversal_trim']

/**
 * The kind a row recorded by the ENQUEUE ITSELF gets (the facade's chart/document refusal, and the
 * in-transaction refusals a caller asked to have recorded), before the site's own report names it. A
 * posting refused from ONE kind of site gets that kind. A posting refused from several (SALES_INVOICE/SalesOrder)
 * gets the first kind that offers the button — never an AUTO kind, which would hide a row that can stick —
 * and the site's own report or record then names the real one.
 */
export function defaultPostingRefusalKind(
  type: string,
  referenceType: string,
  /**
   * o3d-j625 r7 (mutation survivor): the map to read. Injectable ONLY so a test can drive the ambiguous
   * case — no (type, referenceType) in POSTING_REFUSAL_KINDS carries both an AUTO kind and another one, so
   * against the real map the "never an AUTO kind" filter below cannot be reached. That is an invariant the
   * kinds test asserts, and the filter is the fail-safe for the day a new kind breaks it; injecting the map
   * is how the fail-safe is shown to work rather than merely to exist.
   */
  kinds: Readonly<Record<string, KindSpec>> = POSTING_REFUSAL_KINDS,
): PostingRefusalKind | null {
  const matches = (Object.entries(kinds) as Array<[PostingRefusalKind, KindSpec]>)
    .filter(([, spec]) => spec.type === type && spec.referenceType === referenceType)
  if (matches.length === 1) return matches[0]![0]
  // A posting refused from several kinds of site: one that offers the button (retried or manual), never an
  // AUTO kind, which would hide a row that can stick. The site's own report (a merge) then names the real
  // kind; every such site reports or records one (tests/accounting/posting-refusal-kinds.test.ts).
  const markable = matches.filter(([, spec]) => spec.clearing !== 'auto')
  return markable.length > 0 ? markable[0]![0] : null
}

/**
 * The kind of an exception-inbox row written because a SHADOW occupies the posting: the posting's own default kind where it has a markable one, else the
 * dedicated `held_shadow_prior_attempt` kind. Never null and never AUTO, so the operator can always take the row for hand posting and mark it handled
 * (the refusal's own remedy tells them to), whatever the posting type (a follow-up, a delete, a void, a stock allocation...).
 */
export function heldShadowRefusalKind(type: string, referenceType: string): PostingRefusalKind {
  const byDefault = defaultPostingRefusalKind(type, referenceType)
  return byDefault !== null && postingRefusalMarkable(byDefault) ? byDefault : 'held_shadow_prior_attempt'
}

/** How a row clears. `null` (an unclassified or legacy row) is never markable — fail closed. */
export function postingRefusalClearing(kind: string | null | undefined): RefusalClearing | null {
  if (!kind || !(kind in POSTING_REFUSAL_KINDS)) return null
  return POSTING_REFUSAL_KINDS[kind as PostingRefusalKind].clearing
}

/** Whether the inbox offers — and the server accepts — "Mark as handled" for a row of this kind. */
export function postingRefusalMarkable(kind: string | null | undefined): boolean {
  const clearing = postingRefusalClearing(kind)
  return clearing === 'retried' || clearing === 'manual' || clearing === 'cancelled'
}

/** The longest note an operator may attach when marking a row handled (e.g. a ledger journal number). */
export const POSTING_REFUSAL_NOTE_MAX_LENGTH = 500

/** The scope of the owed-posting record an adopting refund raises (one per refund); the refund delete closes it by this key. */
export const ADOPTION_RECLASS_POSTING_SCOPE = 'adoption-reclass'
