import { randomUUID } from 'node:crypto'
import type { Prisma } from '@/app/generated/prisma/client'
import { transferHref } from '@/lib/inventory/transfer-url'

/**
 * REFUSED OR STALLED ACTIONS: ONE DURABLE RECORD OF "IMS WANTED THIS, A GATE SAID NO, AND NOTHING ELSE SAYS SO".
 *
 * Three defects shared one shape: an action was requested, a hard gate refused it, and the refusal left no record anywhere a person looks (a
 * string on a link, a `pending` result that read as "come back later", a log line nobody grepped). The refusing code always knew why. This module
 * is where it writes that down, once, so that:
 *
 *   - a refusal is a ROW (entity, action, gate), whose `permanence` says whether it can ever succeed: "not yet" and "never" stop looking alike;
 *   - the same refusal seen again is the SAME row: lastSeenAt moves, attempts counts, no duplicate is made (an upsert on the key, safe under concurrency);
 *   - the row has an AGE (firstSeenAt), and a refusal that stands past its severity's threshold becomes ONE alert (alertedAt makes it once per episode);
 *   - the SEVERITY comes from the INTENT (what was being changed), not from the bare fact of refusal: a line quantity or SKU change on an order being
 *     picked is serious, a note or a VAT number is noise. Escalating both equally teaches people to ignore the surface.
 *
 * The row holds NO personal data: the intent is the warehouse push summary (order number, SKUs, quantities, amounts) built by IMS, and the detail is
 * fixed wording built from a status token, never a remote error string.
 */

export const REFUSED_ACTION_PERMANENCE = ['PERMANENT', 'RETRYABLE'] as const
export type RefusedActionPermanence = (typeof REFUSED_ACTION_PERMANENCE)[number]

export const REFUSED_ACTION_SEVERITIES = ['LOW', 'MEDIUM', 'HIGH'] as const
export type RefusedActionSeverity = (typeof REFUSED_ACTION_SEVERITIES)[number]

