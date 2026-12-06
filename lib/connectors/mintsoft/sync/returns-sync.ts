import { Prisma } from '@/app/generated/prisma/client'
import { db } from '@/lib/db'
import { logActivity } from '@/lib/activity-log'
import { toWmsMutationEventRow } from '@/lib/domain/wms/mutation-audit'
import { scrubWmsError } from '@/lib/domain/wms/error-scrub'
import { getWmsConnector } from '@/lib/connectors/wms/registry'
import type { WmsReturnRecord } from '@/lib/connectors/wms/types'
import { resolveOrderForExternalFulfillment } from '@/lib/fulfillment/external-fulfillment'

type ReturnsBinding = {
  id: string
  externalWarehouseId: string
  warehouseId: string
  returnsMode: 'DISABLED' | 'POLL' | 'WEBHOOK'
  active: boolean
  connection: {
    active: boolean
  }
  warehouse: {
    code: string
    name: string
  }
}

const RETURNS_SYNC_DEFAULT_LOOKBACK_MS = 7 * 24 * 60 * 60 * 1000
const RETURNS_SYNC_OVERLAP_MS = 15 * 60 * 1000

export type MintsoftReturnsInboxRow = {
  id: string
  externalReturnId: string
  orderId: string | null
  orderNumber: string | null
  externalOrderNumber: string | null
  productId: string | null
  sku: string | null
  qty: string | null
  reason: string | null
  reference: string | null
  warehouseCode: string | null
  status: string
  receivedAt: string | null
  updatedAt: string
}

export type MintsoftReturnsSyncResult = {
  jobId: string | null
  status: 'SKIPPED' | 'SUCCEEDED' | 'PARTIAL' | 'FAILED'
  totalChecked: number
  matched: number
  mismatched: number
  corrected: number
  skipped: number
  errors: number
  skippedReason?: string
}

function trimToNull(value: string | null | undefined): string | null {
  const trimmed = value?.trim()
  return trimmed ? trimmed : null
}

function parseReceivedAt(value: string | null): Date | null {
  if (!value) return null
  const parsed = new Date(value)
  return Number.isFinite(parsed.getTime()) ? parsed : null
}

export function isMintsoftReturnFullyMatched(params: {
  orderId: string | null
  productId: string | null
  bindingId: string | null
}): boolean {
  return Boolean(params.orderId && params.productId && params.bindingId)
}

export function resolveMintsoftReturnWarehouseId(params: {
  existingStatus: string | null
  existingWarehouseId: string | null
  bindingWarehouseId: string | null
}): string | null {
  if (params.existingStatus === 'RESTOCKED') {
    return params.existingWarehouseId
  }

  return params.bindingWarehouseId
}

export function selectMintsoftReturnBinding(
  record: Pick<WmsReturnRecord, 'externalWarehouseId'>,
  bindings: ReturnsBinding[],
): ReturnsBinding | null {
  const externalWarehouseId = trimToNull(record.externalWarehouseId)
  if (externalWarehouseId) {
    return bindings.find((binding) => binding.externalWarehouseId === externalWarehouseId) ?? null
  }

  return bindings.length === 1 ? bindings[0] ?? null : null
}

export type MintsoftReturnFailureState = { earliestFailedReceivedAt: Date | null; replayFullWindow: boolean }

/** Fold one failed return into the run's failure state: the earliest parseable failure is kept; an unplaceable one holds the cursor. */
export function recordMintsoftReturnFailure(state: MintsoftReturnFailureState, receivedAt: string | null, notAfter?: Date): MintsoftReturnFailureState {
  const failedAt = parseReceivedAt(receivedAt)
  // A received time after the run's own start is impossible: timestamp skew (offsetless local time), so it is not trusted and holds the cursor.
  if (!failedAt || (notAfter && failedAt > notAfter)) return { ...state, replayFullWindow: true }
  if (!state.earliestFailedReceivedAt || failedAt < state.earliestFailedReceivedAt) {
    return { ...state, earliestFailedReceivedAt: failedAt }
  }
  return state
}

export type MintsoftReturnInboxSaved = { id: string; productId: string | null; sku: string | null; erasedAt: Date | null }
export type MintsoftReturnInboxLockedRow = { status: string; warehouseId: string | null } | null
export type MintsoftReturnInboxWriteResult = MintsoftReturnInboxSaved & { outcome: 'written' | 'filled' | 'unchanged'; filled: string[] }

