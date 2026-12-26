import { REFUND_NOT_AWAITING_PAYMENT_WHERE } from '@/lib/domain/sales/refund-payment-hold'
import { isRegisteredAccountingConnector } from '@/lib/connectors/accounting-registry'
import { db } from '@/lib/db'
import { getAccountingSettings, queueAccountingSyncTxWithOutcome, type AccountingSettings, type AccountingEnqueueOutcome } from '@/lib/accounting'
import { postingIsOwed, reportPostingNotQueued } from '@/lib/domain/accounting/enqueue-outcome'
import {
  ASSERTED_POSTED_WHERE,
  LEDGER_STANDING_SELECT,
  WORK_SLOT_OCCUPIED_WHERE,
  ledgerStanding,
  type LedgerStandingRow,
} from '@/lib/domain/accounting/ledger-standing'
import {
  buildRealisedFxJournal,
  computeRealisedFx,
  reverseJournalLines,
  getUnrealisedFxAccounts,
  describeFxRefusal,
  resolveSettlementFxRateToBase,
  roundAccountingMoney,
  type FxSettlementSide,
} from '@/lib/accounting-fx'
import { getBaseCurrencyCode } from '@/lib/base-currency'
import { nonHandLinkedConnectors } from '@/lib/domain/sales/imported-woo-link'
import { invoiceNumberIsExternallySupplied } from '@/lib/domain/accounting/sales-invoice-number'
import { INVOICED_ORDER_WHERE } from '@/lib/domain/sales/invoiced-revenue-basis'
import { endOfBusinessDateUtc, isMissingFxRateError, type FxMissingReason } from '@/lib/currencies/fx-lookup'
import { addMoney, multiplyMoney, subtractMoney, toDecimal } from '@/lib/domain/math/decimal'
import { businessDateYmd } from '@/lib/business-date'
import { billNetPayableBase, billNetPayableForeign, type NetPayableLine } from '@/lib/domain/purchasing/bill-net-payable'
import { refundCreditsAsGross, REFUND_TURNOVER_SELECT, type TurnoverRefund } from '@/lib/domain/sales/customer-turnover'

type JournalLine = {
  accountCode: string
  description: string
  debit?: number
  credit?: number
  taxType?: string
}

type OpenBalance = {
  id: string
  reference: string
  side: FxSettlementSide
  currency: string
  outstandingForeign: number
  bookedRateToBase: number
  // Stored base value of the outstanding portion (document totalBase prorated by
  // outstandingForeign/totalForeign) — the actual AR/AP carrying value to revalue
  // against, rather than recomputing outstandingForeign/rate (cogs-audit scjz.55).
  bookedBase: number
}

type PriorRevaluation = {
  id: string
  /**
   * o3d-j625 r2 (Codex MEDIUM 1) — THE CONNECTOR THE SOURCE ROW WAS WRITTEN UNDER.
   *
   * The reversal below is built from `prior.lines`, which are the ACCOUNT CODES OF A HISTORIC JOURNAL
   * read back out of `AccountingSyncLog.payload`. r1 attributed that reversal to `settings.connector`
   * — this run's chart — which is a statement about a different read entirely: `getPriorRevaluations`
   * neither selected nor filtered the source row's connector, so a revaluation posted under
   * a connector other than the active one (e.g. a retired connector id) would have had its reversal
   * routed to the ACTIVE connector carrying the other connector's AR/AP control and unrealised-FX codes. That is the very mis-attribution o3d-j625 is
   * about, arrived at through the one site whose codes do not come from the settings object beside it.
   *
   * Carried off the row, therefore, and used as the reversal's `chartConnector`. Kept as a raw
   * `string` because the column is a plain string with a default and a build that does not know the
   * value must NOT guess: an unroutable connector is refused (see the reversal loop), never narrowed
   * to whatever this build happens to support.
   */
  connector: string
  valuationDate: string
  side: FxSettlementSide
  lines: JournalLine[]
  /**
   * The per-document valuations this journal was built from (o3d-q0x56.4, Codex R4). `null` for a journal posted
   * before they were recorded: its per-document amounts cannot be recovered (the lines carry only a display
   * reference in their description, not a document id), so such a prior cannot be carried forward from.
   */
  documents: ValuedDocument[] | null
}

/** One document's unrealised amount inside a revaluation journal, recorded in the journal's own payload. */
export type ValuedDocument = {
  documentId: string
  reference: string
  currency: string
  /** Signed, exactly what `buildRealisedFxJournal` turns into lines: positive = gain on the side's control account. */
  gainLossBase: number
  /**
   * The document's OUTSTANDING FOREIGN balance this amount was struck on (decimal string). Without it a carry-forward
   * cannot tell how much of the amount still belongs to an outstanding balance after a part-payment, so a record
   * without it cannot be carried from. Absent on journals posted before it was recorded.
   */
  outstandingForeign?: string
  /** True when this amount was CARRIED FORWARD, scaled to the current outstanding balance from the previous journal because the document had no rate. */
  carriedForward?: boolean
}

function parseValuedDocuments(value: unknown): ValuedDocument[] | null {
  if (!Array.isArray(value)) return null
  const out: ValuedDocument[] = []
  for (const entry of value) {
    if (!entry || typeof entry !== 'object') return null
    const e = entry as Record<string, unknown>
    if (typeof e.documentId !== 'string' || typeof e.reference !== 'string' || typeof e.currency !== 'string') return null
    const gainLossBase = typeof e.gainLossBase === 'number' ? e.gainLossBase : Number(e.gainLossBase)
    if (!Number.isFinite(gainLossBase)) return null
    const outstanding = typeof e.outstandingForeign === 'string' || typeof e.outstandingForeign === 'number' ? String(e.outstandingForeign) : undefined
    out.push({
      documentId: e.documentId, reference: e.reference, currency: e.currency, gainLossBase,
      ...(outstanding !== undefined ? { outstandingForeign: outstanding } : {}),
      ...(e.carriedForward === true ? { carriedForward: true } : {}),
    })
  }
  return out
}

type RevaluationPayload = {
  documents?: unknown
  kind?: string
  side?: string
  valuationDate?: string
  sourceEntryId?: string
  lines?: JournalLine[]
}

export type FxRevaluationResult = {
  success: boolean
  valuationDate: string
  skipped?: boolean
  reason?: string
  error?: string
  reversed: number
  revalued: number
  documents: number
  /**
   * o3d-j625 r3 (Codex MEDIUM) — ENQUEUES THIS RUN OWES AND DID NOT MAKE.
   *
   * `reversed` and `revalued` were incremented unconditionally after a `queueAccountingSync` whose
   * result was discarded, so a refusal — a source row written under a connector that is no longer
   * active — was counted and reported as a completed reversal. Worse than a wrong number: the next
   * run's `alreadyRevaluedForDate` read agreed with it, so nothing ever went back for it. The counts
   * now only count rows that were queued, and what was NOT is stated here instead of vanishing.
   */
  refused: number
  /**
   * o3d-q0x56.4 - OPEN DOCUMENTS THIS RUN DID NOT REVALUE BECAUSE NO USABLE RATE EXISTS FOR THEM.
   *
   * Each is excluded from the journal (never revalued at 1, never at its booked rate) and named here with the
   * reason; the same list is written to the activity log as one WARNING per document. Empty when every open
   * foreign document had a rate. The run is still `success: true`: the documents that did have a rate posted,
   * and failing the run would make the cron retry something only a rate can fix.
   *
   * A skipped document stays unrevalued for THIS valuation date even if the rate is added later the same day:
   * the journal for a side is keyed by date and side, and a second run sees it as already queued.
   */
  skippedNoRate: SkippedRevaluation[]
  /** Sides (AR / AP) left entirely alone this run because a document on them had no rate: no reversal, no new journal. */
  withheldSides: WithheldSide[]
}