/** The actions and gates this record is written for. A new instance adds its pair here, so the surface can name it. */
export const REFUSED_ACTIONS = {
  /** An amendment attempted after the warehouse order left NEW. */
  WMS_ORDER_AMEND: { label: 'Order change not applied in the warehouse', gates: ['WMS_ORDER_NOT_NEW', 'WMS_AMEND_UNBUILDABLE', 'WMS_SCOPE_UNSENDABLE', 'WMS_MERGE_HELD'] },
  /** A create IMS declined to send because the order has goods in more than one warehouse and the mixed-warehouse push is switched off: sending it whole would have the warehouse pick another warehouse's goods. Nothing was sent and no link was made; the order is offered again every sweep and the row closes when it is sent (split or reallocated so it is single-warehouse, or the mixed-warehouse push enabled) or the order ends. */
  WMS_ORDER_CREATE: { label: 'Order not sent to the warehouse: items in more than one warehouse', gates: ['WMS_ORDER_SPANS_WAREHOUSES'] },
  /** A warehouse order IMS adopted after an unrecorded create holds items no line of the order accounts for. The link is bound and the amend pass corrects what it can; the row closes when an amendment reconciles the item set (the warehouse order then holds exactly what IMS sends) or when the order ends, and otherwise stands, so a person checks the items in the warehouse. */
  WMS_ORDER_ADOPT: { label: 'Adopted warehouse order holds items IMS cannot match to a line', gates: ['WMS_ADOPTED_ITEM_UNMAPPED'] },
  /** A warehouse despatch for a mixed-warehouse order that IMS could not apply because the part it sent no longer matches the order's allocation and shipments. */
  WMS_DESPATCH_SCOPE: { label: 'Despatch does not match the part sent to the warehouse', gates: ['WMS_SCOPE_MISMATCH'] },
  /** A warehouse despatch held because the units it despatched differ (over or under) from the units IMS books. Closes when the order despatches. */
  WMS_DESPATCH_QUANTITY: { label: 'Despatched units differ from what IMS books', gates: ['WMS_QUANTITY_MISMATCH'] },
  /** A split warehouse order that can never complete in IMS because a part was cancelled. */
  WMS_SPLIT_ORDER_COMPLETE: { label: 'Split order cannot complete', gates: ['WMS_SPLIT_PART_CANCELLED'] },
  /** An ASN create refused because the purchase order's (or the transfer's) supplier has no warehouse supplier mapped. An operator maps it on the connector's supplier mapping screen. */
  WMS_ASN_SUPPLIER: { label: 'ASN not created: supplier not mapped in the warehouse', gates: ['WMS_SUPPLIER_UNMAPPED'] },
  /** A transfer's dispatch was cancelled in IMS and its warehouse ASN closed here: a person must ask the warehouse to cancel it (IMS writes nothing to the warehouse). Closes only when an operator presses Done (nothing in IMS can see the warehouse's ASN state). */
  WMS_ASN_CANCEL_REQUEST: { label: 'Ask the warehouse to cancel an ASN', gates: ['WMS_ASN_CANCEL_NOT_CONFIRMED'] },
  /** An order WooCommerce changed that IMS could not compare or decide about (live reads kept failing, or the warehouse state stayed unreadable through every live re-read), or a PAID order WooCommerce increased (WC_PAID_INCREASE: no warehouse order to carry the task). Nothing was changed, refunded or sent; a person decides. */
  WC_ORDER_AMENDMENT: { label: 'WooCommerce order change not acted on: IMS could not decide', gates: ['WC_AMENDMENT_RECHECK_EXHAUSTED', 'WC_PAID_INCREASE'] },
  /** An UNPAID order edited in WooCommerce that IMS could not rewrite exactly (an unknown SKU, a tax or total mismatch, a currency difference, ...), or that was edited after picking with no warehouse order to carry a task. Nothing was written; a person decides. */
  WC_ORDER_REWRITE: { label: 'WooCommerce order edit not applied: IMS could not take it exactly', gates: ['WC_REWRITE_REFUSED', 'WC_REWRITE_AFTER_PICKING'] },
  /** An open allocated order with no IMS push link to the warehouse has kept stock align-down held for a long time (owner ruling 2026-12-03: the block stays, an operator is told). Closes when the order is linked, shipped, cancelled or no longer allocated. */
  WMS_ALIGN_DOWN_BLOCKED: { label: 'Order with no warehouse link is blocking stock align-down', gates: ['WMS_UNLINKED_ORDER_BLOCKS_ALIGN_DOWN'] },
  /** A sales invoice or credit note posted with its coupon discount on the discount account whose returned Xero total or VAT differs from what IMS predicted for the document it sent. Nothing is reversed; it is raised so someone looks. */
  XERO_COUPON_SHAPE: { label: 'Coupon-discount document needs an operator', gates: ['XERO_RESPONSE_TOTALS_DIFFER', 'CREDIT_NOTE_SHAPE_MISMATCH'] },
  /** A sales invoice whose store credit (a refund's credit note) could not be settled the intended way: either the credit note could not be allocated before posting and the credit was booked on the issued-credit liability (813) instead, the allocation failed after the invoice posted, the nightly check found a posted credit invoice with no record of its allocation, or the invoice was parked for a missing number and cannot be released. A person checks the credit note in the ledger. */
  XERO_STORE_CREDIT_SETTLEMENT: { label: 'Store credit settled by a fallback: review the credit note', gates: ['SC_CREDIT_NOTE_NOT_ALLOCATABLE', 'SC_ALLOCATION_FAILED', 'SC_ALLOCATION_UNRECORDED', 'SC_ALLOCATION_RECORD_UNWRITTEN', 'SC_HELD_INVOICE_NOT_RELEASABLE'] },
  /** A refund of a shop order IMS does not book (sent before IMS started, or not held in IMS), raised so a person checks whether goods came back (lib/domain/prestart-refunds/task.ts, the ONLY writer: one row per shop refund, never reopened). Closes only when a person records the outcome. */
  PRESTART_REFUND: { label: 'Shop refund IMS cannot book: check whether goods came back', gates: ['ORDER_BEFORE_START', 'ORDER_NOT_HELD', 'CUTOFF_MISSING'] },
} as const
export type RefusedActionName = keyof typeof REFUSED_ACTIONS