/**
 * Writes the inbox row for one polled return, deciding on the status read UNDER the row lock.
 * - NEW or absent: refreshed from the warehouse record, as before.
 * - RESTOCKED: frozen entirely (stock is booked against its product, order and warehouse; the refund cover reads those).
 * - Every other status (UNDER_REVIEW, QUARANTINED, REFUNDED_ONLY, REPLACED, INSPECT, DISMISSED) can still be restocked, so the row keeps its
 *   status and every non-null field, but a null product, SKU, order, qty or warehouse is filled in once the warehouse record resolves it.
 */
export async function writeMintsoftReturnInboxRow(
  tx: Pick<Prisma.TransactionClient, 'wmsReturnsInbox'>,
  input: {
    inboxKey: Prisma.WmsReturnsInboxWhereUniqueInput
    locked: MintsoftReturnInboxLockedRow
    create: Prisma.WmsReturnsInboxUncheckedCreateInput
    bindingWarehouseId: string | null
    now: Date
  },
): Promise<MintsoftReturnInboxWriteResult> {
  const select = { id: true, productId: true, sku: true, erasedAt: true, orderId: true, qty: true, warehouseId: true }
  if (input.locked && input.locked.status !== 'NEW') {
    const row = await tx.wmsReturnsInbox.findUnique({ where: input.inboxKey, select })
    if (row) {
      const result = (outcome: 'filled' | 'unchanged', filled: string[]): MintsoftReturnInboxWriteResult => ({
        id: row.id, productId: row.productId, sku: row.sku, erasedAt: row.erasedAt, outcome, filled,
      })
      if (input.locked.status === 'RESTOCKED' || row.erasedAt) return result('unchanged', [])
      const data: Prisma.WmsReturnsInboxUncheckedUpdateInput = {}
      const filled: string[] = []
      const wanted: Array<['orderId' | 'productId' | 'sku' | 'qty' | 'warehouseId', unknown, unknown]> = [
        ['orderId', row.orderId, input.create.orderId],
        ['productId', row.productId, input.create.productId],
        ['sku', row.sku, input.create.sku],
        ['qty', row.qty, input.create.qty],
        ['warehouseId', row.warehouseId, input.bindingWarehouseId],
      ]
      for (const [field, current, polled] of wanted) {
        if (current == null && polled != null) {
          ;(data as Record<string, unknown>)[field] = polled
          filled.push(field)
        }
      }
      if (filled.length === 0) return result('unchanged', [])
      data.updatedAt = input.now
      const updated = await tx.wmsReturnsInbox.update({ where: input.inboxKey, data, select })
      return { id: updated.id, productId: updated.productId, sku: updated.sku, erasedAt: updated.erasedAt, outcome: 'filled', filled }
    }
  }
  const fields: Prisma.WmsReturnsInboxUncheckedUpdateInput = { ...input.create }
  delete fields.connector
  delete fields.externalReturnId
  delete fields.status
  const saved = await tx.wmsReturnsInbox.upsert({
    where: input.inboxKey,
    create: input.create,
    update: {
      ...fields,
      warehouseId: resolveMintsoftReturnWarehouseId({
        existingStatus: input.locked?.status ?? null,
        existingWarehouseId: input.locked?.warehouseId ?? null,
        bindingWarehouseId: input.bindingWarehouseId,
      }),
      updatedAt: input.now,
    },
    select,
  })
  return { id: saved.id, productId: saved.productId, sku: saved.sku, erasedAt: saved.erasedAt, outcome: 'written', filled: [] }
}

export function resolveMintsoftReturnsNextCursor(params: {
  since: Date
  startedAt: Date
  earliestFailedReceivedAt: Date | null
  replayFullWindow: boolean
}): Date {
  // A failed return with no parseable timestamp cannot be placed on the timeline: hold the cursor where it was (the previous cursor is
  // since + overlap) so every return in the window is polled again. Never move it forward past anything that failed.
  const previousCursor = new Date(params.since.getTime() + RETURNS_SYNC_OVERLAP_MS)
  const hasFailure = params.replayFullWindow || params.earliestFailedReceivedAt != null
  if (!hasFailure) return params.startedAt
  let next = params.startedAt
  if (params.replayFullWindow && previousCursor < next) next = previousCursor
  if (params.earliestFailedReceivedAt && params.earliestFailedReceivedAt < next) next = params.earliestFailedReceivedAt
  // The floor applies on every path: never earlier than the previous cursor (the same window already returns the failure again).
  const floor = previousCursor < params.startedAt ? previousCursor : params.startedAt
  if (next < floor) next = floor

  return next
}