export type WithheldSide = {
  side: FxSettlementSide
  /** `side_withheld_missing_rate`: a document had no rate. `side_blocked_enqueue_refused`: the queue refused a reversal or the replacement, so the unit was rolled back. */
  reason: 'side_withheld_missing_rate' | 'side_blocked_enqueue_refused'
  skipped: SkippedRevaluation[]
  detail?: string
}

class SideEnqueueRefused extends Error {
  constructor(readonly what: string, readonly outcome: AccountingEnqueueOutcome) {
    super(`${what} was refused by the accounting queue`)
    this.name = 'SideEnqueueRefused'
  }
}

export type SkippedRevaluation = {
  side: FxSettlementSide
  documentId: string
  reference: string
  currency: string
  reason: FxMissingReason
  message: string
  /**
   * What the run did about the document:
   * `carried_forward` - it was in the previous journal, so its share of that amount (scaled to what is still outstanding) is carried forward;
   * `excluded_closed` - it was in the previous journal but nothing is outstanding on it now, so it contributes nothing;
   * `excluded_not_in_prior` - it was not in the previous journal, so it contributes nothing;
   * `side_withheld` - the previous journal has no per-document record, so the whole side is withheld.
   */
  treatment?: 'carried_forward' | 'excluded_closed' | 'excluded_not_in_prior' | 'side_withheld'
  /** The document's current outstanding foreign balance, as read for this run. */
  outstandingForeign?: number
  /** For `side_withheld`: why this document's share could not be established. */
  withheldBecause?: string
  /** For `carried_forward`: the amount carried (signed, base currency). */
  carriedGainLossBase?: number
}

function asDateOnly(input?: Date | string): string {
  const date = input ? new Date(input) : new Date()
  if (Number.isNaN(date.getTime())) throw new Error('Invalid valuation date')
  return businessDateYmd(date)
}

function isActivePayload(value: unknown): value is RevaluationPayload {
  return value != null && typeof value === 'object'
}

function parseJournalLines(value: unknown): JournalLine[] {
  if (!Array.isArray(value)) return []
  return value.flatMap((line) => {
    if (!line || typeof line !== 'object') return []
    const entry = line as Record<string, unknown>
    if (typeof entry.accountCode !== 'string' || typeof entry.description !== 'string') return []
    return [{
      accountCode: entry.accountCode,
      description: entry.description,
      debit: typeof entry.debit === 'number' ? entry.debit : Number(entry.debit ?? 0),
      credit: typeof entry.credit === 'number' ? entry.credit : Number(entry.credit ?? 0),
      taxType: typeof entry.taxType === 'string' ? entry.taxType : undefined,
    }]
  })
}

/**
 * Pure selection of strictly-earlier revaluations that still need reversing.
 *
 * `logs` must already be filtered to ACTIVE statuses (PENDING/PROCESSING/SYNCED),
 * so a prior whose reversal FAILED is absent from `reversalSources` and is
 * therefore returned for retry. We deliberately do NOT bail out when a same-date
 * revaluation already exists: that earlier blanket short-circuit stranded
 * failed/missing reversals permanently, compounding unrealised FX each period
 * (scjz.39). A prior with an active reversal is already covered and excluded; a
 * fresh PENDING reversal for a failed one is allowed because the idempotency
 * unique index is partial on active statuses.
 */
export function selectPriorRevaluationsToReverse(
  logs: Array<{ id: string; connector: string; payload: unknown }>,
  valuationDate: string,
): PriorRevaluation[] {
  const reversalSources = new Set<string>()
  const prior: PriorRevaluation[] = []

  for (const log of logs) {
    const payload = log.payload
    if (!isActivePayload(payload)) continue
    if (payload.kind === 'reversal' && typeof payload.sourceEntryId === 'string') {
      reversalSources.add(payload.sourceEntryId)
      continue
    }
    if (payload.kind !== 'revaluation') continue
    // Only strictly-earlier revaluations need reversing; >= valuationDate (same
    // day or future) is excluded here.
    if (typeof payload.valuationDate !== 'string' || payload.valuationDate >= valuationDate) continue
    if (payload.side !== 'receivable' && payload.side !== 'payable') continue
    prior.push({
      id: log.id,
      // o3d-j625 r2: off the ROW, so the reversal is attributed to the books its codes came out of
      // rather than to whichever connector is active when the reversal is raised.
      connector: log.connector,
      valuationDate: payload.valuationDate,
      side: payload.side,
      lines: parseJournalLines(payload.lines),
      documents: parseValuedDocuments(payload.documents),
    })
  }

  return prior.filter((entry) => !reversalSources.has(entry.id) && entry.lines.length > 0)
}

async function getPriorRevaluations(valuationDate: string): Promise<PriorRevaluation[]> {
  const logs = await db.accountingSyncLog.findMany({
    where: {
      type: 'UNREALISED_FX_JOURNAL',
      // o3d-3la07 (M10): the work slot's own statuses (PENDING / PROCESSING / SYNCED), stated once in
      // the ledger-standing module rather than re-spelled here.
      ...WORK_SLOT_OCCUPIED_WHERE,
    },
    orderBy: { createdAt: 'asc' },
    // o3d-j625 r2 (Codex MEDIUM 1): `connector` is SELECTED. Without it the reversal had no way to say
    // whose chart of accounts its lines were, and attributed them to the current settings object.
    select: { id: true, connector: true, payload: true, ...LEDGER_STANDING_SELECT },
  })
  // o3d-3la07 (M10, D2): an operator-typed document id still COUNTS here (the journal is claimed to
  // exist, so it is reversed / counted as reversed and never posted a second time) but the run says so:
  // the figures being reversed are the queued payload's, which is intent for an asserted row.
  await reportAssertedRevaluationRows(
    logs.filter((log) => isRevaluationOrReversal(log.payload)),
    'prior-revaluation-read',
    valuationDate,
  )
  return selectPriorRevaluationsToReverse(logs, valuationDate)
}

function isRevaluationOrReversal(payload: unknown): boolean {
  return isActivePayload(payload) && (payload.kind === 'revaluation' || payload.kind === 'reversal')
}

/**
 * o3d-3la07 (M10, D2) - AN UNREALISED-FX ROW THE RUN RELIED ON RESTS ON A PERSON'S WORD.
 *
 * "Has this journal been posted?" is an EXISTENCE question, so a SYNCED row with an operator-typed id
 * (ASSERTED_POSTED) still answers it (the alternative posts the journal twice), but never silently: one
 * WARNING per such row per run. Rows that are CONFIRMED_POSTED or live work are not reported.
 */
