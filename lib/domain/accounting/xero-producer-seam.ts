import { producerBeforeCutoffNotice, producerHeldNotice, producerShadowNotice } from '@/lib/security/producer-disposition-constants'
import type { ProducerDecision } from '@/lib/security/producer-disposition'
import { createdBeforeCutoffFloor, producerCutoffFloor, producerOperationCutoffFloor, producerOperationEgressVerdict, producerSeamVerdict, readProducerEnforcement } from '@/lib/security/producer-seam'
import { AccountingSyncType } from '@/app/generated/prisma/client'
import { isParallelDraftPayload } from '@/lib/domain/accounting/parallel-draft-invoice'
import { explainProducerDisposition } from '@/lib/security/producer-disposition'
import type { OutboundConnector } from '@/lib/security/outbound-write-hold-constants'
import {
  ACCOUNTING_SYNC_TYPE_EXCLUSIONS,
  WRITER_OWNERSHIP_MAP,
  type MappedOperation,
  type OwnershipRow,
} from '@/lib/security/writer-ownership-map'

/**
 * THE XERO PRODUCER SEAM: WHAT `createAccountingSyncLogRow` ASKS BEFORE IT WRITES A QUEUED POSTING.
 *
 * Every queued Xero posting is an AccountingSyncLog row, and every row is created by that one primitive, so asking
 * here covers the facade enqueue, the in-transaction enqueue, the daily batches and the follow-ups at once. The
 * (destination, operation) of a row follows from its AccountingSyncType through the ownership map's own
 * `accountingSyncTypes`; this module holds no second table of types.
 *
 *   legacy   the producer hold is not enforced for the row's destination: the row is created exactly as before.
 *   live     enforced, and the decision is LIVE.
 *   shadow   enforced, and the decision is SHADOW: the caller records a shadow and queues nothing.
 *
 * Only connector 'xero' is asked. A type the ownership map excludes (a PDF fetch, an e-mail) is not a write to a
 * destination and is always legacy. An enforced destination with a type the map does not name is SHADOW: a posting
 * nobody has classified is not produced.
 */

type TypeIndexEntry = { destination: OutboundConnector; operation: string }

const TYPE_INDEX: ReadonlyMap<string, TypeIndexEntry> = (() => {
  const index = new Map<string, TypeIndexEntry>()
  for (const entry of WRITER_OWNERSHIP_MAP as readonly OwnershipRow[]) {
    if (entry.destination === 'customer-email') continue
    for (const type of entry.accountingSyncTypes ?? []) index.set(type, { destination: entry.destination, operation: entry.operation })
  }
  return index
})()

/** The (destination, operation) an AccountingSyncType produces, or null when the map does not name it. */
export function destinationAndOperationForSyncType(type: string): TypeIndexEntry | null {
  return TYPE_INDEX.get(type) ?? null
}

/** The payload fields a business-event date can be declared on (see XERO_OBLIGATION_SOURCES). */
const OBLIGATION_DATE_FIELDS = ['paymentDate', 'date'] as const
type ObligationDateField = (typeof OBLIGATION_DATE_FIELDS)[number]
const DATE_RE = /^\d{4}-\d{2}-\d{2}(?:[T ].*)?$/

/**
 * The business-event time of a queued posting, from the ONE payload field its type declares (XERO_OBLIGATION_SOURCES): the field the posting
 * path itself uses as the Xero document date, never "the first date found". A date without a time is read as the start of that day in UTC,
 * the earlier reading, so a posting dated on the live-from day itself is the safe side of the line. Undefined when that field is absent or
 * unreadable, whatever other dates the payload carries: the decision then treats an operation that requires the time as SHADOW.
 */
export function xeroObligationAt(payload: unknown, field: ObligationDateField | 'creditNoteDate'): Date | undefined {
  if (typeof payload !== 'object' || payload === null || Array.isArray(payload)) return undefined
  const value = (payload as Record<string, unknown>)[field]
  if (typeof value !== 'string' || !DATE_RE.test(value)) return undefined
  const at = new Date(value.includes('T') || value.includes(' ') ? value : `${value}T00:00:00Z`)
  return Number.isNaN(at.getTime()) ? undefined : at
}

