import type { Prisma } from '@/app/generated/prisma/client'
import { logActivityInTransaction } from '@/lib/activity-log'

/**
 * AN OPERATOR'S RULING THAT ONE REMOTE ASN IS WAREHOUSE-MADE, NOT OURS.
 *
 * Warehouse staff create ASNs in the warehouse's own UI and quote the purchase order's or transfer's number as the reference, so the
 * duplicate-recovery refusal (lib/connectors/mintsoft/api/asn-creation-rule.ts) can name an ASN IMS did not create and can never
 * prove is not ours from its content. This is the self-service remedy (owner decision 2026-10-01): a person says so, for ONE remote
 * ASN id and ONE source, and the rule then treats that row as proven not ours. The rule itself stays pure and takes the set of marked
 * ids in; this module is the only writer and reader of the table.
 *
 * NEVER DISOWN OUR OWN ASN. An id that appears in `wms_asn_maps` — for ANY source — is one IMS created or linked, and is refused here.
 * The rule repeats the check (a mapped row ignores the mark), so a mark that gets in by another route still cannot hide our own ASN.
 *
 * Connector-agnostic: the connector id is a parameter, never a string in this file.
 */

export type ForeignAsnSourceType = 'PURCHASE_ORDER' | 'STOCK_TRANSFER'

export type ForeignAsnMarkRow = {
  id: string
  externalAsnId: string
  reason: string
  markedById: string | null
  createdAt: Date
}

export const FOREIGN_ASN_REASON_MIN = 3
export const FOREIGN_ASN_REASON_MAX = 500

type Client = Pick<Prisma.TransactionClient, 'wmsForeignAsnMark' | 'wmsAsnMap' | 'purchaseOrder' | 'stockTransfer' | 'activityLog' | '$queryRaw' | 'wmsAsnPushAttempt'>
type ReadClient = Pick<Prisma.TransactionClient, 'wmsForeignAsnMark'>

export function normalizeForeignAsnReason(reason: unknown): string | null {
  const text = typeof reason === 'string' ? reason.trim() : ''
  return text.length >= FOREIGN_ASN_REASON_MIN && text.length <= FOREIGN_ASN_REASON_MAX ? text : null
}

/** The ids marked foreign for one source. Fail-safe for the caller: an empty set rules fewer rows out, so a refusal can only stay. */
export async function readForeignAsnIds(
  client: ReadClient,
  connector: string,
  sourceType: ForeignAsnSourceType,
  sourceId: string,
): Promise<Set<string>> {
  const rows = await client.wmsForeignAsnMark.findMany({
    where: { connector, sourceType, sourceId },
    select: { externalAsnId: true },
  })
  return new Set(rows.map((row) => row.externalAsnId))
}

export async function listForeignAsnMarks(
  client: ReadClient,
  connector: string,
  sourceType: ForeignAsnSourceType,
  sourceId: string,
): Promise<ForeignAsnMarkRow[]> {
  return client.wmsForeignAsnMark.findMany({
    where: { connector, sourceType, sourceId },
    orderBy: { createdAt: 'desc' },
    select: { id: true, externalAsnId: true, reason: true, markedById: true, createdAt: true },
  })
}

export type ForeignAsnResult = { success: true; message: string } | { success: false; error: string }

async function loadSource(client: Client, sourceType: ForeignAsnSourceType, sourceId: string): Promise<string | null> {
  if (sourceType === 'PURCHASE_ORDER') {
    return (await client.purchaseOrder.findUnique({ where: { id: sourceId }, select: { reference: true } }))?.reference ?? null
  }
  return (await client.stockTransfer.findUnique({ where: { id: sourceId }, select: { reference: true } }))?.reference ?? null
}

function entityType(sourceType: ForeignAsnSourceType) {
  return sourceType === 'PURCHASE_ORDER' ? 'PURCHASE_ORDER' as const : 'STOCK_TRANSFER' as const
}