export async function reportAssertedRevaluationRows(
  rows: Array<LedgerStandingRow & { id: string }>,
  read: 'prior-revaluation-read' | 'same-date-check',
  valuationDate: string,
): Promise<number> {
  const asserted = rows.filter((row) => ledgerStanding(row) === 'ASSERTED_POSTED')
  if (asserted.length === 0) return 0
  const { logActivity } = await import('@/lib/activity-log')
  for (const row of asserted) {
    await logActivity({
      entityType: 'SYSTEM',
      action: 'unrealised_fx_relied_on_operator_assertion',
      tag: 'accounting',
      level: 'WARNING',
      description:
        `The unrealised FX run for ${valuationDate} relied on sync log ${row.id}, which an OPERATOR settled `
        + `as posted under the document id '${row.externalTransactionId ?? ''}'. IMS did not verify that document: `
        + 'the run counted it as existing (so no second journal is raised) but the figures it reverses are '
        + 'the queued payload, not what the ledger holds. Check the journal in the accounting system.',
      metadata: { syncLogId: row.id, read, valuationDate, settlementBasis: row.settlementBasis },
    }).catch(() => { /* a report that cannot be written must not abort the rest of the run */ })
  }
  return asserted.length
}

/**
 * o3d-j625 r3 (Codex HIGH 4) — "ALREADY REVALUED TODAY" IS A QUESTION ABOUT ONE CONNECTOR'S BOOKS,
 * AND IT WAS BEING ASKED OF EVERY CONNECTOR'S AT ONCE.
 *
 * This decides whether to SKIP the fresh revaluation. r2 declared that out of scope and unproven on the
 * grounds that it "only decides whether to skip work" — which is the defect, not the defence: the work
 * it skips is the writing of a journal, so a wrong `true` here is a journal silently not written. One
 * connector revalues on the 9th; the active connector then changes to a different one that afternoon;
 * the run reads the first connector's row, answers `true`, and the new connector's revaluation — whose
 * lines come from its own AR/AP control and unrealised-FX accounts, and which no other connector's row
 * can stand in for — never happens. Nothing reports it,
 * because skipping is the designed behaviour when the answer is `true`.
 *
 * Scoped to the connector whose chart this run is about, therefore. The idempotency keys the
 * revaluation enqueue uses (`unrealised-fx:revaluation:<date>:<side>`) are NOT connector-scoped either,
 * but they do not need to be for this: `queueAccountingSync` routes by `chartConnector` and each
 * connector queue applies its own already-present check, so the enqueue is per-connector even though
 * the key string is shared. This read is what had to learn the same scoping.
 *
 * DELIBERATELY NOT applied to `getPriorRevaluations`: that loop must see EVERY connector's live rows,
 * because a revaluation posted under a connector that has since been retired still has to be reversed,
 * and the reversal is routed by the SOURCE row's connector (see the loop). Narrowing that read to the
 * active connector would strand exactly the rows the r2 work exists to reverse.
 *
 * `null` — no connector switched on — answers `false`. Unreachable from `runArApFxRevaluation`, whose
 * `settings.syncEnabled` gate is `false` whenever the connector is `null`, and answered rather than
 * asserted because `false` is the safe direction: it means "do not skip", and the revaluation enqueue
 * then refuses on its own `chartConnector: null` and writes nothing.
 */
async function revaluedSidesForDate(
  valuationDate: string,
  connector: AccountingSettings['connector'],
): Promise<Set<FxSettlementSide>> {
  const sides = new Set<FxSettlementSide>()
  if (connector === null) return sides
  const logs = await db.accountingSyncLog.findMany({
    where: {
      type: 'UNREALISED_FX_JOURNAL',
      ...WORK_SLOT_OCCUPIED_WHERE,
      // o3d-j625 r3 (Codex HIGH 4): the whole point — another connector's revaluation for this date
      // does not relieve this connector of writing its own.
      connector,
    },
    select: { id: true, payload: true, ...LEDGER_STANDING_SELECT },
  })
  const matching = logs.filter((log) => {
    const payload = log.payload
    return isActivePayload(payload) &&
      payload.kind === 'revaluation' &&
      payload.valuationDate === valuationDate
  })
  // o3d-3la07 (M10, D2): existence question - an asserted row still counts, and is reported.
  await reportAssertedRevaluationRows(matching, 'same-date-check', valuationDate)
  // PER SIDE (o3d-q0x56.4): a side that was withheld for a missing rate queued nothing, so it is not in this set and
  // a same-day rerun does it once the rate exists. A row with no readable side counts for both (the safe direction:
  // it can only skip work that a row claims was done).
  for (const log of matching) {
    const side = (log.payload as RevaluationPayload).side
    if (side === 'receivable' || side === 'payable') sides.add(side)
    else { sides.add('receivable'); sides.add('payable') }
  }
  return sides
}

/**
 * o3d-hqvrp.60 - THE UNREALISED-FX POPULATION. Receivables are orders whose INVOICE IS IN THE LEDGER, by any route IMS records (o3d-cr517): the journal
 * revalues the ledger's receivable balance, and an order the ledger holds no invoice for (PENDING_PAYMENT, ON_HOLD, or any status before the invoice
 * posts) owes nothing there yet. "In the ledger" is the shared invoiced-revenue basis (`INVOICED_ORDER_WHERE`: IMS's `accountingInvoiceId`, or a
 * Xeroom-era invoice number on a WooCommerce-linked order, neither of which the daily batch's narrower IMS-only question may share) PLUS the orders in
 * `handPostedInvoiceOrderIds`: a SALES_INVOICE posted by hand and marked handled, or asserted by an operator, carries no back-reference at all.
 * A DRAFT order, a quotation and a cancelled one are not receivables either. There is deliberately NO refund-status filter: a fully refunded order
 * whose credit note has not reached the ledger is still open there, and one whose credit note has is netted to nothing by `receivableOutstanding`.
 * Exported so the population is testable.
 */
export const OPEN_RECEIVABLE_ORDER_WHERE = (baseCurrency: string, handPostedInvoiceOrderIds: readonly string[] = []) => ({
  currency: { not: baseCurrency },
  status: { notIn: ['CANCELLED', 'DRAFT'] as Array<'CANCELLED' | 'DRAFT'> },
  isQuote: false,
  OR: [
    ...(INVOICED_ORDER_WHERE.OR ?? []),
    ...(handPostedInvoiceOrderIds.length > 0 ? [{ id: { in: [...handPostedInvoiceOrderIds] } }] : []),
  ],
  totalForeign: { gt: 0 },
})

/**
 * THE REFUNDS THAT MAY REDUCE A RECEIVABLE (o3d-cr517): the live ones. Whether one DOES is decided in `getOpenReceivables` on the ledger basis (the
 * payable side's `supplierCreditNotes: { status: 'POSTED' }`): its credit note must have reached the ledger, which is `accountingCreditNoteId` (the
 * back-reference the posting writes) or a hand-posted / operator-asserted credit note (`handPostedLedgerDocumentIds`), neither of which writes it.
 * Netting a refund whose credit note is still queued would revalue less than the ledger's own balance. Exported so the basis is testable.
 */