/**
 * WHERE EACH ACCOUNTING SYNC TYPE GETS ITS BUSINESS-EVENT TIME (`obligationAt`), DECLARED ONCE.
 *
 *   payload         read from the named payload field by {@link xeroObligationAt}; the producer is responsible for writing it.
 *   parent          a follow-up: it inherits the obligation of the dated row it was raised from, found by walking the `sourceEntryId`
 *                   chain declared in `via` ({@link xeroResolveObligationAt}). `via[i]` lists the row types the i-th hop is allowed to reach;
 *                   the last hop is the dated ancestor and its payload date is the answer. A broken link, an unexpected type, a cycle, a
 *                   missing or compacted row all give NO obligation, and the follow-up is SHADOW (fail closed). The follow-up payload's own
 *                   date is never consulted: the walk's answer, including "none", is authoritative. The chain exists because a follow-up
 *                   payload carries no date, and adding one would change the hashed fields of the request it pins.
 *   not-applicable  the ownership map marks the operation `obligationTime: 'not-applicable'`: no event time is asked for.
 *   excluded        not a destination write (ACCOUNTING_SYNC_TYPE_EXCLUSIONS).
 *   dead            declared in the enum, no producer exists; kept so removing it stays a deliberate migration.
 *
 * A Record over the enum, so a new AccountingSyncType does not compile until it is declared here;
 * tests/accounting/xero-obligation-sources.test.ts pins every entry against the ownership map and the real payload builders.
 */
/*
 * WHY EACH `payload` FIELD IS THE ONE IT IS: it is the field the type's own posting path sends as the Xero document date (lib/connectors/xero/sync-processor.ts).
 *   date         SALES_INVOICE :6219, SALES_INVOICE_UPDATE :6264, PURCHASE_INVOICE :6295, PURCHASE_INVOICE_UPDATE :6322, CREDIT_NOTE :6694,
 *                PURCHASE_CREDIT_NOTE :6724, the manual-journal types (COGS_JOURNAL, INVENTORY_ADJUSTMENT, STOCK_IN_TRANSIT, STOCK_RECEIPT, COGS_REVERSAL,
 *                the daily batches and their reconciliations, UNEARNED_REV_REVERSAL, ALLOCATION_REVERSAL, MANUFACTURING_*) :6891 prepareManualJournal.
 *   paymentDate  INVOICE_PAYMENT :6352 and BILL_PAYMENT :6613 through moneyPostDateToSend; PURCHASE_CREDIT_NOTE_ALLOCATION is dated from `date`,
 *                not `paymentDate` (:6752-6757). The three money types are pinned to MONEY_POST_DATE_FIELD (lib/domain/accounting/ledger-settlement-evidence.ts:313)
 *                by tests/accounting/xero-obligation-sources.test.ts, so the two tables cannot drift.
 */
export type XeroObligationSource =
  | {
      kind: 'payload'
      field: (typeof OBLIGATION_DATE_FIELDS)[number]
      /**
       * A field that, WHEN THE PAYLOAD CARRIES IT, is the obligation date instead of `field` (read strictly: present but unreadable is undefined, never a fall
       * through). For a row whose posting date can be moved after it was raised while the business event stays where it was.
       */
      documentField?: 'creditNoteDate'
    }
  | { kind: 'parent'; via: ReadonlyArray<readonly AccountingSyncType[]> }
  | { kind: 'not-applicable' }
  | { kind: 'excluded' }
  | { kind: 'dead' }

