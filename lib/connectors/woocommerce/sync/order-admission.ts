/**
 * WHICH ORDERS MAY IMS TAKE ON, AND WHAT REACHES THE ONES IT TURNED AWAY — the settings half of
 * the `wc_sync_order_statuses` admission boundary, and the durable retry queue behind it
 * (o3d-tj6v r4, r5).
 *
 * The RULE is pure and lives in `../order-status-filter` (`isWcOrderAdmittedByStatus`). This
 * module holds the two things the rule needs a database for.
 *
 * 1. THE SETTINGS READ, so the rule is resolved in exactly one place. Round 3 resolved it in
 *    `webhooks.ts` only, and the withdrawal-recovery sweep — which re-reads an order BY ID, with
 *    no status query and no cursor — imported past it. Round 4 gave the sweep the same resolver
 *    and left `retryPendingWcOrdersWaitingForFx` doing exactly the same thing with a stored
 *    snapshot. The answer to "which route forgot?" is that no route gets to decide any more:
 *    `importWcOrder` resolves admission ITSELF, at the pivot, and a caller can only opt OUT by
 *    proving it already asked WooCommerce for `?status=<selection>`. See `ImportWcOrderOptions`.
 *
 * 2. THE REFUSAL QUEUE. A refusal is ACKNOWLEDGED — WooCommerce's retries are finite and a
 *    redelivery re-hits the identical rule — and acknowledging stops redelivery for good. Round 4
 *    made recovery depend on the PULL CURSORS: a refusal does not advance them, and a widening of
 *    the selection rewinds them to a watermark. That is a real mechanism and it is kept, but it
 *    is not a guarantee, because it only reaches an order that a `?modified_after=` sweep still
 *    returns. Everything else about the refusal is permanent:
 *
 *      - the next ADMITTED delivery advances the cursor past the refused order;
 *      - the rewind fires only when the stored selection FINGERPRINT proves a widening, so a
 *        refusal recorded before any sweep has written one is never reached;
 *      - a delivery refused because it lost a race to a concurrent create — the pivot read "IMS
 *        does not hold this order" and the create committed a moment later — is refused against
 *        an order IMS DOES hold, which the whole design says is never gated.
 *
 *    So a refusal now leaves the same kind of signal a withdrawal does: a durable row naming the
 *    ORDER, drained BY ID, which no cursor and no `?status=` query can hide. The withdrawal sweep
 *    cron drains it every fifteen minutes; `drainWcOrderAdmissionRefusals` re-reads the live order
 *    and puts it back through the ordinary gated importer, so one code path answers all three
 *    cases — still excluded (row stays), now admitted (imported), already held because a
 *    concurrent create won (updated, row resolved).
 *
 *    AND THE ACKNOWLEDGEMENT IS CONDITIONAL ON THAT ROW (r14). Every sentence above is an argument
 *    for ACKing a refusal *because* the queue row exists. Writing the row and ACKing regardless of
 *    whether it landed keeps the ACK and throws away its justification — so the recorder returns
 *    whether the row is readable, and a refusal that could not be recorded is reported as a
 *    retryable failure instead. All three reasons share the recorder and the one exit in
 *    `refuseWcOrderCreate`, so all three are covered by that.
 */

import type { Prisma } from '@/app/generated/prisma/client'
import { db } from '@/lib/db'
import { logActivity } from '@/lib/activity-log'
import {
  isWcOrderAdmittedByStatus,
  parseWcSyncOrderStatuses,
  WC_SYNC_ORDER_STATUSES_SETTING_KEY,
} from '../order-status-filter'
import { WC_ADMISSION_REFUSAL_QUEUE_MARKER } from '@/lib/domain/sales/wc-sync-row-families'
import type { WcFullOrder } from './types'
import { classifyHandLinkedWooStatus, writeHandLinkedStatusRow } from './hand-link'

export type WcOrderCreateAdmission = {
  /** May an order IMS has NEVER SEEN be created from this payload? */
  admitted: boolean
  /** The operator's current selection, for the operator-facing message. */
  configured: string[]
}

/**
 * Read the selection and judge this payload's CURRENT status against it.
 *
 * Settings only: no link lookup, no order lookup, nothing that could go stale between here and
 * the create it governs. Called from `importWcOrder`, immediately after the read that decides
 * create-versus-update, because that read is the one authority on "does IMS already hold this?"
 * and asking it twice is what made the pivot raceable.
 */
export async function resolveWcOrderCreateAdmission(
  wcOrder: Pick<WcFullOrder, 'status'>,
): Promise<WcOrderCreateAdmission> {
  const { getWithdrawalStatuses } = await import('./withdrawal')
  const [setting, withdrawal] = await Promise.all([
    db.setting.findUnique({ where: { key: WC_SYNC_ORDER_STATUSES_SETTING_KEY } }),
    getWithdrawalStatuses(),
  ])
  const configured = parseWcSyncOrderStatuses(setting?.value)
  return {
    admitted: isWcOrderAdmittedByStatus(wcOrder.status, configured, withdrawal),
    configured,
  }
}

// ---------------------------------------------------------------------------
// The durable refusal queue
// ---------------------------------------------------------------------------

/** Discriminator on the queue row's payload, so this queue and the pending-FX queue stay disjoint. */
export const WC_ADMISSION_REFUSAL_QUEUE = WC_ADMISSION_REFUSAL_QUEUE_MARKER

/**
 * WHY a create was withheld. All three are ACKNOWLEDGED decisions rather than failures.
 *
 * The two STATUS reasons are resolved by the operator changing a setting that fires no WooCommerce
 * webhook — which is exactly why neither may depend on another delivery arriving. The CURRENCY
 * reason is resolved at the source instead, and depends on the same by-id re-read for the same
 * reason: the delivery that carried the unreadable payload was acknowledged, so a corrected order
 * is only ever seen again because this queue goes and looks.
 */