// A refund that waits for its payment has reduced nothing in the ledger, so it reduces no receivable (the Xeroom arm below nets every refund it is given).
export const RECEIVABLE_NETTING_REFUND_WHERE = { deletedAt: null, ...REFUND_NOT_AWAITING_PAYMENT_WHERE }

/**
 * THE DOCUMENTS (by referenceId) OF ONE TYPE THAT REACHED THE LEDGER WITHOUT AN IMS BACK-REFERENCE: a sync row an operator ASSERTED posted, or a
 * refusal marked HANDLED BY HAND (`handled_manually`: the operator posted it themselves).
 */
async function handPostedLedgerDocumentIds(
  type: 'SALES_INVOICE' | 'CREDIT_NOTE',
  referenceType: 'SalesOrder' | 'SalesOrderRefund',
  referenceIds?: readonly string[],
): Promise<Set<string>> {
  if (referenceIds && referenceIds.length === 0) return new Set()
  const reference = referenceIds ? { referenceId: { in: [...referenceIds] } } : {}
  const [asserted, handled] = await Promise.all([
    db.accountingSyncLog.findMany({
      where: { type, referenceType, ...reference, ...ASSERTED_POSTED_WHERE },
      select: { referenceId: true },
    }),
    db.accountingPostingRefusal.findMany({
      where: { type, referenceType, ...reference, resolution: 'handled_manually' },
      select: { referenceId: true },
    }),
  ])
  return new Set([...asserted, ...handled].map((row) => row.referenceId))
}

/**
 * What is still owed on an order: total, less receipts, less the credit notes raised against it (a credit note reduces the
 * receivable until it is paid out, and the refund payment that settles it is not a receipt of the invoice). Never negative: a credit
 * beyond the invoice is owed TO the customer, not a receivable. Pure; Decimal throughout.
 */
export function receivableOutstanding(order: {
  totalForeign: unknown
  totalBase: unknown
  currency: string
  payments: Array<{ amount: unknown; currency: string }>
  /** `totalsBasis` / `totalBase` / `lines` are what lets a NET credit be read as its VAT-inclusive equivalent (o3d-cr517); absent = read `totalForeign` as it stands. */
  refunds: Array<{ totalForeign: unknown } & Partial<TurnoverRefund>>
}): { outstandingForeign: number; bookedBase: number } {
  const paid = order.payments.reduce((sum, payment) => (
    payment.currency === order.currency ? addMoney(sum, payment.amount as never) : sum
  ), toDecimal(0))
  // o3d-cr517: the order total is GROSS (VAT-inclusive) but a NET-basis refund's `totalForeign` is ex-VAT, so subtracting it left the
  // refunded VAT in the receivable. A NET credit that can be placed exactly is taken as its gross equivalent (the same reading the
  // aging reports use), in the order currency (see below); a credit that cannot be placed,
  // or a legacy/GROSS one, is read as it stands, exactly as before.
  const credited = order.refunds.reduce((sum, refund) => {
    const refundBase = toDecimal(refund.totalBase as never)
    if (refund.totalsBasis === 'NET' && refundBase.gt(0)) {
      const placed = refundCreditsAsGross([{ totalBase: refund.totalBase, totalsBasis: 'NET', lines: refund.lines }])
      // Grossed up in the ORDER's currency: the refund's own foreign total scaled by gross/net, so no base rounding and no order-level
      // ratio is involved (a fully refunded order leaves nothing outstanding even in a high-ratio currency).
      if (placed.bound === 'exact') return addMoney(sum, multiplyMoney(refund.totalForeign as never, placed.credit as never).div(refundBase) as never)
    }
    return addMoney(sum, refund.totalForeign as never)
  }, toDecimal(0))
  const outstandingForeign = roundAccountingMoney(subtractMoney(subtractMoney(order.totalForeign as never, paid), credited))
  if (outstandingForeign < 0.01) return { outstandingForeign: 0, bookedBase: 0 }
  // Prorate the stored base by the outstanding share (one fxRate per order).
  const totalForeign = toDecimal(order.totalForeign as never)
  const bookedBase = totalForeign.gt(0)
    ? multiplyMoney(order.totalBase as never, outstandingForeign).div(totalForeign).toNumber()
    : 0
  return { outstandingForeign, bookedBase }
}

/**
 * What is still owed on a supplier bill: total less the POSTED credit notes recorded against it (a DRAFT credit note has not reduced
 * the ledger payable). A bill has one paid stamp, no part-payments, so a credit note is the only way a bill is part-settled. Never
 * negative. The stored base is prorated by the outstanding share. Pure; Decimal throughout.
 */
export function payableOutstanding(invoice: {
  totalForeign: unknown
  totalBase: unknown
  supplierCreditNotes: Array<{ amountForeign: unknown }>
  /** The bill's currency and reverse-charge lines: what is owed is the NET PAYABLE (lib/domain/purchasing/bill-net-payable.ts), not the stored total that includes self-accounted VAT. Omitted = the stored total. */
  currency?: string
  lines?: ReadonlyArray<NetPayableLine> | null
}): { outstandingForeign: number; bookedBase: number } {
  const netBill = invoice.currency ? { totalForeign: invoice.totalForeign as never, totalBase: invoice.totalBase as never, lines: invoice.lines } : null
  const total = netBill ? billNetPayableForeign(netBill, invoice.currency!) : toDecimal(invoice.totalForeign as never)
  const credited = invoice.supplierCreditNotes.reduce((sum, cn) => sum.add(toDecimal(cn.amountForeign as never)), toDecimal(0))
  const outstanding = total.sub(credited)
  if (!outstanding.gt(0)) return { outstandingForeign: 0, bookedBase: 0 }
  // Preserve the stored bill precision (totalForeign is Decimal(18,4)); computeRealisedFx rounds the journal gain/loss to 2dp.
  const totalBase = netBill ? billNetPayableBase(netBill, invoice.currency!) : toDecimal(invoice.totalBase as never)
  const bookedBase = total.gt(0) ? totalBase.mul(outstanding).div(total) : toDecimal(0)
  return { outstandingForeign: outstanding.toNumber(), bookedBase: bookedBase.toNumber() }
}