export const XERO_OBLIGATION_SOURCES: Readonly<Record<AccountingSyncType, XeroObligationSource>> = {
  PURCHASE_INVOICE: { kind: 'payload', field: 'date' },
  PURCHASE_INVOICE_UPDATE: { kind: 'payload', field: 'date' },
  COGS_JOURNAL: { kind: 'payload', field: 'date' },
  INVENTORY_ADJUSTMENT: { kind: 'payload', field: 'date' },
  SALES_INVOICE: { kind: 'payload', field: 'date' },
  SALES_INVOICE_UPDATE: { kind: 'payload', field: 'date' },
  // The delete is dated by the document it removes: the producer writes the document's own date into `date`.
  SALES_INVOICE_DELETE: { kind: 'payload', field: 'date' },
  PURCHASE_INVOICE_DELETE: { kind: 'payload', field: 'date' },
  INVOICE_PAYMENT: { kind: 'payload', field: 'paymentDate' },
  // The bill attachment is raised from the posted purchase invoice row (enqueuePurchaseInvoiceFollowUps).
  BILL_ATTACHMENT: { kind: 'parent', via: [['PURCHASE_INVOICE', 'PURCHASE_INVOICE_UPDATE']] },
  INVOICE_PDF: { kind: 'excluded' },
  INVOICE_EMAIL: { kind: 'excluded' },
  // The invoice note is raised from the posted INVOICE_PDF row, which is raised from the posted sales invoice row (enqueueSalesInvoiceFollowUps).
  WC_INVOICE_NOTE: { kind: 'parent', via: [['INVOICE_PDF'], ['SALES_INVOICE', 'SALES_INVOICE_UPDATE']] },
  CREDIT_NOTE: { kind: 'payload', field: 'date' },
  // o3d-ngmt.22: the void carries the day it was raised (the payload's own `date`), the day the process-time hold is judged against.
  CREDIT_NOTE_VOID: { kind: 'payload', field: 'date' },
  PURCHASE_CREDIT_NOTE: { kind: 'payload', field: 'date' },
  PURCHASE_CREDIT_NOTE_ALLOCATION: { kind: 'payload', field: 'date' },
  // o3d-hqvrp.39: dated from the credit note's own date, carried on the payload by the producer (the settlement follows the document it settles).
  // #1130 review LOW-2: a refund payment re-dated to its cash-out day (o3d-l9gej) keeps the credit note's date in `creditNoteDate`, and that is the
  // obligation (creditNoteDate ?? date): the re-date moves the bank date, not the business event, so it cannot carry a settlement across the cut-off.
  CREDIT_NOTE_ALLOCATION: { kind: 'payload', field: 'date', documentField: 'creditNoteDate' },
  STOCK_IN_TRANSIT: { kind: 'payload', field: 'date' },
  STOCK_RECEIPT: { kind: 'payload', field: 'date' },
  COGS_REVERSAL: { kind: 'payload', field: 'date' },
  STOCK_ALLOCATION: { kind: 'dead' },
  DAILY_BATCH_REVENUE_DEFERRAL: { kind: 'payload', field: 'date' },
  DAILY_BATCH_INVENTORY_ALLOC: { kind: 'payload', field: 'date' },
  DAILY_BATCH_GROUP_B: { kind: 'payload', field: 'date' },
  DAILY_BATCH_INVENTORY_RECONCILIATION: { kind: 'payload', field: 'date' },
  DAILY_BATCH_COGS_RECONCILIATION: { kind: 'payload', field: 'date' },
  DAILY_BATCH_TRANSIT_RECONCILIATION: { kind: 'payload', field: 'date' },
  DAILY_BATCH_GRIR_RECLASS: { kind: 'payload', field: 'date' },
  UNEARNED_REV_REVERSAL: { kind: 'payload', field: 'date' },
  ALLOCATION_REVERSAL: { kind: 'payload', field: 'date' },
  BILL_PAYMENT: { kind: 'payload', field: 'paymentDate' },
  REALISED_FX_JOURNAL: { kind: 'not-applicable' },
  UNREALISED_FX_JOURNAL: { kind: 'not-applicable' },
  MANUFACTURING_JOURNAL: { kind: 'payload', field: 'date' },
  MANUFACTURING_RECLASS: { kind: 'payload', field: 'date' },
  PURCHASE_FX_VARIANCE: { kind: 'payload', field: 'date' },
  TAX_RATE_SYNC: { kind: 'not-applicable' },
}

/** The row a chain hop reads. */
export type ObligationParentRow = { type: string; connector: string; referenceType: string; referenceId: string; payload: unknown }

/** The part of a Prisma client {@link xeroResolveObligationAt} needs. Optional on purpose: a client that cannot read the parent gives no obligation. */
export type ObligationParentReader = {
  accountingSyncLog?: {
    findUnique?: (args: { where: { id: string }; select: { type: true; connector: true; referenceType: true; referenceId: true; payload: true } }) => Promise<ObligationParentRow | null>
  }
}

/** The declared payload field of a type, or undefined when the type is not payload-sourced. */
function declaredObligationAt(type: string, payload: unknown): Date | undefined {
  const source = (XERO_OBLIGATION_SOURCES as Readonly<Record<string, XeroObligationSource>>)[type]
  if (source?.kind !== 'payload') return undefined
  if (source.documentField && typeof payload === 'object' && payload !== null && !Array.isArray(payload)
    && (payload as Record<string, unknown>)[source.documentField] !== undefined) {
    return xeroObligationAt(payload, source.documentField)
  }
  return xeroObligationAt(payload, source.field)
}