/** The store-credit gates an operator closes with Mark handled: the credit note may still be unapplied in the ledger, and only a person can check. */
export const STORE_CREDIT_MARK_HANDLED_GATES = ['SC_ALLOCATION_UNRECORDED', 'SC_ALLOCATION_FAILED'] as const
export function isStoreCreditMarkHandledRow(row: { action: string; gate: string }): boolean {
  return row.action === 'XERO_STORE_CREDIT_SETTLEMENT' && (STORE_CREDIT_MARK_HANDLED_GATES as readonly string[]).includes(row.gate)
}
/** Where an operator opens these rows: reachable with sales.refund (Admin, Manager, Finance), unlike Sync > Exceptions (sync). */
export const STORE_CREDIT_WARNINGS_URL = '/sales/store-credit-warnings'
/** Who an alert for this row goes to: Finance acts on store-credit warnings, so it is told as well as the admins. */
export function refusedActionAlertRoles(row: { action: string; gate: string }): Array<'ADMIN' | 'FINANCE'> {
  return isStoreCreditMarkHandledRow(row) ? ['ADMIN', 'FINANCE'] : ['ADMIN']
}

/** What a refusal's entity is. */
export const REFUSED_ACTION_ENTITY_SALES_ORDER = 'SALES_ORDER'
/** The entity of an ASN cancel request: the wms_asn_maps row id. */
export const REFUSED_ACTION_ENTITY_WMS_ASN = 'WMS_ASN_MAP'

/**
 * HOW LONG A REFUSAL MAY STAND BEFORE IT IS AN ALERT, per severity. `null` = never alerts (it stays on the exceptions page, and is not counted in the
 * banner): the noise tier. Named constants, not a setting: nothing else in IMS tunes an alert age from settings, and these are policy, not configuration.
 *
 *   HIGH    2 hours: a quantity or SKU change on an order the warehouse is already handling, and the warehouse is about to act on stale lines.
 *   MEDIUM  24 hours: a condition that stops an order completing in IMS, and one that changes how it ships.
 *   LOW     never: a VAT number, a note, a price: it changes nothing the warehouse does.
 */
export const REFUSED_ACTION_ALERT_AFTER_MS: Readonly<Record<RefusedActionSeverity, number | null>> = {
  HIGH: 2 * 60 * 60 * 1000,
  MEDIUM: 24 * 60 * 60 * 1000,
  LOW: null,
}

/** How many unresolved rows one escalation pass will alert on (oldest first); the rest wait for the next pass. */
export const REFUSED_ACTION_ESCALATION_BATCH = 100

// ---------------------------------------------------------------------------------------------------------------------------------------
// Severity from intent
// ---------------------------------------------------------------------------------------------------------------------------------------

type IntentLine = { sku: string; quantity: number }

/**
 * Did the amendment change what the warehouse has to PICK? `recorded` is the lines IMS last recorded on the warehouse order (null/empty = no usable
 * record). The comparison is by SKU, summed, so a re-ordering is not a change.
 *   CHANGED   a SKU or a quantity differs: the warehouse is working from stale lines.
 *   UNCHANGED the same lines: only money, courier or other header data moved.
 *   UNKNOWN   no usable record to compare against: a change to the lines cannot be ruled out.
 */
export type AmendmentLineChange = 'CHANGED' | 'UNCHANGED' | 'UNKNOWN'

function bySku(lines: ReadonlyArray<IntentLine>): Map<string, number> {
  const out = new Map<string, number>()
  for (const line of lines) out.set(line.sku, (out.get(line.sku) ?? 0) + Number(line.quantity))
  return out
}