export type WcAdmissionRefusalReason =
  /** The order's status is outside the "Import order statuses" selection. */
  | 'status_not_admitted'
  /** Neither a mapping row nor a built-in default says what this WooCommerce status means. */
  | 'status_not_mapped'
  /**
   * WooCommerce stated no usable currency for the order — the field was absent, blank, or not a
   * three-letter code. IMS will not supply one (o3d-batch-ret r13, Codex HIGH): the currency
   * decides the FX rate, the ledger the invoice posts in and the bank account a payment settles
   * into, and a guess there is wrong in a way nothing downstream can detect.
   */
  | 'currency_missing'
  /**
   * A DETERMINISTIC IMPORT GUARD blocked the order (the tax-rate fallback guard: a line would be
   * taxed at the order's default rate because WooCommerce's rate id is not mapped). Unlike the
   * three reasons above this is not a decision about whether IMS TAKES the order on, it is a
   * refusal to import it in a degraded way — and it is resolved by the operator fixing the cause
   * (mapping the tax rate), which fires nothing in WooCommerce. See {@link WC_BLOCKED_IMPORT_REASONS}.
   */
  | 'tax_rate_unmapped'
  /**
   * The coupon guard refused the order: a coupon of unknown type left money off the lines, or store
   * credit could not be reconciled with the order total. Same family as `tax_rate_unmapped`.
   */
  | 'coupon_refused'

/**
 * THE REASONS THAT MEAN "A GUARD BLOCKED THIS ORDER" rather than "IMS declined to take it on".
 *
 * They share the queue, the recorder, the by-id drain and the acknowledgement-is-conditional-on-the-
 * row rule with the three admission reasons, because the failure is the same one: the order is not
 * imported, nothing will redeliver it, and the cursors are about to move past it. They differ in two
 * ways. They carry the guard's own sentence (`detail`) because it names the lines or coupons the
 * operator has to fix, and they are LISTED under Sync > Exceptions, because unlike an unticked status
 * they are not a choice the operator made.
 */
export const WC_BLOCKED_IMPORT_REASONS = ['tax_rate_unmapped', 'coupon_refused'] as const

export function isWcBlockedImportReason(reason: unknown): reason is (typeof WC_BLOCKED_IMPORT_REASONS)[number] {
  return typeof reason === 'string' && (WC_BLOCKED_IMPORT_REASONS as readonly string[]).includes(reason)
}

/**
 * A guard refusal that will NOT clear by itself and needs a person to import the order: the strict store-credit reconcile
 * (and its no-credit shortfall twin) refused the order, and the owner's ruling is that the tolerance stays exact. The figures
 * are kept on the queue row so Sync > Exceptions and the first-load report can show them without parsing a sentence.
 * Amounts are decimal strings in the ORDER's currency.
 */
export type WcManualImportNote = {
  kind: 'credit_reconcile' | 'total_shortfall'
  /** Expected total (lines + tax + shipping - order discount - credit) minus the order total WooCommerce reports. */
  difference: string
  /** The tolerance the difference exceeded. */
  tolerance: string
  currency: string
  /** Store credit on the order, gross; '0' for a shortfall refusal. */
  storeCredit: string
  /**
   * The order as WooCommerce states it, kept so the operator can confirm the hand-made order is the same sale before linking it (and so the
   * server can refuse a mismatch). Optional: rows written before this field existed lack them and are re-stamped by the next by-id check.
   * `orderTotal` is a decimal string in the order's currency; the customer fields are the BILLING contact.
   */
  orderTotal?: string
  customerEmail?: string
  customerName?: string
}

export type WcAdmissionRefusalPayload = {
  queue: typeof WC_ADMISSION_REFUSAL_QUEUE
  reason: WcAdmissionRefusalReason
  connector: 'woocommerce'
  externalOrderId: string
  externalOrderNumber: string
  status: string
  configured: string[]
  /**
   * The currency EXACTLY as WooCommerce stated it, including the blank or absent value that caused
   * a `currency_missing` refusal — an operator cannot fix a field without being told what IMS read
   * in it. Optional only because rows written before r13 do not carry it.
   */
  currency?: string
  /** The guard's own sentence, for the blocked-import reasons. Absent on the three admission reasons. */
  detail?: string
  /** Set when the order needs a MANUAL import (the strict reconcile refused it); absent for every other refusal. */
  manualImport?: WcManualImportNote
  /** When the boundary FIRST turned this order away. Preserved across re-refusals. */
  refusedAt: string
  attempts: number
  /**
   * Consecutive by-id reads that answered 404. Reset by any other outcome. This, not `attempts`
   * (every check), is what retires a row for a deleted order.
   */
  consecutiveGone?: number
  /** ISO time of the first 404 in the current consecutive run; retirement also needs WC_ADMISSION_REFUSAL_GONE_MIN_SPAN_MS since it. */
  firstGoneAt?: string
}

export function wcAdmissionRefusalQueueWhere(externalOrderId?: string): Prisma.ShoppingSyncLogWhereInput {
  return {
    connector: 'woocommerce',
    direction: 'FROM_CONNECTOR',
    status: 'PENDING',
    entityType: 'SalesOrder',
    ...(externalOrderId ? { externalId: externalOrderId } : {}),
    payload: {
      path: ['queue'],
      equals: WC_ADMISSION_REFUSAL_QUEUE,
    },
  }
}

/**
 * The queue rows a GUARD wrote — the ones Sync > Exceptions lists. A NARROWING of the queue's own
 * predicate, never a second statement of it.
 */
export function wcBlockedOrderQueueWhere(): Prisma.ShoppingSyncLogWhereInput {
  // The queue's own predicate, plus one top-level OR over the guard reasons (flat rather than an AND
  // of two payload filters, so it stays inside the `where` language the test doubles interpret).
  return {
    ...wcAdmissionRefusalQueueWhere(),
    OR: WC_BLOCKED_IMPORT_REASONS.map((reason) => ({ payload: { path: ['reason'], equals: reason } })),
  }
}

/** Consecutive 404s on the by-id read after which a refusal row is retired as a deleted order. */
export const WC_ADMISSION_REFUSAL_GONE_RETIRE_ATTEMPTS = 3