/**
 * The business-event time of a queued posting: the declared field of its own payload, or for a follow-up (source kind `parent`) the declared field
 * of the dated ancestor its chain reaches. Every hop must be a row of the type that hop allows, of the SAME connector and about the SAME document
 * (referenceType and referenceId) as the follow-up: an enqueue site raises a follow-up for the document it just posted, so another document's row, or
 * another connector's, is a broken link. The chain is walked only when the hold is enforced for the follow-up's destination, so with the switch
 * off no query is made. Undefined whenever the time cannot be established (broken or mismatched link, cycle, missing or compacted row): the decision
 * then shadows an operation that requires it.
 */
export async function xeroResolveObligationAt(
  client: ObligationParentReader,
  input: { type: string; payload: unknown; connector: string; referenceType: string; referenceId: string; env?: Record<string, string | undefined> },
): Promise<Date | undefined> {
  const source = (XERO_OBLIGATION_SOURCES as Readonly<Record<string, XeroObligationSource>>)[input.type]
  if (source?.kind !== 'parent') return declaredObligationAt(input.type, input.payload)
  const target = destinationAndOperationForSyncType(input.type)
  const enforcement = readProducerEnforcement(input.env ?? process.env)
  if (!target || !enforcement.enforced || !enforcement.destinations.has(target.destination)) return undefined
  if (typeof client.accountingSyncLog?.findUnique !== 'function') return undefined
  const seen = new Set<string>()
  let payload: unknown = input.payload
  let ancestor: ObligationParentRow | null = null
  for (let hop = 0; hop < source.via.length; hop += 1) {
    if (typeof payload !== 'object' || payload === null || Array.isArray(payload)) return undefined
    const parentId = (payload as Record<string, unknown>).sourceEntryId
    if (typeof parentId !== 'string' || parentId === '' || seen.has(parentId)) return undefined
    seen.add(parentId)
    const parent = await client.accountingSyncLog.findUnique({
      where: { id: parentId },
      select: { type: true, connector: true, referenceType: true, referenceId: true, payload: true },
    })
    if (!parent || !(source.via[hop] as readonly string[]).includes(parent.type)) return undefined
    if (parent.connector !== input.connector || parent.referenceType !== input.referenceType || parent.referenceId !== input.referenceId) return undefined
    payload = parent.payload
    ancestor = parent
  }
  return ancestor ? declaredObligationAt(ancestor.type, ancestor.payload) : undefined
}

export type XeroSeamVerdict =
  | { kind: 'legacy' }
  | { kind: 'live'; destination: OutboundConnector; operation: string; decision: ProducerDecision }
  | {
      kind: 'shadow'
      destination: OutboundConnector
      operation: string
      decision: ProducerDecision
      /** The single-sourced operator sentence for this shadow. */
      notice: string
    }

/**
 * The time the decision is asked about. A follow-up (source kind `parent`) has ONLY the resolved value, absent included: its own payload may
 * carry a date of its own and that must never stand in for the ancestor's. Everything else reads its payload; an explicit value wins.
 */
function obligationAtOf(input: { type: string; payload: unknown; obligationAt?: Date }): Date | undefined {
  const source = (XERO_OBLIGATION_SOURCES as Readonly<Record<string, XeroObligationSource>>)[input.type]
  if (source?.kind === 'parent') return input.obligationAt
  return input.obligationAt ?? declaredObligationAt(input.type, input.payload)
}

/**
 * THE ONE EXCEPTION TO "XEROOM OWNS sales.invoice": an IMS parallel-phase DRAFT (lib/domain/accounting/parallel-draft-invoice.ts).
 *
 * It holds only when ALL of these do: the type is SALES_INVOICE; the caller says the admin switch is ON (`parallelDraftSwitchOn === true`: absent is off, so a
 * caller that never asked can never be exempted); the payload is a well-formed draft (stamp, draft mode, prefixed number); and the destination's outbound-write
 * grant is in force for this installation (the transport would refuse the write without it, so queueing work that can never be sent helps nobody). It never
 * applies to any other type, and never turns a legacy verdict into anything. The stamp alone is not enough: the switch is asked again at every boundary.
 */