export async function resolveMintsoftReturnOrder(
  reference: string | null,
): Promise<{ id: string; orderNumber: string | null; externalOrderNumber: string | null } | null> {
  const normalizedReference = trimToNull(reference)
  if (!normalizedReference) return null

  return resolveOrderForExternalFulfillment('mintsoft', { externalOrderNumber: normalizedReference })
}

async function getReturnsBindings(): Promise<ReturnsBinding[]> {
  return db.externalWmsBinding.findMany({
    where: {
      connector: 'mintsoft',
      active: true,
      // Keep legacy "webhook" bindings on the polling path until a returns
      // webhook endpoint exists so existing configs do not silently stop ingesting.
      returnsMode: {
        in: ['POLL', 'WEBHOOK'],
      },
      connection: {
        active: true,
      },
    },
    select: {
      id: true,
      externalWarehouseId: true,
      warehouseId: true,
      returnsMode: true,
      active: true,
      connection: {
        select: {
          active: true,
        },
      },
      warehouse: {
        select: {
          code: true,
          name: true,
        },
      },
    },
  }) as Promise<ReturnsBinding[]>
}

function getSummaryDate(summary: Prisma.JsonValue | null | undefined, key: string): Date | null {
  if (!summary || typeof summary !== 'object' || Array.isArray(summary)) return null
  const value = summary[key]
  if (typeof value !== 'string' || !value.trim()) return null
  const parsed = new Date(value)
  return Number.isFinite(parsed.getTime()) ? parsed : null
}

async function getReturnsSyncSince(): Promise<Date> {
  const lastJob = await db.wmsSyncJob.findFirst({
    where: {
      connector: 'mintsoft',
      type: 'RETURNS_SYNC',
      status: {
        in: ['SUCCEEDED', 'PARTIAL'],
      },
      finishedAt: {
        not: null,
      },
    },
    orderBy: { finishedAt: 'desc' },
    select: {
      startedAt: true,
      finishedAt: true,
      summary: true,
    },
  })

  const cursor = getSummaryDate(lastJob?.summary, 'nextCursor')
    ?? getSummaryDate(lastJob?.summary, 'maxReceivedAt')
    ?? lastJob?.startedAt
    ?? lastJob?.finishedAt
    ?? new Date(Date.now() - RETURNS_SYNC_DEFAULT_LOOKBACK_MS)

  return new Date(cursor.getTime() - RETURNS_SYNC_OVERLAP_MS)
}

function buildReturnsSummary(input: {
  bindingCount: number
  since: Date
  created: number
  updated: number
  nextCursor: Date
  maxReceivedAt: Date | null
}): Prisma.InputJsonObject {
  return {
    bindingCount: input.bindingCount,
    since: input.since.toISOString(),
    created: input.created,
    updated: input.updated,
    nextCursor: input.nextCursor.toISOString(),
    ...(input.maxReceivedAt ? { maxReceivedAt: input.maxReceivedAt.toISOString() } : {}),
  }
}

async function completeReturnsJob(
  jobId: string,
  status: 'SUCCEEDED' | 'PARTIAL' | 'FAILED',
  counters: Omit<MintsoftReturnsSyncResult, 'jobId' | 'status' | 'skippedReason'>,
  summary: Prisma.InputJsonObject,
) {
  await db.wmsSyncJob.update({
    where: { id: jobId },
    data: {
      status,
      finishedAt: new Date(),
      totalChecked: counters.totalChecked,
      matched: counters.matched,
      mismatched: counters.mismatched,
      corrected: counters.corrected,
      skipped: counters.skipped,
      errors: counters.errors,
      summary,
    },
  })
}

export function mapMintsoftReturnsInboxRow(row: {
  id: string
  externalReturnId: string
  sku: string | null
  qty: Prisma.Decimal | null
  reason: string | null
  reference: string | null
  status: string
  receivedAt: Date | null
  updatedAt: Date
  order: {
    id: string
    orderNumber: string | null
    externalOrderNumber: string | null
  } | null
  product: {
    id: string
  } | null
  warehouse: {
    code: string
  } | null
}): MintsoftReturnsInboxRow {
  return {
    id: row.id,
    externalReturnId: row.externalReturnId,
    orderId: row.order?.id ?? null,
    orderNumber: row.order?.orderNumber ?? null,
    externalOrderNumber: row.order?.externalOrderNumber ?? null,
    productId: row.product?.id ?? null,
    sku: row.sku,
    qty: row.qty?.toString() ?? null,
    reason: row.reason,
    reference: row.reference,
    warehouseCode: row.warehouse?.code ?? null,
    status: row.status,
    receivedAt: row.receivedAt?.toISOString() ?? null,
    updatedAt: row.updatedAt.toISOString(),
  }
}