export async function getOpenReceivables(baseCurrency: string): Promise<OpenBalance[]> {
  const handPostedInvoices = await handPostedLedgerDocumentIds('SALES_INVOICE', 'SalesOrder')
  const orders = await db.salesOrder.findMany({
    where: OPEN_RECEIVABLE_ORDER_WHERE(baseCurrency, [...handPostedInvoices]),
    select: {
      id: true,
      orderNumber: true,
      externalOrderNumber: true,
      invoiceNumber: true,
      accountingInvoiceId: true,
      shoppingLinks: { select: { connector: true, handLinked: true } },
      currency: true,
      totalForeign: true,
      totalBase: true,
      fxRateToBase: true,
      payments: {
        where: { refundId: null },
        select: { amount: true, currency: true },
      },
      refunds: { where: RECEIVABLE_NETTING_REFUND_WHERE, select: { id: true, accountingCreditNoteId: true, totalForeign: true, ...REFUND_TURNOVER_SELECT.select } },
    },
  })

  // A refund reduces the receivable once its credit note is in the ledger: back-referenced, or posted by hand / asserted (no back-reference).
  const unreferenced = orders.flatMap((order) => order.refunds.filter((refund) => !refund.accountingCreditNoteId).map((refund) => refund.id))
  const handPostedCreditNotes = await handPostedLedgerDocumentIds('CREDIT_NOTE', 'SalesOrderRefund', unreferenced)

  return orders.flatMap((order) => {
    // An order admitted ONLY through the incumbent arm (no IMS-posted invoice, a Xeroom-era invoice number) has its credit notes posted by Xeroom, which owns them
    // in P1/P2 and writes no IMS back-reference, handled refusal or assertion: every live refund is netted, as before. An IMS-posted invoice keeps the ledger test.
    const incumbentOnly = !order.accountingInvoiceId && Boolean(order.invoiceNumber)
      && invoiceNumberIsExternallySupplied(nonHandLinkedConnectors(order.shoppingLinks))
    const netted = incumbentOnly
      ? order.refunds
      : order.refunds.filter((refund) => refund.accountingCreditNoteId || handPostedCreditNotes.has(refund.id))
    const { outstandingForeign, bookedBase } = receivableOutstanding({ ...order, refunds: netted })
    if (outstandingForeign < 0.01) return []
    return [{
      id: order.id,
      reference: order.invoiceNumber ?? order.externalOrderNumber ?? order.orderNumber ?? order.id,
      side: 'receivable' as const,
      currency: order.currency,
      outstandingForeign,
      bookedRateToBase: Number(order.fxRateToBase),
      bookedBase,
    }]
  })
}

async function getOpenPayables(baseCurrency: string): Promise<OpenBalance[]> {
  const invoices = await db.purchaseInvoice.findMany({
    where: {
      paidAt: null,
      totalForeign: { gt: 0 },
      po: { currency: { not: baseCurrency } },
    },
    select: {
      id: true,
      invoiceNumber: true,
      totalForeign: true,
      totalBase: true,
      fxRateToBase: true,
      po: { select: { reference: true, currency: true } },
      lines: { select: { totalForeign: true, taxRateValue: true, taxReverseCharge: true } },
      supplierCreditNotes: { where: { status: 'POSTED' }, select: { amountForeign: true } },
    },
  })

  return invoices.flatMap((invoice) => {
    const { outstandingForeign, bookedBase } = payableOutstanding({ ...invoice, currency: invoice.po.currency })
    if (outstandingForeign <= 0) return []
    return [{
      id: invoice.id,
      reference: invoice.invoiceNumber ?? invoice.po.reference,
      side: 'payable' as const,
      currency: invoice.po.currency,
      outstandingForeign,
      bookedRateToBase: Number(invoice.fxRateToBase),
      bookedBase,
    }]
  })
}

async function buildRevaluationLines(params: {
  balances: OpenBalance[]
  side: FxSettlementSide
  valuationDate: string
  baseCurrency: string
  controlAccount: string
  fxGainLossAccount: string
}): Promise<{ lines: JournalLine[]; documents: number; skipped: SkippedRevaluation[]; valuations: ValuedDocument[] }> {
  // A valuation date is a BUSINESS DAY ('YYYY-MM-DD'): the rate is the latest one on or before the END of that day
  // (o3d-q0x56.16). `new Date('2026-06-30')` is midnight and would miss every rate fetched during the 30th.
  const valuationInstant = endOfBusinessDateUtc(params.valuationDate)
  const lines: JournalLine[] = []
  const skipped: SkippedRevaluation[] = []
  const valuations: ValuedDocument[] = []
  let documents = 0

  for (const balance of params.balances) {
    let settlementRateToBase: number
    try {
      settlementRateToBase = await db.$transaction((tx) => resolveSettlementFxRateToBase(tx, {
        currency: balance.currency,
        baseCurrency: params.baseCurrency,
        asOf: valuationInstant,
      }))
    } catch (error) {
      // A document with no usable rate is NOT revalued: no line is built for it, so nothing is posted at 1 or at
      // its booked rate. Any other failure is a fault, not a data gap, and still aborts the run.
      if (!isMissingFxRateError(error)) throw error
      skipped.push({
        side: params.side,
        documentId: balance.id,
        reference: balance.reference,
        currency: balance.currency,
        reason: error.reason,
        message: describeFxRefusal(error),
        outstandingForeign: balance.outstandingForeign,
      })
      continue
    }
    const revaluation = computeRealisedFx({
      side: params.side,
      amountForeign: balance.outstandingForeign,
      bookedRateToBase: balance.bookedRateToBase,
      settlementRateToBase,
      bookedBase: balance.bookedBase,
    })
    const journalLines = buildRealisedFxJournal({
      side: params.side,
      gainLossBase: revaluation.gainLossBase,
      controlAccount: params.controlAccount,
      fxGainLossAccount: params.fxGainLossAccount,
      description: `Unrealised FX ${revaluation.outcome} on ${balance.reference}`,
    })
    valuations.push({ documentId: balance.id, reference: balance.reference, currency: balance.currency, gainLossBase: revaluation.gainLossBase, outstandingForeign: String(balance.outstandingForeign) })
    if (journalLines.length === 0) continue
    lines.push(...journalLines)
    documents += 1
  }

  return { lines, documents, skipped, valuations }
}

async function reportWithheldSide(valuationDate: string, side: FxSettlementSide, skipped: SkippedRevaluation[]): Promise<void> {
  const { logActivity } = await import('@/lib/activity-log')
  await logActivity({
    entityType: 'SYSTEM',
    action: 'unrealised_fx_side_withheld_missing_rate',
    tag: 'accounting',
    level: 'WARNING',
    description:
      `The unrealised FX revaluation for ${valuationDate} WITHHELD the whole ${side === 'receivable' ? 'receivables (AR)' : 'payables (AP)'} side: `
      + `${skipped.length} open document${skipped.length === 1 ? ' has' : 's have'} no usable FX rate (${skipped.map((item) => `${item.reference} ${item.currency}: ${item.reason}`).join('; ')}). `
      + 'Nothing was reversed or posted for this side, so its previous valuation stays in force. Add the rate in Settings -> Currencies and rerun the revaluation.',
    metadata: { side, reason: 'side_withheld_missing_rate', valuationDate, skipped },
  }).catch(() => { /* a report that cannot be written must not abort the rest of the run */ })
}

async function reportSkippedRevaluations(valuationDate: string, skipped: SkippedRevaluation[]): Promise<void> {
  if (skipped.length === 0) return
  const { logActivity } = await import('@/lib/activity-log')
  for (const item of skipped) {
    await logActivity({
      entityType: 'SYSTEM',
      entityId: item.documentId,
      action: 'unrealised_fx_document_skipped_no_rate',
      tag: 'accounting',
      level: 'WARNING',
      description:
        `The unrealised FX revaluation for ${valuationDate} could not value ${item.side === 'receivable' ? 'order' : 'bill'} `
        + `${item.reference} (${item.currency}): ${item.message} Nothing was posted for it at a default or booked rate. `
        + (item.treatment === 'carried_forward'
          ? `Its PREVIOUS unrealised amount (${item.carriedGainLossBase}) was CARRIED FORWARD unchanged.`
          : item.treatment === 'excluded_not_in_prior'
            ? 'It was not in the previous journal, so it contributes nothing yet.'
            : 'The whole side was withheld.'),
      metadata: { ...item, valuationDate },
    }).catch(() => { /* a report that cannot be written must not abort the rest of the run */ })
  }
}