export function parallelDraftSalesInvoiceExempt(input: {
  type: string
  payload: unknown
  parallelDraftSwitchOn?: boolean
  env?: Record<string, string | undefined>
  now?: Date
}): boolean {
  if (input.type !== 'SALES_INVOICE' || input.parallelDraftSwitchOn !== true || !isParallelDraftPayload(input.payload)) return false
  return parallelDraftGrantInForce(input)
}

/** The destination grant for Xero reads in force (granted), asked of the one decision that reads it. Never throws. */
function parallelDraftGrantInForce(input: { env?: Record<string, string | undefined>; now?: Date }): boolean {
  const context = { ...(input.env ? { env: input.env } : {}), ...(input.now ? { now: input.now } : {}) }
  return explainProducerDisposition('xero', 'sales.invoice', undefined, context).grant === 'granted'
}

export function xeroProducerSeamVerdict(input: {
  connector: string
  type: string
  payload: unknown
  /** True only when the admin switch for parallel-phase DRAFT sales invoices is ON (see {@link parallelDraftSalesInvoiceExempt}). Absent is off. */
  parallelDraftSwitchOn?: boolean
  /** The business-event time when it is not in the payload (a follow-up's parent: {@link xeroResolveObligationAt}). Wins over the payload. */
  obligationAt?: Date
  env?: Record<string, string | undefined>
  now?: Date
}): XeroSeamVerdict {
  if (input.connector !== 'xero') return { kind: 'legacy' }
  if (Object.prototype.hasOwnProperty.call(ACCOUNTING_SYNC_TYPE_EXCLUSIONS, input.type)) return { kind: 'legacy' }
  const context = { ...(input.env ? { env: input.env } : {}), ...(input.now ? { now: input.now } : {}) }
  const target = destinationAndOperationForSyncType(input.type)
  if (!target) {
    // A type the map does not name: nobody has said who writes it. Not produced while the hold is enforced.
    const enforcement = readProducerEnforcement(input.env ?? process.env)
    if (!enforcement.enforced || !enforcement.destinations.has('xero')) return { kind: 'legacy' }
    const decision: ProducerDecision = { disposition: 'SHADOW', reason: 'owner_unknown', owner: 'unknown', phase: 'P1', cutoff: null, grant: 'unreadable' }
    return { kind: 'shadow', destination: 'xero', operation: `unmapped:${input.type}`, decision, notice: producerShadowNotice({ connector: 'xero', reason: decision.reason, owner: decision.owner }) }
  }
  const verdict = producerSeamVerdict(
    target.destination,
    target.operation as MappedOperation<typeof target.destination>,
    obligationAtOf(input),
    context,
  )
  if (verdict.kind === 'legacy') return { kind: 'legacy' }
  if (verdict.kind === 'live') return { kind: 'live', destination: target.destination, operation: target.operation, decision: verdict.decision }
  if (parallelDraftSalesInvoiceExempt({ type: input.type, payload: input.payload, ...(input.parallelDraftSwitchOn !== undefined ? { parallelDraftSwitchOn: input.parallelDraftSwitchOn } : {}), ...(input.env ? { env: input.env } : {}), ...(input.now ? { now: input.now } : {}) })) {
    // A DRAFT beside the incumbent: produced and delivered although Xeroom owns the operation. The decision keeps the real phase, cut-off and grant.
    return { kind: 'live', destination: target.destination, operation: target.operation, decision: { ...verdict.decision, disposition: 'LIVE', reason: 'live' } }
  }
  return {
    kind: 'shadow',
    destination: target.destination,
    operation: target.operation,
    decision: verdict.decision,
    notice: producerShadowNotice({ connector: target.destination, reason: verdict.decision.reason, owner: verdict.decision.owner }),
  }
}

/**
 * THE ONE QUESTION "WOULD THIS SALES INVOICE UPDATE BE PRODUCED LIVE?", asked with the inputs the enqueue facade (createAccountingSyncLogRow) asks with: the row's connector, its
 * type and a payload carrying the date the update will carry (the declared obligation field, see XERO_OBLIGATION_SOURCES). The date check of an update whose original date is unknown
 * calls this with the date it is about to send (today), so the pre-check and the facade cannot decide on different inputs (a connector or an obligation time one of them left out).
 */
export function salesInvoiceUpdateSeamVerdict(input: { connector: string; date: string; env?: Record<string, string | undefined>; now?: Date }): XeroSeamVerdict {
  return xeroProducerSeamVerdict({ connector: input.connector, type: 'SALES_INVOICE_UPDATE', payload: { date: input.date }, ...(input.env ? { env: input.env } : {}), ...(input.now ? { now: input.now } : {}) })
}