/** The consecutive 404s must also span this long (first to latest): a short outage must never retire a row. */
export const WC_ADMISSION_REFUSAL_GONE_MIN_SPAN_MS = 86_400_000

/** Days a status-only refusal may stay pending before it is retired (WC_ADMISSION_REFUSAL_TTL_DAYS, default 30). */
export function wcAdmissionRefusalTtlMs(env: NodeJS.ProcessEnv = process.env): number {
  const days = Number(env.WC_ADMISSION_REFUSAL_TTL_DAYS)
  return (Number.isFinite(days) && days > 0 ? days : 30) * 86_400_000
}

/** Statuses a row may be EXPIRED for. `status_not_mapped` is excluded: an IMS-side mapping change can still admit it and fires no WooCommerce event. */
function isWcExpirableRefusal(reason: WcAdmissionRefusalReason): boolean {
  return reason === 'status_not_admitted'
}

/** Reasons a row may be retired on repeated 404s. Guard blocks and currency refusals need an operator, never a 404 alone. */
function isWcGoneRetirableRefusal(reason: WcAdmissionRefusalReason): boolean {
  return reason === 'status_not_admitted' || reason === 'status_not_mapped'
}

export function isWcAdmissionRefusalPayload(payload: unknown): payload is WcAdmissionRefusalPayload {
  return typeof payload === 'object'
    && payload !== null
    && (payload as { queue?: unknown }).queue === WC_ADMISSION_REFUSAL_QUEUE
    && (payload as { connector?: unknown }).connector === 'woocommerce'
    && typeof (payload as { externalOrderId?: unknown }).externalOrderId === 'string'
    && (payload as { externalOrderId?: string }).externalOrderId !== ''
}

function refusalDescription(
  reason: WcAdmissionRefusalReason,
  status: string,
  configured: string[],
  currency: string,
  detail: string,
  manualImport?: WcManualImportNote,
): string {
  if (isWcBlockedImportReason(reason) && manualImport) {
    return `${detail} The order was NOT imported and NEEDS A MANUAL IMPORT: the check is exact on purpose (it cannot tell a rounding `
      + `difference from a credit that is also inside the lines), so the order will not import by itself. Difference ${manualImport.difference} ${manualImport.currency}, `
      + `allowed ${manualImport.tolerance}. Check the order in WooCommerce, create the sales order by hand in IMS, then press Link on this row and enter that sales order's id. `
      + 'Do not leave the hand-made order unlinked: the order could then be imported a second time. The row clears when the link is made, and from then on changes to that WooCommerce order are NOT imported: refunds and payments are recorded in IMS on the sales order.'
  }
  if (isWcBlockedImportReason(reason)) {
    return `${detail} The order was NOT imported, and the sync will not move past it unrecorded: this row is `
      + 'its record. Fix the cause (for a tax rate, map it on the Tax Rates tab); '
      + 'the row is re-checked by order id (up to 50 orders every 15 minutes) and the order imports itself once the guard passes.'
  }
  if (reason === 'currency_missing') {
    // Quotes the raw value rather than describing it, because "blank" and "absent" are different
    // faults at the source and the operator is the one who has to tell them apart.
    return `WooCommerce stated no usable currency for this order (IMS read ${currency === '' ? 'an empty value' : `"${currency}"`}), `
      + 'so it was not imported. IMS will not assume one: the currency decides the FX rate, the '
      + 'ledger the invoice posts in and the bank account a payment settles into. Check the order '
      + 'in WooCommerce — a currency missing from the API response usually means a degraded or '
      + 'filtered REST response rather than an order without a price. This row is re-checked by '
      + 'order id every 15 minutes and imports itself as soon as the order states its currency.'
  }
  return reason === 'status_not_admitted'
    ? `Status "${status}" is not in the "Import order statuses" selection `
      + `(${configured.length > 0 ? configured.join(', ') : 'none selected'}), so the order was not imported. `
      + 'Tick the status to import it; this row is re-checked by order id every 15 minutes.'
    : `IMS has no reading of the WooCommerce status "${status}" — there is no status mapping row for it `
      + 'and it is not one of WooCommerce’s own statuses, so the order was not imported rather than '
      + 'created in an invented status. Add a mapping under Sync -> WooCommerce -> Status Mappings; '
      + 'this row is re-checked by order id every 15 minutes.'
}

/**
 * Whether the refusal is DURABLY RECORDED — the caller's licence to acknowledge the delivery.
 *
 * `persisted: false` is not advisory. It means the by-id queue row the whole recovery design rests
 * on is not there, so the refusal must be reported as a retryable FAILURE and WooCommerce must be
 * allowed to send the order again. See `recordWcOrderAdmissionRefusal`.
 */
export type WcAdmissionRefusalRecord =
  | {
      persisted: true
      id: string
      /** True when this call created the row, false when it refreshed one that was already there. */
      created: boolean
    }
  | { persisted: false; reason: string }

/**
 * Record — durably, by order id — that the admission boundary turned an order away.
 *
 * IT RETURNS WHETHER THE ROW IS ACTUALLY THERE, and the caller acknowledges only if it is
 * (o3d-batch-ret r14, Codex HIGH). This used to catch every failure, return `void`, and let the
 * caller ACK regardless, on the argument that turning an acknowledged skip into a retried failure
 * would burn WooCommerce's finite retries down to a dead letter for an order the operator excluded
 * on purpose.
 *
 * THAT ARGUMENT IS TRUE ONLY WHILE THE ROW EXISTS. With the row written, a redelivery re-hits the
 * identical rule and the by-id drain owns the order, so re-ACKing is exactly right. With the write
 * failed it inverts into the worst outcome the module has: WooCommerce stops redelivering, the
 * drain has nothing to read, and the only recovery left is the cursor rewind — which the header
 * above already establishes is not a guarantee (the next admitted delivery advances the cursor past
 * the order, and a refusal recorded before any sweep wrote a selection fingerprint is never
 * reached). A transient statement failure would therefore lose the order silently and permanently.
 *
 * So it still NEVER THROWS — the caller decides what a failure means — but it no longer HIDES: a
 * failure comes back as `persisted: false`, and `refuseWcOrderCreate` turns that into
 * `success: false`, which the webhook reports as a 5xx the shared inbox classifies as retryable.
 *
 * CONFIRMED WITH THE DRAIN'S OWN PREDICATE, not by the write returning. A write that commits a row
 * `drainWcOrderAdmissionRefusals` cannot select — wrong status, a payload the queue filter does not
 * match — is worth exactly as much as no write at all, so the confirmation re-reads through
 * `wcAdmissionRefusalQueueWhere`, which is the query the drain itself runs.
 *
 * Idempotent per order: a re-refusal updates the existing row and keeps its original `refusedAt`,
 * so the queue cannot grow one row per delivery for a store that pushes the same excluded order
 * repeatedly.
 */