/**
 * The sync-log row for a return that FAILED. Neither log row carries the raw warehouse record any more (only the return id); before that, a row carried it only when the return's effective order
 * (the order its reference resolves to, or the one its inbox row is already linked to) is NOT erased, decided under that order's lock in the
 * same transaction that writes the row. If the effective order cannot be determined (a lookup fails), the payload is left out: an error
 * row must never be the way a name or address gets back in.
 */
async function writeReturnsErrorLog(jobId: string, record: WmsReturnRecord, error: unknown): Promise<void> {
  let candidates: string[] = []
  let determined = true
  let markedErased = false
  try {
    const order = await resolveMintsoftReturnOrder(record.orderReference)
    const row = await db.wmsReturnsInbox.findUnique({
      where: { connector_externalReturnId: { connector: 'mintsoft', externalReturnId: record.externalReturnId } },
      select: { orderId: true, erasedAt: true },
    })
    // The erasure's marker never goes away, so reading it outside the transaction is safe.
    if (row?.erasedAt) markedErased = true
    candidates = [...new Set([order?.id, row?.orderId].filter((id): id is string => Boolean(id)))].sort()
  } catch {
    determined = false
  }
  await db.$transaction(async (tx) => {
    let erased = !determined || markedErased
    for (const candidate of candidates) {
      await tx.$queryRaw`SELECT id FROM "sales_orders" WHERE id = ${candidate} FOR UPDATE`
      if ((await tx.salesOrder.findUnique({ where: { id: candidate }, select: { erasedAt: true } }))?.erasedAt) erased = true
    }
    await tx.wmsSyncLog.create({
      data: {
        jobId,
        sku: trimToNull(record.sku),
        productId: null,
        action: 'error',
        // For an erased OR undetermined effective order the reason is a fixed, identity-free line naming only the error CLASS: a parser or driver
        // message can echo the rejected value, which is exactly the name or address that was erased.
        reason: erased
          ? `Return rejected: ${error instanceof Error ? error.name : 'UnknownError'}`
          : scrubWmsError(error, 'Mintsoft returns sync error'),
        // The raw warehouse record is NOT copied into the sync log (it holds the recipient; nothing reads it here, and the returns inbox keeps its own
        // rawPayload for review). Only the return id, which is a reference and not personal data.
        payload: (erased ? {} : { externalReturnId: record.externalReturnId }) as Prisma.InputJsonValue,
      },
    })
  })
}