/** True when the payload says its document date could not be read and today's date stands in for it (a SALES_INVOICE_UPDATE built with `dateUnknown`). Such a payload may only ever be a shadow. */
export function payloadDateIsUnknown(payload: unknown): boolean {
  return typeof payload === 'object' && payload !== null && !Array.isArray(payload) && (payload as Record<string, unknown>).dateUnknown === true
}

/**
 * Sync types whose writer is retired: a row of such a type is never delivered. The processor claims it and retires it (cancels it unsent) before the producer
 * decision and before any transport call (processClaimedEntry), so it needs no delivery hold; holding it would only leave it queued for ever, because a held
 * row is never claimed and so never reaches the retirement. TAX_RATE_SYNC: Xero is the tax-rate master (lib/accounting/tax-rate-master.ts).
 */
export const RETIRED_WRITER_SYNC_TYPES: readonly string[] = ['TAX_RATE_SYNC']

/**
 * THE DELIVERY GATE OF ONE QUEUED ACCOUNTING ROW, per operation: asked at the claim boundary, after the producer decision said LIVE. It answers for the
 * row's OWN operation (a bill and a daily batch are step X; the invoice note is step X too but writes to WooCommerce), so a destination opened by an
 * earlier step never lets a later step's row out. When the only thing missing is the owner's confirmation (absent, or not read yet) the row is HELD and
 * retried, with no attempt spent and nothing shadowed. Null when the row may be delivered, or the hold is not enforced, or the type is no destination write.
 */
export function xeroRowDeliveryHold(input: {
  type: string
  /** The row's payload and the admin switch, so a parallel-phase DRAFT sales invoice is let through (see {@link parallelDraftSalesInvoiceExempt}). */
  payload?: unknown
  parallelDraftSwitchOn?: boolean
  env?: Record<string, string | undefined>
  now?: Date
  attestations?: ReadonlySet<string>
}): { message: string; awaiting: boolean } | null {
  if (Object.prototype.hasOwnProperty.call(ACCOUNTING_SYNC_TYPE_EXCLUSIONS, input.type)) return null
  // A RETIRED WRITER IS NEVER HELD: the claim must reach it so it is retired, not left queued behind the hold (see RETIRED_WRITER_SYNC_TYPES).
  if (RETIRED_WRITER_SYNC_TYPES.includes(input.type)) return null
  const target = destinationAndOperationForSyncType(input.type)
  if (!target) return null
  if (parallelDraftSalesInvoiceExempt({ type: input.type, payload: input.payload, ...(input.parallelDraftSwitchOn !== undefined ? { parallelDraftSwitchOn: input.parallelDraftSwitchOn } : {}), ...(input.env ? { env: input.env } : {}), ...(input.now ? { now: input.now } : {}) })) return null
  const context = {
    ...(input.env ? { env: input.env } : {}),
    ...(input.now ? { now: input.now } : {}),
    ...(input.attestations ? { attestations: input.attestations } : {}),
  }
  const verdict = producerOperationEgressVerdict(target.destination, target.operation as MappedOperation<typeof target.destination>, context)
  if (verdict.kind !== 'held') return null
  return {
    message: producerHeldNotice({ connector: target.destination, reason: verdict.decision.reason, owner: verdict.decision.owner }),
    awaiting: verdict.awaiting !== undefined,
  }
}

/** Every accounting sync type whose delivery gate holds right now (see {@link xeroRowDeliveryHold}): a selection leaves these out so held rows cannot fill a bounded batch. */
export function xeroHeldDeliveryTypes(input: Omit<Parameters<typeof xeroRowDeliveryHold>[0], 'type' | 'payload'> = {}): AccountingSyncType[] {
  return Object.values(AccountingSyncType).filter((type) => {
    if (xeroRowDeliveryHold({ ...input, type }) === null) return false
    // With the parallel-draft switch ON and the grant in force, SALES_INVOICE rows are not left out of a selection: each row is judged on its own payload at the
    // claim boundary (a SALES_INVOICE row that is not a draft is still held there), so only the drafts are ever delivered.
    if (type === 'SALES_INVOICE' && input.parallelDraftSwitchOn === true && parallelDraftGrantInForce(input)) return false
    return true
  })
}