export function classifyAmendmentLineChange(intentLines: ReadonlyArray<IntentLine>, recorded: ReadonlyArray<IntentLine> | null | undefined): AmendmentLineChange {
  if (!recorded || recorded.length === 0) return 'UNKNOWN'
  const want = bySku(intentLines)
  const have = bySku(recorded)
  if (want.size !== have.size) return 'CHANGED'
  for (const [sku, quantity] of want) if (have.get(sku) !== quantity) return 'CHANGED'
  return 'UNCHANGED'
}

/**
 * The severity of an amendment the warehouse order could not take. Orders reach the amendment pass only while PROCESSING or ALLOCATED in IMS (not
 * despatched there), so the warehouse is either about to pick the order or already picking it: a change to the lines is HIGH. A change that cannot be
 * ruled out (no recorded lines) is HIGH as well: the safe side, and rare. Everything else (a VAT number, a note, a price, a discount) changes nothing
 * the warehouse does and is LOW.
 */
export function amendmentSeverity(lineChange: AmendmentLineChange): RefusedActionSeverity {
  return lineChange === 'UNCHANGED' ? 'LOW' : 'HIGH'
}

// ---------------------------------------------------------------------------------------------------------------------------------------
// The upsert, and resolution
// ---------------------------------------------------------------------------------------------------------------------------------------

export type RefusedActionInput = {
  entityType: string
  entityId: string
  action: RefusedActionName
  gate: string
  permanence: RefusedActionPermanence
  severity: RefusedActionSeverity
  /** PII-free: what IMS was trying to do. */
  intent?: Prisma.InputJsonValue | null
  /** One fixed-wording line. Never remote free text. */
  detail?: string | null
  /** An OPEN row that gained new evidence (for example one more lost invoice) clears alertedAt, so the escalation alerts it again. Default: an open row keeps its alertedAt. */
  reAlert?: boolean
  /** On a conflict, keep the stored detail and append this input's detail to it (one atomic statement, so concurrent writers never lose a line), unless the stored text already contains this marker. */
  appendDetailUnlessContains?: string
  /** With appendDetailUnlessContains: a RESOLVED row refused again starts fresh detail instead of appending. Only for a row whose text is a list of invoices to handle (SC_ALLOCATION_FAILED); a row whose text is evidence for another check keeps it. */
  resetDetailOnReopen?: boolean
  now?: Date
}

export type RecordedRefusal = {
  id: string
  /** True when this call began an episode (a new row, or a resolved row refused again): the first sighting. */
  episodeStarted: boolean
  attempts: number
}

type RawClient = Pick<Prisma.TransactionClient, '$queryRaw'>

/**
 * Record a refusal. IDEMPOTENT on (entityType, entityId, action, gate): INSERT ... ON CONFLICT DO UPDATE, so two overlapping writers make one row.
 *
 *   - A standing refusal seen again: lastSeenAt moves forward (never back), attempts counts, the intent and detail are the latest (the amendment is a
 *     full push, so the latest intent includes every earlier change), the severity is the latest, and firstSeenAt and alertedAt are kept (alertedAt clears when the caller passes reAlert: new evidence on an open row alerts again).
 *   - A RESOLVED row refused again is a NEW episode on the same row: firstSeenAt restarts, attempts restarts, alertedAt clears, resolvedAt clears.
 */