/** Run inside a transaction: the mark and its audit row commit together (an operator assertion must never be unrecorded). */
export async function markForeignAsn(
  client: Client,
  input: {
    connector: string
    sourceType: ForeignAsnSourceType
    sourceId: string
    externalAsnId: string
    reason: unknown
    userId: string | null
  },
): Promise<ForeignAsnResult> {
  const externalAsnId = input.externalAsnId.trim()
  if (!externalAsnId) return { success: false, error: 'ASN ID is required.' }
  const reason = normalizeForeignAsnReason(input.reason)
  if (!reason) {
    return { success: false, error: `Give a reason (${FOREIGN_ASN_REASON_MIN} to ${FOREIGN_ASN_REASON_MAX} characters).` }
  }

  // THE SAME PARENT ROW LOCK finalizePendingAsn takes (purchase_orders / stock_transfers FOR UPDATE), before the map is read: a concurrent
  // finalize either committed its map row first (the check below sees it) or waits for this transaction. Only the order lock is ever taken.
  if (input.sourceType === 'PURCHASE_ORDER') {
    await client.$queryRaw`SELECT id FROM purchase_orders WHERE id = ${input.sourceId} FOR UPDATE`
  } else {
    await client.$queryRaw`SELECT id FROM stock_transfers WHERE id = ${input.sourceId} FOR UPDATE`
  }

  const reference = await loadSource(client, input.sourceType, input.sourceId)
  if (reference == null) return { success: false, error: 'Order not found.' }

  // Ours: any map row for this id, whatever its source or status.
  const ours = await client.wmsAsnMap.findFirst({
    where: { connector: input.connector, externalAsnId },
    select: { id: true },
  })
  if (ours) {
    return {
      success: false,
      error: `ASN ${externalAsnId} is one IMS created or already tracks, so it cannot be marked as warehouse-made.`,
    }
  }

  // A push that was SENT for this source and whose outcome is unknown may have landed as this very ASN. This reads the durable push record, not
  // the reservation row (which a discard or retirement removes, and which is stamped even when nothing was pushed).
  const unresolvedCreate = await client.wmsAsnPushAttempt.findFirst({
    where: { connector: input.connector, sourceType: input.sourceType, sourceId: input.sourceId, resolvedAt: null },
    select: { id: true },
  })
  if (unresolvedCreate) {
    return {
      success: false,
      error: 'IMS sent an ASN create for this order and does not know the result: its own create may have landed as this ASN. Resolve that first (check the warehouse, cancel or close the ASN there so a retry can prove it is gone), then mark.',
    }
  }

  const existing = await client.wmsForeignAsnMark.findFirst({
    where: { connector: input.connector, sourceType: input.sourceType, sourceId: input.sourceId, externalAsnId },
    select: { id: true },
  })
  if (existing) return { success: false, error: `ASN ${externalAsnId} is already marked as warehouse-made for this order.` }

  await client.wmsForeignAsnMark.create({
    data: {
      connector: input.connector,
      sourceType: input.sourceType,
      sourceId: input.sourceId,
      reference,
      externalAsnId,
      reason,
      markedById: input.userId,
    },
  })
  await logActivityInTransaction(client, {
    entityType: entityType(input.sourceType),
    entityId: input.sourceId,
    tag: 'sync',
    action: 'wms_asn_marked_foreign',
    level: 'WARNING',
    description: `Marked ASN ${externalAsnId} as warehouse-made (not created by IMS) for ${reference}: ${reason}`,
    metadata: { connector: input.connector, externalAsnId, reference, reason },
    userId: input.userId,
  })
  return { success: true, message: `ASN ${externalAsnId} marked as warehouse-made. IMS will now create its own ASN for the same goods: get the warehouse to cancel or close the warehouse-made ASN, and book goods in against IMS's ASN only.` }
}

export async function unmarkForeignAsn(
  client: Client,
  input: { connector: string; sourceType: ForeignAsnSourceType; sourceId: string; externalAsnId: string; userId: string | null },
): Promise<ForeignAsnResult> {
  const externalAsnId = input.externalAsnId.trim()
  const existing = await client.wmsForeignAsnMark.findFirst({
    where: { connector: input.connector, sourceType: input.sourceType, sourceId: input.sourceId, externalAsnId },
    select: { id: true, reference: true, reason: true },
  })
  if (!existing) return { success: false, error: `ASN ${externalAsnId} is not marked as warehouse-made for this order.` }
  await client.wmsForeignAsnMark.delete({ where: { id: existing.id } })
  await logActivityInTransaction(client, {
    entityType: entityType(input.sourceType),
    entityId: input.sourceId,
    tag: 'sync',
    action: 'wms_asn_foreign_mark_removed',
    level: 'WARNING',
    description: `Removed the warehouse-made mark from ASN ${externalAsnId} for ${existing.reference}`,
    metadata: { connector: input.connector, externalAsnId, reference: existing.reference, originalReason: existing.reason },
    userId: input.userId,
  })
  return { success: true, message: `Mark removed from ASN ${externalAsnId}.` }
}