/**
 * THE WRITER-SIDE CUT-OFF FOR ACCOUNTING ROWS: EACH ROW IS FLOORED BY THE LIVE-FROM INSTANT OF THE DESTINATION IT WRITES TO.
 *
 * Every queued row is an AccountingSyncLog row, but not every type writes to Xero: a WC_INVOICE_NOTE writes to WooCommerce
 * (ownership map `order.invoice-note`). WooCommerce and Xero go live at independent instants, so a note row is floored by the
 * WooCommerce one and every other write type by the Xero one. A type that is no destination write at all (a PDF fetch, an e-mail)
 * is floored by nothing. The sets are derived from the ownership map, not listed twice.
 */
export const WOO_SYNC_TYPES: readonly string[] = [...TYPE_INDEX].filter(([, entry]) => entry.destination === 'woocommerce').map(([type]) => type)
export const NOT_A_XERO_WRITE: readonly string[] = [...Object.keys(ACCOUNTING_SYNC_TYPE_EXCLUSIONS), ...WOO_SYNC_TYPES]
/**
 * Types the ownership map does not name (and that are no PDF fetch or e-mail). Nobody has said which destination they write to, so they are
 * floored by EVERY destination's cut-off: the stricter reading, never the laxer one.
 */
export const UNMAPPED_SYNC_TYPES: readonly string[] = Object.values(AccountingSyncType)
  .filter((type) => !TYPE_INDEX.has(type) && !Object.prototype.hasOwnProperty.call(ACCOUNTING_SYNC_TYPE_EXCLUSIONS, type))
/** The types the WooCommerce floor governs: its own and the unmapped ones. */
export const WOO_FLOORED_TYPES: readonly string[] = [...WOO_SYNC_TYPES, ...UNMAPPED_SYNC_TYPES]

/** Which destinations' floors judge a row of this type: its own, both for an unmapped or unknown type, none for a PDF fetch or an e-mail. */
export function floorDestinationsForType(type: string | undefined): OutboundConnector[] {
  if (type !== undefined && Object.prototype.hasOwnProperty.call(ACCOUNTING_SYNC_TYPE_EXCLUSIONS, type)) return []
  if (type === undefined) return ['xero', 'woocommerce']
  const target = TYPE_INDEX.get(type)
  if (!target) return ['xero', 'woocommerce']
  return [target.destination]
}

type FloorContext = { env?: Record<string, string | undefined>; now?: Date }

/**
 * THE WRITER-SIDE CUT-OFF FOR XERO: the instant before which a QUEUED accounting row is never delivered by IMS, or null when no such
 * floor applies (the producer hold is not enforced for Xero, or Xero is not in its live phase: legacy behaviour, byte for byte).
 * Every claim, every oldest-first selection and every re-queue of an accounting sync row asks here, and asks again at the moment of its
 * own write: it reads the environment each time and caches nothing. Rows that write to WooCommerce use {@link wooAccountingCutoffFloor}.
 */
export function xeroCutoffFloor(context?: FloorContext): Date | null {
  return producerCutoffFloor('xero', context ?? {})
}

/**
 * The same cut-off for the accounting rows whose destination is WooCommerce (the invoice note): the live-from instant of the NOTE'S OWN step (step X),
 * not of the earliest step that opened WooCommerce. A note created after step M went live and before step X belongs to Xeroom, which still writes it.
 */
export function wooAccountingCutoffFloor(context?: FloorContext): Date | null {
  return producerOperationCutoffFloor('woocommerce', 'order.invoice-note', context ?? {})
}

/** The destination-level WooCommerce floor (earliest live step): the stricter-reading floor of a row type nobody has classified. */
function wooDestinationCutoffFloor(context?: FloorContext): Date | null {
  return producerCutoffFloor('woocommerce', context ?? {})
}

/** Whether ANY accounting-row floor is in force: the guard of the call sites that read a row's creation time only to compare it with a floor. */
export function accountingCutoffInForce(context?: FloorContext): boolean {
  return xeroCutoffFloor(context) !== null || wooAccountingCutoffFloor(context) !== null || wooDestinationCutoffFloor(context) !== null
}

/**
 * The operator sentence when a row may not be re-queued or delivered because it predates the cut-off, or null when it may (no floor,
 * created at or after it, or a type that is not a write to a destination at all: a PDF fetch and an e-mail are exactly as exempt as they are from
 * the producer decision). The floor is the one of the row's own destination. A row whose type is not given, or that the ownership map does not name,
 * is judged by every destination's floor: fail closed. The one place a re-queue path words this.
 */