export async function recordRefusedAction(client: RawClient, input: RefusedActionInput): Promise<RecordedRefusal> {
  const at = (input.now ?? new Date()).toISOString()
  const intent = input.intent === undefined || input.intent === null ? null : JSON.stringify(input.intent)
  const rows = await client.$queryRaw<Array<{ id: string; attempts: number }>>`
    INSERT INTO refused_actions (id, entity_type, entity_id, action, gate, permanence, severity, intent, detail, attempts, first_seen_at, last_seen_at)
    VALUES (${randomUUID()}, ${input.entityType}, ${input.entityId}, ${input.action}, ${input.gate},
            ${input.permanence}::"RefusedActionPermanence", ${input.severity}::"RefusedActionSeverity", ${intent}::jsonb, ${input.detail ?? null},
            1, ${at}::timestamptz AT TIME ZONE 'UTC', ${at}::timestamptz AT TIME ZONE 'UTC')
    ON CONFLICT (entity_type, entity_id, action, gate) DO UPDATE SET
      permanence = EXCLUDED.permanence,
      severity = EXCLUDED.severity,
      intent = EXCLUDED.intent,
      detail = CASE
        WHEN ${input.appendDetailUnlessContains ?? null}::text IS NOT NULL AND refused_actions.detail IS NOT NULL AND NOT (${input.resetDetailOnReopen === true} AND refused_actions.resolved_at IS NOT NULL)
          THEN CASE WHEN position(${input.appendDetailUnlessContains ?? null}::text IN refused_actions.detail) > 0 THEN refused_actions.detail ELSE refused_actions.detail || ' ' || EXCLUDED.detail END
        ELSE EXCLUDED.detail END,
      attempts = CASE WHEN refused_actions.resolved_at IS NULL THEN refused_actions.attempts + 1 ELSE 1 END,
      first_seen_at = CASE WHEN refused_actions.resolved_at IS NULL THEN refused_actions.first_seen_at ELSE EXCLUDED.first_seen_at END,
      last_seen_at = GREATEST(refused_actions.last_seen_at, EXCLUDED.last_seen_at),
      alerted_at = CASE WHEN refused_actions.resolved_at IS NULL AND NOT ${input.reAlert === true} THEN refused_actions.alerted_at ELSE NULL END,
      resolution = NULL,
      resolved_at = NULL
    RETURNING id, attempts
  `
  const row = rows[0]!
  return { id: row.id, attempts: row.attempts, episodeStarted: row.attempts === 1 }
}

/** Why a row was closed. */
export type RefusedActionResolution = 'ACTION_SUCCEEDED' | 'NO_LONGER_NEEDED' | 'OPERATOR_CONFIRMED'

/** Close every open refusal of this entity (and, when named, this action and gate). Returns how many rows were closed. Safe to call when there is none. */
export async function resolveRefusedActions(
  client: Pick<Prisma.TransactionClient, 'refusedAction'>,
  where: { entityType: string; entityId: string; action?: RefusedActionName; gate?: string | readonly string[]; exceptGate?: string | readonly string[] },
  resolution: RefusedActionResolution,
  now: Date = new Date(),
): Promise<number> {
  const { count } = await client.refusedAction.updateMany({
    where: { entityType: where.entityType, entityId: where.entityId, resolvedAt: null, ...(where.action ? { action: where.action } : {}), ...(where.gate ? { gate: typeof where.gate === 'string' ? where.gate : { in: [...where.gate] } } : where.exceptGate ? { gate: typeof where.exceptGate === 'string' ? { not: where.exceptGate } : { notIn: [...where.exceptGate] } } : {}) },
    data: { resolvedAt: now, resolution },
  })
  return count
}

/**
 * Close the open sales-order refusals whose order no longer needs the action: it was cancelled, fully refunded, despatched or completed, or deleted.
 * One statement, so it is cheap to run every pass. (A refusal against an order still in flight stays open until it succeeds or the order ends.)
 *
 * EXCEPT a store-credit allocation that is lost (SC_ALLOCATION_UNRECORDED, HIGH: the raiser's row) or failed after the invoice posted (SC_ALLOCATION_FAILED, HIGH): the order's shipping state
 * says nothing about whether a Xero credit note was applied, so those rows close only when an operator marks them handled (markStoreCreditAllocationHandledAction). A LOW row on the
 * UNRECORDED gate (an older "applied, no action needed" note) still closes with the order.
 */