export async function runMintsoftReturnsSync(triggeredBy: string): Promise<MintsoftReturnsSyncResult> {
  const bindings = await getReturnsBindings()
  if (bindings.length === 0) {
    return {
      jobId: null,
      status: 'SKIPPED',
      totalChecked: 0,
      matched: 0,
      mismatched: 0,
      corrected: 0,
      skipped: 0,
      errors: 0,
      skippedReason: 'No active Mintsoft bindings are configured for returns polling',
    }
  }

  const since = await getReturnsSyncSince()
  const startedAt = new Date()
  const job = await db.wmsSyncJob.create({
    data: {
      connector: 'mintsoft',
      type: 'RETURNS_SYNC',
      status: 'RUNNING',
      startedAt,
      triggeredBy,
      summary: buildReturnsSummary({
        bindingCount: bindings.length,
        since,
        created: 0,
        updated: 0,
        nextCursor: startedAt,
        maxReceivedAt: null,
      }),
    },
    select: { id: true },
  })

  const counters = {
    totalChecked: 0,
    matched: 0,
    mismatched: 0,
    corrected: 0,
    skipped: 0,
    errors: 0,
  }
  let createdCount = 0
  let updatedCount = 0
  let maxReceivedAtSeen: Date | null = null
  let earliestFailedReceivedAt: Date | null = null
  let replayFullWindow = false

  try {
    const connector = getWmsConnector('mintsoft')
    const returns = await connector.pollReturns(since)

    for (const record of returns) {
      counters.totalChecked += 1

      try {
        const [order, product] = await Promise.all([
          resolveMintsoftReturnOrder(record.orderReference),
          trimToNull(record.sku)
            ? db.product.findUnique({
                where: { sku: record.sku as string },
                select: { id: true },
              })
            : Promise.resolve(null),
        ])
        const binding = selectMintsoftReturnBinding(record, bindings)
        const reference = trimToNull(record.orderReference)
        const reasonText = trimToNull(record.reason)
        const qty = record.qty == null ? null : new Prisma.Decimal(record.qty)
        const receivedAt = parseReceivedAt(record.receivedAt)
        const now = new Date()
        if (receivedAt && (!maxReceivedAtSeen || receivedAt > maxReceivedAtSeen)) {
          maxReceivedAtSeen = receivedAt
        }

        const inboxKey = { connector_externalReturnId: { connector: 'mintsoft', externalReturnId: record.externalReturnId } }
        const existing = await db.wmsReturnsInbox.findUnique({
          where: inboxKey,
          select: {
            id: true,
            status: true,
            warehouseId: true,
          },
        })

        // ONE TRANSACTION: the order lock(s), the erasure marker and the inbox write. A return for an ERASED order is recorded (its structured
        // columns reconcile the warehouse), but the warehouse's free text and raw payload are NOT read back in: the warehouse still holds the
        // person's details, and re-reading them would undo the erasure. The decision is made on the EFFECTIVE order, locked first (order, then
        // the inbox row: the erasure's own order, customer -> orders -> linked rows): the order this delivery resolves to, or, when it
        // resolves to none (a redelivery with a missing order reference), the order the inbox row is ALREADY linked to. An established link is
        // never cleared by an unresolved delivery.
        await db.$transaction(async (tx) => {
          const current = await tx.wmsReturnsInbox.findUnique({ where: inboxKey, select: { orderId: true, erasedAt: true } })
          const effectiveOrderId = order?.id ?? current?.orderId ?? null
          const candidates = [...new Set([order?.id, current?.orderId].filter((id): id is string => Boolean(id)))].sort()
          // A row an erasure cleared stays erased whatever the order resolves to now (the warehouse's reference may no longer resolve to the erased order).
          let orderErased = current?.erasedAt != null
          for (const candidate of candidates) {
            await tx.$queryRaw`SELECT id FROM "sales_orders" WHERE id = ${candidate} FOR UPDATE`
            if ((await tx.salesOrder.findUnique({ where: { id: candidate }, select: { erasedAt: true } }))?.erasedAt) orderErased = true
          }
          // THE INBOX ROW IS LOCKED TOO (after the orders, the erasure's own order: orders, then linked rows) and its marker re-read under that lock: a return with no
          // order link has no order lock to wait on, and an erasure committing after the unlocked read above would otherwise be missed.
          const lockedRow = await tx.$queryRaw<Array<{ erasedAt: Date | null; status: string; warehouseId: string | null }>>`SELECT "erasedAt", "status"::text AS "status", "warehouseId" FROM "wms_returns_inbox" WHERE "connector" = 'mintsoft' AND "externalReturnId" = ${record.externalReturnId} FOR UPDATE`
          if (lockedRow[0]?.erasedAt) orderErased = true
          const reason = orderErased ? null : reasonText
          const rawPayload = (orderErased ? {} : (record.raw ?? {})) as Prisma.InputJsonValue
          const saved = await writeMintsoftReturnInboxRow(tx, {
            inboxKey,
            locked: lockedRow[0] ?? null,
            create: {
              connector: 'mintsoft',
              externalReturnId: record.externalReturnId,
              orderId: effectiveOrderId,
              productId: product?.id ?? null,
              sku: trimToNull(record.sku),
              qty,
              reason,
              reference,
              warehouseId: binding?.warehouseId ?? null,
              receivedAt,
              rawPayload,
              status: 'NEW',
            },
            bindingWarehouseId: binding?.warehouseId ?? null,
            now,
          })
          // THE SYNC LOG ROW IS WRITTEN IN THIS SAME TRANSACTION, under the same order lock, with the same decision: a log row used to carry the raw
          // warehouse payload only when the effective order is NOT erased. For an erased order it carries identity-free structured fields only.
          await tx.wmsSyncLog.create({
            data: {
              jobId: job.id,
              sku: saved.sku,
              productId: saved.productId,
              action: saved.outcome === 'unchanged' ? 'noop' : existing ? 'updated' : 'created',
              reason: [
                order ? null : 'ORDER_UNMATCHED',
                product ? null : 'SKU_UNMATCHED',
                binding ? null : 'WAREHOUSE_UNMATCHED',
              ].filter(Boolean).join(',') || 'MATCHED',
              // No raw warehouse record in the log: see writeReturnsErrorLog. The inbox row above keeps it for review.
              payload: (orderErased ? {} : { externalReturnId: record.externalReturnId }) as Prisma.InputJsonValue,
            },
          })
          // THE AUDIT EVENT TOO, in this transaction: it carries the reason, so it is written under the same lock and with the same decision.
          // A row that was not written (handled/restocked, nothing to fill) gets no audit event: it would claim values the row does not have.
          if (saved.outcome !== 'unchanged') await tx.wmsMutationEvent.create({
            data: toWmsMutationEventRow({
              connector: 'mintsoft', direction: 'INBOUND', action: 'return_inbox', outcome: 'SUCCEEDED',
              entityType: 'RETURN', entityId: saved.id, externalId: record.externalReturnId, jobId: job.id,
              summary: saved.outcome === 'filled'
                ? `Mintsoft return ${record.externalReturnId} handled row: filled ${saved.filled.join(', ')} only`
                : existing
                ? `Mintsoft return ${record.externalReturnId} updated in the returns inbox`
                : `Mintsoft return ${record.externalReturnId} staged in the returns inbox`,
              before: lockedRow[0] ? { status: lockedRow[0].status, warehouseId: lockedRow[0].warehouseId } : null,
              after: saved.outcome === 'filled' ? { filled: saved.filled } : { sku: saved.sku, qty, reason: saved.erasedAt ? null : reason, reference, orderMatched: Boolean(order), productMatched: Boolean(product) },
              triggeredBy: 'returns-sync',
            }),
          })
        })

        if (existing) {
          updatedCount += 1
        } else {
          createdCount += 1
          counters.corrected += 1
        }
        const fullyMatched = isMintsoftReturnFullyMatched({
          orderId: order?.id ?? null,
          productId: product?.id ?? null,
          bindingId: binding?.id ?? null,
        })
        if (fullyMatched) {
          counters.matched += 1
        } else {
          counters.mismatched += 1
        }
      } catch (error) {
        counters.errors += 1
        const failures = recordMintsoftReturnFailure({ earliestFailedReceivedAt, replayFullWindow }, record.receivedAt, startedAt)
        earliestFailedReceivedAt = failures.earliestFailedReceivedAt
        replayFullWindow = failures.replayFullWindow
        await writeReturnsErrorLog(job.id, record, error)
      }
    }


    const status: 'SUCCEEDED' | 'PARTIAL' = counters.errors > 0 ? 'PARTIAL' : 'SUCCEEDED'
    const nextCursor = resolveMintsoftReturnsNextCursor({
      since,
      startedAt,
      earliestFailedReceivedAt,
      replayFullWindow,
    })
    const summary = buildReturnsSummary({
      bindingCount: bindings.length,
      since,
      created: createdCount,
      updated: updatedCount,
      nextCursor,
      maxReceivedAt: maxReceivedAtSeen,
    })

    await completeReturnsJob(job.id, status, counters, summary)
    await logActivity({
      entityType: 'SYSTEM',
      tag: 'sync',
      action: 'mintsoft_returns_sync',
      description: `Mintsoft returns sync completed: ${counters.totalChecked} checked, ${createdCount} new inbox items, ${counters.errors} errors.`,
      metadata: {
        jobId: job.id,
        ...summary,
      },
      resolveUser: false,
    })

    return {
      jobId: job.id,
      status,
      totalChecked: counters.totalChecked,
      matched: counters.matched,
      mismatched: counters.mismatched,
      corrected: counters.corrected,
      skipped: counters.skipped,
      errors: counters.errors,
    }
  } catch (error) {
    const message = scrubWmsError(error, 'Mintsoft returns sync failed')
    await completeReturnsJob(job.id, 'FAILED', counters, buildReturnsSummary({
      bindingCount: bindings.length,
      since,
      created: createdCount,
      updated: updatedCount,
      nextCursor: since,
      maxReceivedAt: maxReceivedAtSeen,
    }))
    await logActivity({
      entityType: 'SYSTEM',
      tag: 'sync',
      action: 'mintsoft_returns_sync_failed',
      level: 'ERROR',
      description: `Mintsoft returns sync failed: ${message}`,
      metadata: {
        jobId: job.id,
      },
      resolveUser: false,
    })

    return {
      jobId: job.id,
      status: 'FAILED',
      totalChecked: counters.totalChecked,
      matched: counters.matched,
      mismatched: counters.mismatched,
      corrected: counters.corrected,
      skipped: counters.skipped,
      errors: counters.errors + 1,
      skippedReason: message,
    }
  }
}