export async function recordWcOrderAdmissionRefusal(
  wcOrder: Pick<WcFullOrder, 'id' | 'number' | 'status'> & Partial<Pick<WcFullOrder, 'currency'>>,
  reason: WcAdmissionRefusalReason,
  configured: string[],
  detail = '',
  manualImport?: WcManualImportNote,
): Promise<WcAdmissionRefusalRecord> {
  try {
    const externalOrderId = String(wcOrder.id)
    const existing = await db.shoppingSyncLog.findFirst({
      where: wcAdmissionRefusalQueueWhere(externalOrderId),
      orderBy: { createdAt: 'desc' },
      select: { id: true, payload: true },
    })
    const previous = isWcAdmissionRefusalPayload(existing?.payload) ? existing.payload : null
    // Not `|| ''`: an absent field and a blank one are the SAME refusal but not the same message,
    // and this is the one record that can still tell them apart.
    const statedCurrency = typeof wcOrder.currency === 'string' ? wcOrder.currency : ''
    // A GUARD BLOCK IS NOT REPLACED BY THE STATUS SELECTION. An order refused for its coupons or totals that is later merely outside "Import order statuses" (completed, for
    // one) still needs the manual import the row describes: the reason, the guard's sentence and the manual-import note stay, so the row stays on Sync > Exceptions, stays
    // linkable and does not expire. Admission is not changed by this; only what the row says.
    const keptBlock = reason === 'status_not_admitted' && previous?.reason === 'coupon_refused' ? previous : null
    if (keptBlock) {
      reason = keptBlock.reason
      detail = keptBlock.detail ?? ''
      manualImport = keptBlock.manualImport
    }
    const payload: WcAdmissionRefusalPayload = {
      queue: WC_ADMISSION_REFUSAL_QUEUE,
      reason,
      connector: 'woocommerce',
      externalOrderId,
      externalOrderNumber: String(wcOrder.number ?? ''),
      status: String(wcOrder.status ?? ''),
      configured,
      currency: statedCurrency,
      ...(detail ? { detail } : {}),
      ...(manualImport ? { manualImport } : {}),
      refusedAt: previous?.refusedAt ?? new Date().toISOString(),
      attempts: previous?.attempts ?? 0,
    }
    const data = {
      connector: 'woocommerce',
      direction: 'FROM_CONNECTOR' as const,
      status: 'PENDING' as const,
      entityType: 'SalesOrder',
      externalId: externalOrderId,
      payload: JSON.parse(JSON.stringify(payload)) as Prisma.InputJsonValue,
      errorMessage: refusalDescription(reason, payload.status, configured, statedCurrency, detail, manualImport)
        + (keptBlock ? ` Since that refusal the order's status "${payload.status}" is not in the "Import order statuses" selection, so it is not being re-imported.` : ''),
      syncedAt: null,
    }
    if (existing) await db.shoppingSyncLog.update({ where: { id: existing.id }, data })
    else await db.shoppingSyncLog.create({ data })

    // READ IT BACK THROUGH THE DRAIN'S OWN `where`. Not paranoia about Prisma: the write above
    // takes two different shapes (update an existing row, or create one), and only this query
    // decides whether the fifteen-minute sweep will ever see the result of either.
    const confirmed = await db.shoppingSyncLog.findFirst({
      where: wcAdmissionRefusalQueueWhere(externalOrderId),
      select: { id: true },
    })
    if (!confirmed) {
      console.error(
        `o3d-batch-ret r14: an admission refusal for WooCommerce order ${externalOrderId} wrote no row the by-id drain can read`,
      )
      return { persisted: false, reason: 'the refusal queue row could not be read back after writing' }
    }
    return { persisted: true, id: confirmed.id, created: !existing }
  } catch (e) {
    console.error('o3d-tj6v r5: failed to record an admission refusal for later retry', e)
    return { persisted: false, reason: e instanceof Error ? e.message : String(e) }
  }
}

export type WcAdmissionRefusalDrainResult = {
  scanned: number
  imported: number
  stillRefused: number
  /**
   * EXPECTED states that need no operator and will be asked again: the order is gone from the store (WooCommerce answers 404), the first-import
   * lock was busy, or the withdrawal screen could not decide yet. NOT failures of the run.
   */
  unresolved: number
  /** GENUINE failures: the by-id read of the order failed (an outage, a refused credential, an unreadable answer), or the import threw or reported failure. */
  failed: number
  retired: number
}

/** The live order; `gone` when the store says it does not exist; `failed` when it could not be read for any other reason. */
export async function readLiveWcOrder(externalOrderId: string): Promise<{ order: WcFullOrder } | { gone: true } | { failed: true }> {
  try {
    const { wcFetch } = await import('../api')
    const { data, error } = await wcFetch(`/orders/${externalOrderId}`)
    if (error) return /\b404\b/.test(error) ? { gone: true } : { failed: true }
    if (!data || typeof data !== 'object' || !('status' in data)) return { failed: true }
    return { order: data as WcFullOrder }
  } catch {
    return { failed: true }
  }
}

async function resolveRefusalRow(id: string, outcome: string, orderId?: string): Promise<void> {
  await db.shoppingSyncLog.update({
    where: { id },
    data: { status: 'SYNCED', entityId: orderId ?? null, errorMessage: outcome, syncedAt: new Date() },
  })
}