export async function resolveObsoleteRefusedActions(client: RawClient, now: Date = new Date()): Promise<number> {
  const at = now.toISOString()
  const rows = await client.$queryRaw<Array<{ id: string }>>`
    UPDATE refused_actions r
       SET resolved_at = ${at}::timestamptz AT TIME ZONE 'UTC', resolution = 'NO_LONGER_NEEDED'
     WHERE r.resolved_at IS NULL
       AND r.entity_type = ${REFUSED_ACTION_ENTITY_SALES_ORDER}
       AND NOT (r.action = 'XERO_STORE_CREDIT_SETTLEMENT' AND r.gate IN ('SC_ALLOCATION_UNRECORDED', 'SC_ALLOCATION_FAILED') AND r.severity::text = 'HIGH')
       AND NOT EXISTS (
         SELECT 1 FROM sales_orders o
          WHERE o.id = r.entity_id
            AND o.status::text NOT IN ('CANCELLED', 'SHIPPED', 'COMPLETED', 'DELIVERED')
            AND o."refundStatus"::text <> 'FULL'
       )
    RETURNING r.id
  `
  return rows.length
}

// ---------------------------------------------------------------------------------------------------------------------------------------
// Age-based escalation
// ---------------------------------------------------------------------------------------------------------------------------------------

export type EscalationRow = {
  id: string
  entityType: string
  entityId: string
  action: string
  gate: string
  severity: RefusedActionSeverity
  permanence: RefusedActionPermanence
  intent: Prisma.JsonValue | null
  detail: string | null
  attempts: number
  firstSeenAt: Date
}

/** The IMS order number kept in the intent, for display; the entity id otherwise. */
export function refusedActionSubject(row: Pick<EscalationRow, 'entityId' | 'intent'>): string {
  const intent = row.intent
  if (intent && typeof intent === 'object' && !Array.isArray(intent) && typeof intent.orderNumber === 'string' && intent.orderNumber !== '') return intent.orderNumber
  return row.entityId
}

export function refusedActionLabel(action: string): string {
  return (REFUSED_ACTIONS as Record<string, { label: string }>)[action]?.label ?? action
}

/** The alert text. Fixed wording: what, which order, how long, whether it can ever succeed. No remote text, no personal data. */
export function describeRefusedActionAlert(row: EscalationRow, now: Date): { title: string; message: string; actionUrl: string } {
  const days = Math.max(0, Math.floor((now.getTime() - row.firstSeenAt.getTime()) / 86_400_000))
  const hours = Math.max(0, Math.floor((now.getTime() - row.firstSeenAt.getTime()) / 3_600_000))
  const age = days >= 1 ? `${days} day${days === 1 ? '' : 's'}` : `${hours} hour${hours === 1 ? '' : 's'}`
  const standing = row.permanence === 'PERMANENT' ? 'It will not succeed on its own.' : 'IMS is still retrying it.'
  if (row.action === 'WMS_ASN_CANCEL_REQUEST') {
    // An ASN cancel request is not an order change IMS is retrying: a person has to ask the warehouse. Its own wording, never the order-shaped text.
    const transferId = row.intent && typeof row.intent === 'object' && !Array.isArray(row.intent) && typeof row.intent.transferId === 'string' && row.intent.transferId !== '' ? row.intent.transferId : null
    return {
      title: refusedActionLabel(row.action),
      actionUrl: transferId ? transferHref(transferId) : '/sync/exceptions',
      message: `The dispatch of transfer ${refusedActionSubject(row)} was cancelled in IMS and its warehouse ASN was closed here, but the warehouse has not been asked to cancel it (${age} ago). IMS cannot cancel an ASN in the warehouse system. Open the transfer, or Sync > Exceptions to copy the request, raise it with the warehouse, then press Done.`,
    }
  }
  if (isStoreCreditMarkHandledRow(row)) {
    return {
      title: `${refusedActionLabel(row.action)}`,
      actionUrl: STORE_CREDIT_WARNINGS_URL,
      message: `${refusedActionLabel(row.action)} for order ${refusedActionSubject(row)}: raised ${row.attempts} time${row.attempts === 1 ? '' : 's'} over ${age}. ${standing}${row.detail ? ` ${row.detail}` : ''} Open Sales > Store-credit warnings to see it and mark it handled.`,
    }
  }
  if (row.action === 'PRESTART_REFUND') {
    // Nothing is retrying this one: a person checks the goods. Its own wording, never "refused N times".
    return {
      title: refusedActionLabel(row.action),
      actionUrl: '/sync/exceptions',
      message: `A refund of shop order ${refusedActionSubject(row)} has waited ${age} for a person.${row.detail ? ` ${row.detail}` : ''} Open Sync > Exceptions to see the refunded items and record what happened.`,
    }
  }
  return {
    title: `${refusedActionLabel(row.action)}`,
    actionUrl: '/sync/exceptions',
    message: `${refusedActionLabel(row.action)} for order ${refusedActionSubject(row)}: refused ${row.attempts} time${row.attempts === 1 ? '' : 's'} over ${age}. ${standing}${row.detail ? ` ${row.detail}` : ''} Open Sync > Exceptions to see what IMS was trying to do.`,
  }
}