export function xeroBeforeCutoffRefusal(
  row: { createdAt: Date | null | undefined; type?: string },
  context?: FloorContext,
): string | null {
  if (row.type !== undefined && Object.prototype.hasOwnProperty.call(ACCOUNTING_SYNC_TYPE_EXCLUSIONS, row.type)) return null
  // A retired writer is never sent, so no cut-off can protect anything by refusing it: it must reach the processor that retires it, however old it is.
  if (row.type !== undefined && RETIRED_WRITER_SYNC_TYPES.includes(row.type)) return null
  for (const connector of floorDestinationsForType(row.type)) {
    if (connector !== 'xero' && connector !== 'woocommerce') continue
    // A row of a type the map names for WooCommerce is judged by its OWN operation's floor; a type nobody classified by the destination-level one.
    const own = row.type !== undefined && TYPE_INDEX.has(row.type)
    const floor = connector === 'xero' ? xeroCutoffFloor(context) : own ? wooAccountingCutoffFloor(context) : wooDestinationCutoffFloor(context)
    if (floor !== null && createdBeforeCutoffFloor(row.createdAt, floor)) return producerBeforeCutoffNotice({ connector, cutoff: floor })
  }
  return null
}

/**
 * The NOT clause for the rows created before their own floor; none when no floor is in force. A WooCommerce-bound type (the invoice note) is
 * judged by its own operation's floor (`wooFloor`); a type nobody classified by the destination-level WooCommerce floor (`wooDestinationFloor`).
 */
function beforeFloorsClause(
  xeroFloor: Date | null,
  wooFloor: Date | null,
  wooDestinationFloor: Date | null,
  extra: Record<string, unknown>,
): { NOT?: Record<string, unknown> } {
  const parts: Record<string, unknown>[] = []
  if (xeroFloor !== null) parts.push({ ...extra, createdAt: { lt: xeroFloor }, type: { notIn: [...NOT_A_XERO_WRITE, ...RETIRED_WRITER_SYNC_TYPES] } })
  if (wooFloor !== null && WOO_SYNC_TYPES.length > 0) parts.push({ ...extra, createdAt: { lt: wooFloor }, type: { in: [...WOO_SYNC_TYPES] } })
  if (wooDestinationFloor !== null && UNMAPPED_SYNC_TYPES.length > 0) parts.push({ ...extra, createdAt: { lt: wooDestinationFloor }, type: { in: [...UNMAPPED_SYNC_TYPES] } })
  if (parts.length === 0) return {}
  return { NOT: parts.length === 1 ? parts[0] : { OR: parts } }
}

/**
 * The same rule as a where-fragment, for a claim or a selection: "NOT (created before its destination's floor AND a write type)". Empty with no
 * floor, so a query that spreads it is the legacy query exactly. The sync log's own statuses are untouched: a settled or cancelled row is not
 * delivered by any query that carries this, so it needs no exception here. `wooFloor` defaults to the invoice-note floor of this moment and
 * `wooDestinationFloor` to the destination-level WooCommerce floor.
 */
export function xeroNotBeforeCutoffWhere(
  floor: Date | null,
  wooFloor: Date | null = wooAccountingCutoffFloor(),
  wooDestinationFloor: Date | null = wooDestinationCutoffFloor(),
): { NOT?: Record<string, unknown> } {
  return beforeFloorsClause(floor, wooFloor, wooDestinationFloor, {})
}

/**
 * The same cut-off for a read that asks "is there earlier LIVE work for this key that I must wait behind?". A queued (PENDING) row created
 * before its floor can never be claimed, so waiting behind it is waiting for work that will not run: every later payment or update for the
 * document would be deferred for ever (a starvation behind a never-deliverable row). A PROCESSING row is NOT excluded: a claim taken before
 * the floor moved may still be in flight, and waiting behind an undetermined attempt is the money-safe answer. Empty with no floor, so a
 * query that spreads it is the legacy query exactly.
 */
export function xeroNotNeverDeliverablePendingWhere(
  floor: Date | null,
  wooFloor: Date | null = wooAccountingCutoffFloor(),
  wooDestinationFloor: Date | null = wooDestinationCutoffFloor(),
): { NOT?: Record<string, unknown> } {
  return beforeFloorsClause(floor, wooFloor, wooDestinationFloor, { status: 'PENDING' })
}