/**
 * Re-check every order the admission boundary turned away, BY ID.
 *
 * By id is the whole point: the refusal was acknowledged, so WooCommerce will never push it again,
 * and it sits behind the pull cursors — a `?modified_after=` sweep cannot reach it and a
 * `?status=` query would not return it while the status is still excluded. This route depends on
 * neither.
 *
 * The order is put back through the ORDINARY gated importer rather than being judged here, so
 * there is still exactly one admission decision in the system. That is also what repairs a refusal
 * that lost a race to a concurrent create: `importWcOrder` finds the order IMS now holds and takes
 * the UPDATE branch, which is never gated.
 */
export async function drainWcOrderAdmissionRefusals(limit = 50): Promise<WcAdmissionRefusalDrainResult> {
  const rows = await db.shoppingSyncLog.findMany({
    where: wcAdmissionRefusalQueueWhere(),
    // Oldest-ATTEMPTED first. Every outcome below re-stamps `createdAt`, so the queue rotates and
    // an order that cannot be read — a deleted order, a broken credential — cannot pin the head of
    // a fixed prefix and starve every refusal behind it (the failure Codex r12 found in the
    // withdrawal sweep, which solves it the same way with `lastCheckedAt`).
    orderBy: { createdAt: 'asc' },
    // Retirements below cost no WooCommerce read, so the window is wider than the live-read budget
    // (`limit`): rows that expire or are gone must not take a slot from one that can still import.
    take: 250,
    select: { id: true, payload: true, externalId: true },
  })

  const result: WcAdmissionRefusalDrainResult = {
    scanned: 0, imported: 0, stillRefused: 0, unresolved: 0, failed: 0, retired: 0,
  }
  if (rows.length === 0) return result
  const liveReadBudget = Math.min(Math.max(limit, 1), 250)
  let liveReads = 0
  let reachableReads = 0
  const goneReads: Array<{ id: string; payload: WcAdmissionRefusalPayload | null }> = []
  const expiryCutoffMs = Date.now() - wcAdmissionRefusalTtlMs()

  const { importWcOrder } = await import('./order-import')
  const { importWcOrderGuarded } = await import('./withdrawal')

  for (const row of rows) {
    if (liveReads >= liveReadBudget) break
    result.scanned++
    const payload = isWcAdmissionRefusalPayload(row.payload) ? row.payload : null
    const externalOrderId = payload?.externalOrderId ?? row.externalId
    if (!externalOrderId) {
      await resolveRefusalRow(row.id, 'Admission refusal row carries no WooCommerce order id')
      result.retired++
      continue
    }
    // EXPIRY. An order refused only because its status is not SELECTED that has stayed that way for
    // the whole TTL is an abandoned checkout, a failed payment or an unpaid cancellation, not a
    // pending decision. Left for ever it grows the queue without bound and slows every other row's
    // recheck linearly. Widening the selection rewinds the sweep cursor, which is the backstop.
    // `status_not_mapped`, guard blocks and currency refusals are NEVER expired: an operator's
    // IMS-side change (a status mapping, a tax rate) can still admit them and fires no WooCommerce
    // event, so an expired row would never be read again.
    if (payload && isWcExpirableRefusal(payload.reason)) {
      const refusedAtMs = Date.parse(payload.refusedAt)
      if (Number.isFinite(refusedAtMs) && refusedAtMs <= expiryCutoffMs) {
        await resolveRefusalRow(row.id, `Expired: still not importable by status ("${payload.status}") after ${Math.round(wcAdmissionRefusalTtlMs() / 86_400_000)} day(s); a later status change re-delivers the order`)
        result.retired++
        continue
      }
    }
    liveReads++

    // Rotate BEFORE the work, so a row that throws still moves to the back of the queue.
    await db.shoppingSyncLog.update({
      where: { id: row.id },
      data: {
        createdAt: new Date(),
        ...(payload
          ? { payload: JSON.parse(JSON.stringify({ ...payload, attempts: payload.attempts + 1 })) as Prisma.InputJsonValue }
          : {}),
      },
    }).catch(() => {})

    const read = await readLiveWcOrder(externalOrderId)
    const previousGone = payload?.consecutiveGone ?? 0
    if (payload && !('gone' in read) && previousGone !== 0) {
      // Any non-404 answer breaks the run: a transient 404 must never add up with old ones.
      await db.shoppingSyncLog.update({
        where: { id: row.id },
        data: { payload: JSON.parse(JSON.stringify({ ...payload, attempts: payload.attempts + 1, consecutiveGone: 0, firstGoneAt: undefined })) as Prisma.InputJsonValue },
      }).catch(() => {})
    }
    if ('gone' in read) {
      // A 404 is only evidence about the ORDER if the store answered something else in this pass, so
      // it is judged after the loop (see below), never here.
      goneReads.push({ id: row.id, payload })
      continue
    }
    reachableReads++
    if ('failed' in read) {
      result.failed++
      continue
    }
    const live = read.order

    try {
      const guarded = await importWcOrderGuarded(live, () => importWcOrder(live))
      if (guarded.outcome === 'skipped-withdrawal') {
        // The customer withdrew it. The withdrawal tombstone is now this order's durable signal
        // and it re-imports through the same gated importer, so keeping a second queue row for the
        // same order would only re-read the same order twice every sweep.
        await resolveRefusalRow(row.id, 'The customer withdrew this order; the withdrawal sweep now owns it')
        result.retired++
        continue
      }
      if (guarded.outcome === 'hand-linked') {
        await resolveRefusalRow(row.id, 'Linked to a sales order by hand; handled outside import')
        result.retired++
        continue
      }
      if (guarded.outcome === 'unresolved') {
        result.unresolved++
        continue
      }
      if (guarded.result.skipped) {
        // Still refused, for whatever reason applies NOW — the row's payload was refreshed by the
        // refusal recorded inside importWcOrder, so a status that moved from excluded to unmapped
        // is described accurately without this drain having its own opinion about either.
        result.stillRefused++
        continue
      }
      if (guarded.result.leftOut) {
        // Admissible now, but unpaid with no lines yet: the row stays, so the order is read again (and expires like any other status refusal).
        result.stillRefused++
        continue
      }
      if (guarded.result.success && guarded.result.orderId) {
        // THE REFUNDS COME WITH THE ORDER. While the order was refused (or blocked by a guard) the
        // sweeps skipped its refund read and advanced past it, and a refund webhook for an order IMS
        // did not hold had finite retries that have long run out. This drain is the only thing left
        // that knows the order, so it applies the refunds BEFORE resolving the row. Idempotent: a
        // refund already in IMS is found by its WooCommerce refund id (`externalRefundId`, globally
        // unique) in `syncWcRefund` and answered `already-applied`, so a retry re-applies nothing.
        // An incomplete read, or a refund that may still reach IMS, keeps the row PENDING for the
        // next run. A refund READ that failed is a genuine failure (`failed`, which the cron answers
        // non-2xx for); a refund that is merely still pending is an expected state (`unresolved`).
        const { syncRefundsForOrder } = await import('./refund-sync')
        const refunds = await syncRefundsForOrder(Number(externalOrderId))
        const { rerunDeferredWcOrderDivergence } = await import('./order-divergence')
        await rerunDeferredWcOrderDivergence(live)
        if (!refunds.complete) {
          result.failed++
          continue
        }
        if (refunds.outstanding > 0) {
          result.unresolved++
          continue
        }
        await resolveRefusalRow(
          row.id,
          `Imported by the admission-refusal retry once the order became admissible (status "${String(live.status)}")`,
          guarded.result.orderId,
        )
        result.imported++
        continue
      }
      // The import ran and reported neither success nor a skip: it failed.
      result.failed++
    } catch (e) {
      result.failed++
      console.error(`[wc-admission-refusal-drain] ${externalOrderId}: ${e instanceof Error ? e.message : String(e)}`)
    }
  }

  if (goneReads.length > 0) {
    if (reachableReads === 0) {
      // Every read of the pass answered 404: that is the store (plugin, permalinks, REST disabled), not
      // deleted orders. Nothing advances and the rows stay as they are.
      result.unresolved += goneReads.length
      console.warn(`[wc-admission-refusal-drain] all ${goneReads.length} order read(s) in this pass answered 404; treating it as a store-wide outage, no 404 counters advanced`)
    } else {
      const nowMs = Date.now()
      for (const g of goneReads) {
        const p = g.payload
        const previousGone = p?.consecutiveGone ?? 0
        const parsedFirst = p?.firstGoneAt ? Date.parse(p.firstGoneAt) : NaN
        const firstGoneMs = previousGone > 0 && Number.isFinite(parsedFirst) ? parsedFirst : nowMs
        const gone = previousGone + 1
        if (p) {
          await db.shoppingSyncLog.update({
            where: { id: g.id },
            data: { payload: JSON.parse(JSON.stringify({ ...p, attempts: p.attempts + 1, consecutiveGone: gone, firstGoneAt: new Date(firstGoneMs).toISOString() })) as Prisma.InputJsonValue },
          }).catch(() => {})
        }
        if (p && isWcGoneRetirableRefusal(p.reason)
          && gone >= WC_ADMISSION_REFUSAL_GONE_RETIRE_ATTEMPTS
          && nowMs - firstGoneMs >= WC_ADMISSION_REFUSAL_GONE_MIN_SPAN_MS) {
          await resolveRefusalRow(g.id, 'The order no longer exists in WooCommerce (404 on repeated checks over 24h+)')
          result.retired++
        } else {
          result.unresolved++
        }
      }
    }
  }

  if (result.imported > 0 || result.retired > 0) {
    await logActivity({
      entityType: 'SYNC',
      action: 'wc_order_admission_refusal_drained',
      tag: 'sync',
      level: 'INFO',
      description: `Re-checked ${result.scanned} WooCommerce order(s) the "Import order statuses" boundary had `
        + `turned away: ${result.imported} imported, ${result.stillRefused} still excluded, `
        + `${result.retired} retired, ${result.unresolved} could not be decided yet, ${result.failed} failed.`,
      metadata: { ...result },
      resolveUser: false,
    })
  }

  return result
}