/**
 * THE PERIOD REVALUATION IS RETIRED FOR XERO (owner decision 2026-11-22).
 *
 * With multi-currency on, Xero revalues open foreign-currency invoices, bills and bank balances itself, at the report date, into its system
 * Unrealised Currency Gains account (Xero Central, "Foreign currency accounts in the chart of accounts" and "Foreign Currency Gains and
 * Losses report"). An IMS UNREALISED_FX_JOURNAL for the same balances is a second statement of the same movement, and its control leg is the
 * AR/AP control account, which Xero rejects on a manual journal. So:
 *   - the cron route (GET /api/cron/accounting-fx-revaluation) answers {@link retiredArApFxRevaluation} and runs nothing: no read of open
 *     documents, no rate lookup, no reversal, no journal, no activity entry. The route stays so a server cron still pointing at it gets a
 *     clean, named skip instead of a 404;
 *   - the enqueue chokepoint suppresses UNREALISED_FX_JOURNAL for Xero (isFxGainLossJournalSuppressed), revaluations and reversals alike;
 *   - the Xero processor retires any row already queued, with UNREALISED_FX_JOURNAL_RETIRED_REASON, and sends nothing.
 * Xero is the only accounting connector this build ships, so {@link runArApFxRevaluation} below has no production caller. It is kept, with
 * its tests, until it is deleted outright; nothing may call it for Xero.
 */
export const UNREALISED_FX_REVALUATION_RETIRED_REASON =
  'Retired: Xero revalues open foreign-currency invoices, bills and bank balances itself (unrealised currency gains in its reports), so IMS posts no unrealised FX revaluation journal. Nothing was read, queued or posted.'

/** The cron's answer since the retirement: a successful, named skip that did nothing. */
export function retiredArApFxRevaluation(input?: { valuationDate?: Date | string }): FxRevaluationResult {
  return {
    success: true,
    skipped: true,
    reason: UNREALISED_FX_REVALUATION_RETIRED_REASON,
    // A malformed ?date= no longer matters (nothing is valued), so it is not an error: today's business date is reported instead.
    valuationDate: (() => { try { return asDateOnly(input?.valuationDate) } catch { return asDateOnly() } })(),
    reversed: 0,
    revalued: 0,
    documents: 0,
    refused: 0,
    skippedNoRate: [],
    withheldSides: [],
  }
}