export type EscalationClient = Pick<Prisma.TransactionClient, 'refusedAction'> & { $transaction<T>(fn: (tx: Pick<Prisma.TransactionClient, 'refusedAction' | 'user' | 'notification'>) => Promise<T>): Promise<T> }

export type EscalationResult = { alerts: number; deliveryFailures: number; aborted?: boolean }

/**
 * Alert on every refusal that has stood past its severity's threshold and has not been alerted yet. ONCE per record: the claim (alertedAt) and the
 * notification are written in ONE transaction, with a compare-and-set on the row still being open and unalerted, so two overlapping runs alert once
 * and a crash cannot leave a stamp with no alert. `notifyAdmins` is injected (the watchdog's `notifyActiveAdmins`: it throws when nobody can receive
 * it, which rolls the claim back so the next run tries again). A rolled-back claim counts as a delivery failure.
 */
export async function escalateAgedRefusedActions(
  client: EscalationClient,
  notifyAdmins: (tx: Pick<Prisma.TransactionClient, 'user' | 'notification'>, title: string, message: string, actionUrl: string, roles?: Array<'ADMIN' | 'FINANCE'>) => Promise<void>,
  now: Date = new Date(),
  isNoRecipients: (error: unknown) => boolean = () => false,
): Promise<EscalationResult> {
  const due = REFUSED_ACTION_SEVERITIES.flatMap((severity) => {
    const after = REFUSED_ACTION_ALERT_AFTER_MS[severity]
    return after === null ? [] : [{ severity, firstSeenAt: { lte: new Date(now.getTime() - after) } }]
  })
  if (due.length === 0) return { alerts: 0, deliveryFailures: 0 }
  const rows = await client.refusedAction.findMany({
    where: { resolvedAt: null, alertedAt: null, OR: due },
    orderBy: [{ firstSeenAt: 'asc' }, { id: 'asc' }],
    take: REFUSED_ACTION_ESCALATION_BATCH,
    select: { id: true, entityType: true, entityId: true, action: true, gate: true, severity: true, permanence: true, intent: true, detail: true, attempts: true, firstSeenAt: true },
  })
  let alerts = 0
  let deliveryFailures = 0
  for (const row of rows) {
    const { title, message, actionUrl } = describeRefusedActionAlert(row, now)
    try {
      const claimed = await client.$transaction(async (tx) => {
        const stamped = await tx.refusedAction.updateMany({ where: { id: row.id, resolvedAt: null, alertedAt: null }, data: { alertedAt: now } })
        if (stamped.count === 0) return false
        await notifyAdmins(tx, title, message, actionUrl, refusedActionAlertRoles(row))
        return true
      })
      if (claimed) alerts += 1
    } catch (error) {
      deliveryFailures += 1
      console.error(`[refused-actions] alert delivery failed for ${row.id}:`, error)
      if (isNoRecipients(error)) return { alerts, deliveryFailures, aborted: true }
    }
  }
  return { alerts, deliveryFailures }
}