export type WcHandLinkResult = { success: true; orderId: string; externalOrderNumber: string } | { success: false; error: string }

/** The two sides of the "is this the same sale?" check, shown to the operator and re-checked by the server. */
export type WcHandLinkSide = { number: string; currency: string; total: string | null; customerName: string | null; customerEmail: string | null }
export type WcHandLinkPreview =
  | { success: true; wc: WcHandLinkSide; salesOrder: WcHandLinkSide & { id: string }; problems: string[] }
  | { success: false; error: string }

/** A total may differ by at most this (in the order currency) between the WooCommerce order and the hand-made one. */
export const WC_HAND_LINK_TOTAL_TOLERANCE = 0.01

/** The refusals, in operator words. Empty when the two are the same sale as far as IMS can tell. Currency compares exactly (case aside); emails only when both are known. */
export function wcHandLinkProblems(wc: WcHandLinkSide, so: WcHandLinkSide): string[] {
  const problems: string[] = []
  if (!wc.currency || wc.currency.trim().toUpperCase() !== so.currency.trim().toUpperCase()) {
    problems.push(`The currencies differ: WooCommerce ${wc.currency || '(not recorded)'}, the sales order ${so.currency}.`)
  }
  if (wc.total === null) {
    problems.push('The WooCommerce order total is not recorded on this row yet (it is stored the next time the order is re-checked, within 15 minutes). Refresh and try again.')
  } else if (so.total === null || Math.abs(Number(wc.total) - Number(so.total)) > WC_HAND_LINK_TOTAL_TOLERANCE + 1e-9) {
    problems.push(`The totals differ by more than ${WC_HAND_LINK_TOTAL_TOLERANCE.toFixed(2)}: WooCommerce ${wc.total}, the sales order ${so.total ?? '(none)'}.`)
  }
  const a = wc.customerEmail?.trim().toLowerCase()
  const b = so.customerEmail?.trim().toLowerCase()
  if (a && b && a !== b) problems.push(`The customer emails differ: WooCommerce ${wc.customerEmail}, the sales order ${so.customerEmail}.`)
  return problems
}