/** RETIRED for Xero: see {@link UNREALISED_FX_REVALUATION_RETIRED_REASON}. No production caller; the cron answers retiredArApFxRevaluation. */
export async function runArApFxRevaluation(input?: {
  valuationDate?: Date | string
}): Promise<FxRevaluationResult> {
  const valuationDate = asDateOnly(input?.valuationDate)
  const [settings, baseCurrency] = await Promise.all([
    getAccountingSettings(),
    getBaseCurrencyCode(),
  ])

  if (!settings.syncEnabled) {
    return { success: true, skipped: true, reason: 'Accounting sync disabled', valuationDate, reversed: 0, revalued: 0, documents: 0, refused: 0, skippedNoRate: [], withheldSides: [] }
  }
  if (!settings.unrealisedFxGainLossAccount) {
    return { success: false, error: 'Configure an unrealised FX gain/loss account before running revaluation.', valuationDate, reversed: 0, revalued: 0, documents: 0, refused: 0, skippedNoRate: [], withheldSides: [] }
  }
  const receivableAccounts = getUnrealisedFxAccounts(settings, 'receivable')
  const payableAccounts = getUnrealisedFxAccounts(settings, 'payable')
  if (!receivableAccounts || !payableAccounts) {
    return { success: false, error: 'Configure AR, AP, and unrealised FX accounts before running revaluation.', valuationDate, reversed: 0, revalued: 0, documents: 0, refused: 0, skippedNoRate: [], withheldSides: [] }
  }

  // Don't bail the whole run when today's revaluation already exists: the
  // reversal-retry loop below must still run so a prior reversal that failed (or
  // never queued) gets retried instead of being stranded (scjz.39). Only the
  // fresh revaluation step is skipped when it has already been queued today.
  const revaluedSides = await revaluedSidesForDate(valuationDate, settings.connector)

  // o3d-q0x56.4 (Codex R1 HIGH) - RESOLVE EVERY OPEN DOCUMENT'S RATE BEFORE ANYTHING IS REVERSED OR POSTED.
  //
  // A side is journalled as a whole: its prior journal is one entry covering all of its documents. If any open
  // document on a side has no usable rate, reversing that prior journal would back out a valuation we cannot
  // replace (and a mixed journal would be reversed in full for one missing document), and posting a new journal
  // without the document would misstate the side. So such a side is WITHHELD AS A WHOLE: no reversal, no new
  // journal, the prior valuation stays in force (the last correct statement), and the withholding is reported with
  // the skipped documents. The other side is unaffected. Nothing is queued for a withheld side, so it does not look
  // "revalued for this date" and a rerun after the rate is added does the side.
  type SidePlan = { done: boolean; built: Awaited<ReturnType<typeof buildRevaluationLines>> | null; withheld: boolean }
  const sidePlans = new Map<FxSettlementSide, SidePlan>()
  const skippedNoRate: SkippedRevaluation[] = []
  const withheldSides: WithheldSide[] = []
  const priorRevaluations = await getPriorRevaluations(valuationDate)
  for (const [side, load, accounts] of [
    ['receivable', getOpenReceivables, receivableAccounts],
    ['payable', getOpenPayables, payableAccounts],
  ] as const) {
    if (revaluedSides.has(side)) {
      sidePlans.set(side, { done: true, built: null, withheld: false })
      continue
    }
    const built = await buildRevaluationLines({
      balances: await load(baseCurrency),
      side,
      valuationDate,
      baseCurrency,
      controlAccount: accounts.controlAccount,
      fxGainLossAccount: accounts.fxGainLossAccount,
    })
    if (built.skipped.length === 0) {
      sidePlans.set(side, { done: false, built, withheld: false })
      continue
    }

    // o3d-q0x56.4 (Codex R4 HIGH) - PER-DOCUMENT CARRY-FORWARD, NOT A WHOLE-SIDE FREEZE.
    //
    // Withholding the side kept the previous journal in force for documents that have since CLOSED, leaving their
    // unrealised amounts on the books. The replacement for a side is instead built as
    //     the new valuation of every open document that HAS a rate
    //   + the PREVIOUS unrealised amount of every open document that has NO rate, carried forward unchanged
    // and a document that is closed contributes nothing. A document with no rate that was not in the previous
    // journal contributes nothing and is reported.
    //
    // The previous per-document amounts are recorded in each revaluation's own payload (`documents`, written from
    // this change on). A journal's LINES cannot stand in for them: they carry only a display reference in a
    // description, not a document id. So where any journal still in force for this side has no such record (posted
    // before this change), or cannot be reversed by this build (an unroutable source connector), the amounts cannot
    // be carried and the whole side is withheld exactly as before: nothing reversed, nothing posted, the previous
    // valuation stays in force. That is the stated limit for the first run after this change.
    const sidePriors = priorRevaluations.filter((prior) => prior.side === side)
    const withholdSide = async (because: string): Promise<void> => {
      const skipped = built.skipped.map((item) => ({ ...item, treatment: 'side_withheld' as const, withheldBecause: because }))
      sidePlans.set(side, { done: false, built, withheld: true })
      skippedNoRate.push(...skipped)
      withheldSides.push({ side, reason: 'side_withheld_missing_rate', skipped, detail: because })
      await reportSkippedRevaluations(valuationDate, skipped)
      await reportWithheldSide(valuationDate, side, skipped)
    }
    if (!sidePriors.every((prior) => prior.documents !== null && isRegisteredAccountingConnector(prior.connector))) {
      await withholdSide('a previous journal for this side has no per-document record (posted before they were recorded) or cannot be routed by this build')
      continue
    }
    // The journals still in force, newest first: a document's carried amount comes from the latest journal naming it.
    const newestFirst = [...sidePriors].sort((x, y) => y.valuationDate.localeCompare(x.valuationDate))
    const carriedLines: JournalLine[] = []
    const carriedValuations: ValuedDocument[] = []
    const unsafe: string[] = []
    const treated: SkippedRevaluation[] = []
    for (const item of built.skipped) {
      const previous = newestFirst.flatMap((prior) => prior.documents ?? []).find((doc) => doc.documentId === item.documentId)
      if (!previous) { treated.push({ ...item, treatment: 'excluded_not_in_prior' }); continue }
      // CARRY ONLY THE SHARE THAT BELONGS TO WHAT IS STILL OUTSTANDING (Codex R5): after a part-payment the previous
      // amount, struck on the whole balance, would otherwise be posted again for the half still owed.
      //     carried = previous amount x (outstanding now / outstanding then)
      // in Decimal, rounded half-up to 2 places (`roundAccountingMoney`, the posting precision). When the share
      // cannot be established safely the whole side is withheld instead, naming the document and the reason.
      const then = previous.outstandingForeign === undefined ? null : toDecimal(previous.outstandingForeign)
      const now = item.outstandingForeign === undefined || !Number.isFinite(item.outstandingForeign) ? null : toDecimal(item.outstandingForeign)
      let why: string | null = null
      if (then === null || !then.isFinite()) why = 'the previous journal did not record its outstanding balance'
      else if (!then.gt(0)) why = 'its outstanding balance in the previous journal was zero or negative'
      else if (previous.currency !== item.currency) why = `its currency changed (${previous.currency} to ${item.currency})`
      else if (now === null) why = 'its current outstanding balance could not be read'
      else if (now.gt(then)) why = `its outstanding balance GREW since the previous journal (${then.toString()} to ${now.toString()}, e.g. an amendment)`
      if (why !== null) { unsafe.push(`${item.reference}: ${why}`); continue }
      if (now === null || then === null) continue
      if (!now.gt(0)) { treated.push({ ...item, treatment: 'excluded_closed' }); continue }
      const carried = roundAccountingMoney(toDecimal(previous.gainLossBase).mul(now).div(then))
      carriedLines.push(...buildRealisedFxJournal({
        side,
        gainLossBase: carried,
        controlAccount: accounts.controlAccount,
        fxGainLossAccount: accounts.fxGainLossAccount,
        description: `Unrealised FX carried forward on ${item.reference} (no rate for ${valuationDate})`,
      }))
      carriedValuations.push({ documentId: item.documentId, reference: item.reference, currency: item.currency, gainLossBase: carried, outstandingForeign: now.toString(), carriedForward: true })
      treated.push({ ...item, treatment: 'carried_forward', carriedGainLossBase: carried })
    }
    if (unsafe.length > 0) {
      await withholdSide(unsafe.join('; '))
      continue
    }
    sidePlans.set(side, {
      done: false,
      built: { ...built, lines: [...built.lines, ...carriedLines], valuations: [...built.valuations, ...carriedValuations], skipped: treated },
      withheld: false,
    })
    skippedNoRate.push(...treated)
    await reportSkippedRevaluations(valuationDate, treated)
  }

  let reversed = 0
  // o3d-j625 r3 (Codex MEDIUM): enqueues that declined and left the posting owed. Counted apart from
  // `reversed`/`revalued`, which now count only what was actually queued.
  let refused = 0
  let revalued = 0
  let documents = 0

  // o3d-q0x56.4 (Codex R2 HIGH) - A SIDE'S REVERSALS AND ITS REPLACEMENT ARE ONE ATOMIC UNIT.
  //
  // They used to be queued as separate enqueues (all reversals first, then each side's replacement), each in its own
  // transaction. If the replacement was then refused - an earlier FAILED attempt for today with an unresolved
  // outcome, a retired chart, anything - the reversal had already committed: the ledger lost the prior valuation with
  // no replacement, and a rerun could not take the reversal back. (That ordering, and so the defect, was already on
  // development: the reversal loop ran before the revaluation enqueue there too.)
  //
  // Now each side's reversal(s) and replacement go through the TRANSACTIONAL enqueue inside one `db.$transaction`.
  // Any enqueue that comes back refused-and-owed throws `SideEnqueueRefused`, which rolls back EVERYTHING queued for
  // that side in this unit (the refusal is evaluated by the same enqueue that would write the row, in the same
  // transaction, so nothing is written before the replacement is known to be admissible). The side is then reported
  // as blocked, with the enqueue's own reason, and counted as refused; the other side is unaffected. `not-configured`
  // (a connector that does not post FX journals, Xero by design) is not a refusal and does not block. Any other
  // failure is a fault: it rolls the unit back and propagates, as before.
  for (const side of ['receivable', 'payable'] as const) {
    const plan = sidePlans.get(side)
    if (!plan || plan.withheld) continue

    const reversals: Array<{ prior: PriorRevaluation; lines: JournalLine[]; chartConnector: NonNullable<AccountingSettings['connector']> }> = []
    for (const prior of priorRevaluations.filter((entry) => entry.side === side)) {
      const lines = reverseJournalLines(prior.lines, `(reversal for ${prior.valuationDate})`)
      if (lines.length === 0) continue
      const chartConnector = isRegisteredAccountingConnector(prior.connector) ? prior.connector : null
      if (chartConnector === null) {
        const { logActivity } = await import('@/lib/activity-log')
        await logActivity({
          entityType: 'SYSTEM',
          action: 'unrealised_fx_reversal_unroutable_source_connector',
          tag: 'accounting',
          level: 'WARNING',
          description:
            `NOTHING WAS QUEUED. The unrealised FX revaluation of ${prior.valuationDate} (sync log `
            + `${prior.id}) was posted under accounting connector '${prior.connector}', which this build `
            + 'cannot route, so its reversal cannot be raised in the books its account codes belong to. '
            + 'This reversal is still OUTSTANDING and the unrealised FX from that date is still carried: '
            + 'reverse it by hand in that connector, or cancel the source row if it never posted.',
          metadata: {
            sourceEntryId: prior.id,
            sourceConnector: prior.connector,
            sourceValuationDate: prior.valuationDate,
            valuationDate,
          },
        }).catch(() => { /* a report that cannot be written must not abort the rest of the run */ })
        continue
      }
      reversals.push({ prior, lines, chartConnector })
    }
    const built = plan.done ? null : plan.built
    const replacementLines = built && built.lines.length > 0 ? built.lines : null
    if (reversals.length === 0 && !replacementLines) {
      if (built) documents += built.documents
      continue
    }

    const counted = { reversed: 0, revalued: 0 }
    try {
      await db.$transaction(async (tx) => {
        for (const { prior, lines, chartConnector } of reversals) {
          const outcome = await queueAccountingSyncTxWithOutcome(tx, {
            type: 'UNREALISED_FX_JOURNAL',
            referenceType: 'FxRevaluation',
            referenceId: valuationDate,
            payload: {
              kind: 'reversal',
              valuationDate,
              sourceEntryId: prior.id,
              sourceValuationDate: prior.valuationDate,
              side: prior.side,
              date: valuationDate,
              reference: `FXREV-${valuationDate}`,
              narration: `Reverse unrealised FX revaluation from ${prior.valuationDate}`,
              lines,
            },
            idempotencyKey: `unrealised-fx:reversal:${valuationDate}:${prior.id}`,
            // The SOURCE row's connector (o3d-j625 r2): its codes are that chart's.
            chartConnector,
          })
          if (outcome.queued) counted.reversed += 1
          else if (postingIsOwed(outcome)) throw new SideEnqueueRefused(`the reversal of the ${prior.valuationDate} valuation (sync log ${prior.id})`, outcome)
        }
        if (replacementLines && built) {
          const outcome = await queueAccountingSyncTxWithOutcome(tx, {
            type: 'UNREALISED_FX_JOURNAL',
            referenceType: 'FxRevaluation',
            referenceId: valuationDate,
            payload: {
              kind: 'revaluation',
              valuationDate,
              side,
              date: valuationDate,
              reference: `FXREV-${valuationDate}`,
              narration: `Unrealised ${side === 'receivable' ? 'AR' : 'AP'} FX revaluation at ${valuationDate}`,
              lines: replacementLines,
              documentCount: built.documents,
              // per-document amounts, so the NEXT run can carry a document forward if it has no rate then
              documents: built.valuations,
            },
            idempotencyKey: `unrealised-fx:revaluation:${valuationDate}:${side}`,
            // o3d-j625: `accounts.controlAccount` / `accounts.fxGainLossAccount` are this run's chart.
            chartConnector: settings.connector,
          })
          if (outcome.queued) counted.revalued += 1
          else if (postingIsOwed(outcome)) throw new SideEnqueueRefused(`the ${side === 'receivable' ? 'AR' : 'AP'} revaluation for ${valuationDate}`, outcome)
        }
      })
    } catch (error) {
      if (!(error instanceof SideEnqueueRefused)) throw error
      refused += 1
      const detail = `${error.what} was refused by the accounting queue (${error.outcome.reason ?? 'refused'}), so NOTHING was queued for the ${side === 'receivable' ? 'receivables (AR)' : 'payables (AP)'} side: its reversal(s) and replacement are one unit and were rolled back together. The previous valuation stays in force. Resolve the cause shown in the accounting activity log (for example a FAILED attempt for this date), then rerun.`
      withheldSides.push({ side, reason: 'side_blocked_enqueue_refused', skipped: [], detail })
      const { logActivity } = await import('@/lib/activity-log')
      await logActivity({
        entityType: 'SYSTEM',
        action: 'unrealised_fx_side_blocked_enqueue_refused',
        tag: 'accounting',
        level: 'WARNING',
        description: `The unrealised FX revaluation for ${valuationDate}: ${detail}`,
        metadata: { side, reason: 'side_blocked_enqueue_refused', valuationDate, enqueueReason: error.outcome.reason ?? null, enqueueConnector: error.outcome.connector ?? null },
      }).catch(() => { /* a report that cannot be written must not abort the rest of the run */ })
      // The refusal row the enqueue wrote INSIDE the rolled-back unit went with it, so the posting that is owed is
      // recorded again here, outside the transaction, where it survives (the exception inbox; clears when retried).
      try {
        await reportPostingNotQueued({
          entityType: 'SYSTEM',
          entityId: valuationDate,
          action: 'unrealised_fx_journal_not_queued',
          kind: 'unrealised_fx_journal',
          posting: `the ${side === 'receivable' ? 'AR' : 'AP'} unrealised FX revaluation for ${valuationDate}`,
          committed: 'the previous valuation stays in force (nothing was reversed or posted for this side)',
          remedy: 'Resolve the cause shown in the accounting activity log (for example a FAILED attempt for this date), then rerun the revaluation for this date.',
          outcome: error.outcome,
          metadata: { side, valuationDate, chartConnector: settings.connector },
        })
      } catch { /* the WARNING above already names it */ }
      continue
    }
    reversed += counted.reversed
    revalued += counted.revalued
    if (built) documents += built.documents
  }

  const noop = revaluedSides.size > 0 && reversed === 0 && revalued === 0 && refused === 0 && withheldSides.length === 0
  return {
    success: true,
    valuationDate,
    reversed,
    revalued,
    documents,
    refused,
    skippedNoRate,
    withheldSides,
    ...(noop ? { skipped: true, reason: 'Revaluation already queued for this date' } : {}),
    // Surfaced in the cron route's JSON body, beside the per-refusal WARNING the facade writes to the
    // activity log. Not `success: false`: the run did everything it could, and failing it would make the
    // cron retry a refusal that a retry cannot fix.
    ...(refused > 0 || skippedNoRate.length > 0
      ? {
          reason: [
            refused > 0
              ? `${refused} unrealised-FX journal${refused === 1 ? '' : 's'} could not be queued and `
                + 'remain OUTSTANDING — see the accounting activity log for which, and why.'
              : null,
            skippedNoRate.length > 0
              ? `${skippedNoRate.length} open document${skippedNoRate.length === 1 ? ' has' : 's have'} no usable FX rate `
                + `(${skippedNoRate.map((item) => `${item.reference} ${item.currency}: ${item.reason}`).join('; ')}). `
                + `Add the rate in Settings -> Currencies. Carried forward unchanged from the previous journal: ${skippedNoRate.filter((i) => i.treatment === 'carried_forward').map((i) => i.reference).join(', ') || 'none'}; `
                + `left out (not in the previous journal): ${skippedNoRate.filter((i) => i.treatment === 'excluded_not_in_prior').map((i) => i.reference).join(', ') || 'none'}`
                + (withheldSides.some((w) => w.reason === 'side_withheld_missing_rate')
                  ? `; WITHHELD as a whole (the carried share could not be established safely - see the withheld detail; nothing reversed or posted, the previous valuation stays in force): ${withheldSides.filter((w) => w.reason === 'side_withheld_missing_rate').map((w) => (w.side === 'receivable' ? 'AR' : 'AP')).join(', ')}.`
                  : '.')
              : null,
          ].filter(Boolean).join(' '),
        }
      : {}),
  }
}