type HandLinkReader = Pick<typeof db, 'shoppingSyncLog' | 'salesOrder' | 'shoppingOrderLink'>

async function readHandLinkSides(tx: HandLinkReader, rowId: string, rawSalesOrderId: string):
  Promise<{ ok: false; error: string } | { ok: true; row: { id: string }; payload: WcAdmissionRefusalPayload; wc: WcHandLinkSide; so: WcHandLinkSide & { id: string } }> {
  const salesOrderId = rawSalesOrderId.trim()
  if (!salesOrderId) return { ok: false, error: 'A sales order id is required to link.' }
  const row = await tx.shoppingSyncLog.findUnique({ where: { id: rowId } })
  const payload = row?.payload
  if (!row || row.status !== 'PENDING' || !isWcAdmissionRefusalPayload(payload) || !isWcBlockedImportReason(payload.reason) || !payload.manualImport) {
    return { ok: false, error: 'This row is no longer waiting for a manual import (it may already be linked or imported). Refresh the page.' }
  }
  const order = await tx.salesOrder.findUnique({
    where: { id: salesOrderId },
    select: { id: true, orderNumber: true, externalOrderNumber: true, currency: true, totalForeign: true, customerName: true, customerEmail: true, customer: { select: { firstName: true, lastName: true, email: true } } },
  })
  if (!order) return { ok: false, error: `No IMS sales order with id "${salesOrderId}". Use the id from the order's page address (/sales/<id>).` }
  const orderLink = await tx.shoppingOrderLink.findFirst({ where: { orderId: order.id }, select: { connector: true, externalOrderId: true } })
  if (orderLink) return { ok: false, error: `That sales order is already linked to storefront order ${orderLink.externalOrderId}. Link a sales order that has no storefront link.` }
  const taken = await tx.shoppingOrderLink.findFirst({ where: { connector: 'woocommerce', externalOrderId: payload.externalOrderId }, select: { orderId: true } })
  if (taken) return { ok: false, error: 'This WooCommerce order is already linked to an IMS sales order.' }
  const note = payload.manualImport
  return {
    ok: true,
    row,
    payload,
    wc: { number: payload.externalOrderNumber, currency: note.currency || payload.currency || '', total: note.orderTotal ?? null, customerName: note.customerName ?? null, customerEmail: note.customerEmail ?? null },
    so: {
      id: order.id,
      number: order.orderNumber ?? order.externalOrderNumber ?? order.id,
      currency: order.currency,
      total: order.totalForeign.toString(),
      customerName: order.customerName ?? (order.customer ? `${order.customer.firstName} ${order.customer.lastName}`.trim() : null) ?? null,
      customerEmail: order.customerEmail ?? order.customer?.email ?? null,
    },
  }
}

/** Read-only: the two orders side by side and what would make the server refuse the link. Writes nothing. */
export async function previewHandLinkToWcRefusal(input: { rowId: string; salesOrderId: string }): Promise<WcHandLinkPreview> {
  const sides = await readHandLinkSides(db, input.rowId, input.salesOrderId)
  if (!sides.ok) return { success: false, error: sides.error }
  return { success: true, wc: sides.wc, salesOrder: sides.so, problems: wcHandLinkProblems(sides.wc, sides.so) }
}

/**
 * THE SAFE MANUAL PATH for an order the exact store-credit check refused (a row carrying `manualImport`).
 *
 * The operator creates the sales order by hand, then LINKS it here. The link (`handLinked = true`) means two things: a later delivery for that WooCommerce
 * order finds the order IMS holds, so it is never imported a second time; and the order is HANDLED OUTSIDE IMPORT (hand-link.ts), so nothing the store
 * sends afterwards (a status, a refund, a payment, an address, a note) changes it. The operator records refunds and payments in IMS.
 *
 * Refused: a row that is not a manual-import row or is no longer pending; an unknown sales order; a sales order that already has ANY storefront link;
 * a WooCommerce order id that is already linked; and a sales order that is not the same sale (a different currency, a total more than 0.01 away, or a
 * different customer email when both are known). One transaction: the link and the resolved row commit together.
 */
export async function linkHandMadeOrderToWcRefusal(input: { rowId: string; salesOrderId: string; userId?: string }): Promise<WcHandLinkResult> {
  try {
    const outcome = await db.$transaction(async (tx) => {
      const sides = await readHandLinkSides(tx as never, input.rowId, input.salesOrderId)
      if (!sides.ok) return { success: false as const, error: sides.error }
      const problems = wcHandLinkProblems(sides.wc, sides.so)
      if (problems.length > 0) return { success: false as const, error: `This sales order does not match the WooCommerce order. ${problems.join(' ')}` }
      await tx.shoppingOrderLink.create({
        data: {
          orderId: sides.so.id,
          connector: 'woocommerce',
          externalOrderId: sides.payload.externalOrderId,
          externalOrderNumber: sides.payload.externalOrderNumber,
          handLinked: true,
        },
      })
      // A withdrawal tombstone recorded while the WooCommerce order was refused and unlinked would keep the order out of the warehouse push for good
      // (the sweeps see a live suppression). The order is now the operator's own, so the tombstone is removed with the link (and the push sweep ignores one for a hand-linked order).
      const tombstone = await tx.wcWithdrawalSuppression.findUnique({ where: { connector_externalOrderId: { connector: 'woocommerce', externalOrderId: sides.payload.externalOrderId } }, select: { wcStatus: true } })
      const retiredTombstones = await tx.wcWithdrawalSuppression.deleteMany({
        where: { connector: 'woocommerce', externalOrderId: sides.payload.externalOrderId },
      })
      // FAIL CLOSED: the order is held from the warehouse from the moment the link commits. The hold row is written IN this transaction from the status recorded for the
      // refused order; when that status is not a cancel or withdrawal (it may be stale) the row says "not verified" and stays until the live read below clears it
      // or an operator marks it handled.
      const recorded = tombstone?.wcStatus ?? sides.payload.status
      const classified = await classifyHandLinkedWooStatus(recorded)
      await writeHandLinkedStatusRow(tx as never, {
        orderId: sides.so.id,
        externalOrderId: sides.payload.externalOrderId,
        label: `WooCommerce order ${sides.payload.externalOrderNumber}`,
        kind: classified.kind ?? 'unverified',
        status: classified.status || 'unverified',
      })
      await tx.shoppingSyncLog.update({
        where: { id: sides.row.id },
        data: { status: 'SYNCED', entityId: sides.so.id, errorMessage: 'Linked to a sales order created by hand; handled outside import', syncedAt: new Date() },
      })
      return { success: true as const, orderId: sides.so.id, externalOrderNumber: sides.payload.externalOrderNumber, externalOrderId: sides.payload.externalOrderId, retiredWithdrawal: retiredTombstones.count > 0 }
    })
    if (outcome.success) {
      // The hold row is already committed with the link. Refine it from the LIVE status: a cancel or withdrawal replaces it with the live one; a normal status clears a
      // "not verified" row; an unreadable order leaves the hold standing for an operator. Best effort by design: the hold is already in place.
      try {
        const { readLiveWcOrder } = await import('./withdrawal')
        const { surfaceHandLinkedWooStatusChange, clearUnverifiedHandLinkedStatusRow, raiseTaskForStandingUnverifiedHold, healHandLinkedWarehouseIdTasks } = await import('./hand-link')
        const errName = (e: unknown) => (e instanceof Error ? e.constructor.name : typeof e)
        try {
          const live = await readLiveWcOrder(outcome.externalOrderId)
          if (live) {
            const surfaced = await surfaceHandLinkedWooStatusChange({ id: outcome.externalOrderId, number: outcome.externalOrderNumber, status: live.status })
            if (!surfaced) await clearUnverifiedHandLinkedStatusRow(outcome.orderId, { status: live.status ?? '', live: true })
          }
        } catch (liveError) {
          console.error('wc_hand_link: could not refine the link-time hold from the live WooCommerce status; the hold row stays', { externalOrderId: outcome.externalOrderId, error: errName(liveError) })
        }
        // A "not verified" hold still standing on an order that is ALREADY in the warehouse (a live read that failed or proved nothing) needs its check-it task:
        // the link transaction never raises it. Runs whether or not the live read succeeded, and its own failure is logged separately under its own label (it must
        // neither replace the live-read error nor be reported as a live-read failure).
        try {
          await raiseTaskForStandingUnverifiedHold(outcome.orderId)
        } catch (raiseError) {
          console.error('wc_hand_link: could not raise the check-it task for the standing "not verified" hold; check the order in WooCommerce', { externalOrderId: outcome.externalOrderId, error: errName(raiseError) })
        }
        // The link transaction itself may have raised a task (a recorded cancel or withdrawal on an order whose warehouse create is in flight) naming the order
        // reference because the warehouse id was not yet known. The push sweep's own heal can miss it (its unlocked pre-check sees neither the uncommitted link nor
        // the uncommitted task), so the heal runs once more now that both are committed. A no-op for an order with no such task; its own failure is logged apart.
        try {
          await healHandLinkedWarehouseIdTasks(outcome.orderId, { freshlyLinked: true })
        } catch (healError) {
          console.error('wc_hand_link: could not point the link-time warehouse task at the recorded warehouse id; search the warehouse system by the order reference', { externalOrderId: outcome.externalOrderId, error: errName(healError) })
        }
      } catch (surfaceError) {
        // Only a module that failed to load reaches here (every step above logs its own failure). The live-status refine, the check-it task and the warehouse-id heal
        // all never ran. The push sweep's heal is a backstop when the warehouse id is recorded AFTER the hand-link transaction commits (it then finds the committed link and task). It misses only when the sweep recorded the id while the link transaction was still in flight (its unlocked pre-check could not see the uncommitted link, and the heal runs once per id record); then only a redelivery of the same status heals it.
        const surfaceErrorName = surfaceError instanceof Error ? surfaceError.constructor.name : typeof surfaceError
        console.error('wc_hand_link: link-time follow-ups SKIPPED because a module failed to load (live-status refine, check-it task for a standing "not verified" hold, warehouse-id heal); the hold row stays', { externalOrderId: outcome.externalOrderId, error: surfaceErrorName })
        console.error('wc_hand_link: the check-it task and the link-time warehouse-id heal were SKIPPED because a module failed to load; check the order in WooCommerce, and if the warehouse task says the warehouse id is not yet known, search the warehouse system by the order reference', { externalOrderId: outcome.externalOrderId, error: surfaceErrorName })
      }
      await logActivity({
        userId: input.userId,
        entityType: 'SALES_ORDER',
        entityId: outcome.orderId,
        tag: 'sync',
        action: 'wc_order_linked_by_hand',
        description: `Linked this sales order to WooCommerce order ${outcome.externalOrderNumber}, which the exact store-credit check had refused. It is handled outside import from now on: changes to that WooCommerce order are NOT imported, so refunds and payments are recorded here, on the sales order.${outcome.retiredWithdrawal ? ' WooCommerce had recorded a withdrawal or cancellation for that order before the link: the WooCommerce hold was retired. If WooCommerce reports a cancellation or withdrawal, or its status could not be verified, it is listed under Sync > Exceptions and the order is held from the warehouse until you mark it handled.' : ''}`,
        metadata: { connector: 'woocommerce', externalOrderNumber: outcome.externalOrderNumber },
      }).catch(() => undefined)
    }
    return outcome.success ? { success: true, orderId: outcome.orderId, externalOrderNumber: outcome.externalOrderNumber } : outcome
  } catch (e) {
    const code = (e as { code?: string } | null)?.code
    if (code === 'P2002') return { success: false, error: 'That sales order or WooCommerce order was linked a moment ago. Refresh the page.' }
    throw e
  }
}
