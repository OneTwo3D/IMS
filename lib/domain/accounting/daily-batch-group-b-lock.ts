/**
 * o3d-c08y round 2 (Codex HIGH) — GROUP B MUST NOT COMPUTE FROM A SNAPSHOT IT READ BEFORE IT TOOK
 * THE LOCK.
 *
 * THE DEFECT, measured on a scratch database before this module existed (probe kept at
 * /var/tmp/ims-session-park-20260913/c08y2-probe/race.ts, outside the repository; network trapped, own
 * throwaway database): the daily batch loaded the whole shipment
 * window — including `shipment_lines.costLayerSnapshot` and `cogsBatchAmount` — and only THEN locked
 * the cost layers those snapshots reference. A landed-cost revaluation holding those layer locks
 * parked the batch at
 *
 *     SELECT id FROM "cost_layers" WHERE id IN ($1) FOR UPDATE      <- observed in pg_stat_activity
 *
 * committed a NEGATIVE layer, snapshot and `cogsBatchAmount`, and the batch then resumed from its
 * stale positive copy: it posted `DAILY_BATCH_GROUP_B` with COGS £4.00, stamped `shipmentJournalDate`,
 * wrote `allocatedReliefAmount` 4.00 and a `DISPATCH` subledger row of 4.00, and set
 * `cogsBatchAmount` BACK to 4.00 over the revaluation's -6.00. `FOR UPDATE` re-reads the row it
 * locks, but Group B selects only `id`, so nothing it later computes with was refreshed. The
 * o3d-sidy negative-basis refusal never fired — it was handed the stale snapshot — and the recalc had
 * already subtracted the whole -10.00 delta from its own COGS journal as "shipment-owned". The
 * ledger, the COGS subledger, the cost layer and the shipment's own snapshot all disagreed, silently:
 * the exact class of divergence o3d-c08y exists to remove.
 *
 * THE SHAPE OF THE FIX: PROBE -> LOCK -> READ, which is the ordering Group A2 already uses
 * (`lockOrderAllocations` hands back "the record each one holds AS OF THE LOCK", o3d-0i5y r10). The
 * batch first reads ONLY the candidate ids, locks every cost layer any of their data references, and
 * then reads the data for real, under those locks. A revaluation is then serialized either way round:
 *
 *  - it committed BEFORE the lock  -> the real read sees the negative snapshot, and the o3d-sidy
 *    per-order refusal fires (nothing stamped, named in `result.errors` and in an ERROR activity
 *    entry, retried next run once the basis is corrected);
 *  - it starts AFTER the lock      -> it blocks on `cost_layers` until the batch commits, then sees a
 *    JOURNALED shipment and the o3d-c08y refusal fires.
 *
 * WHY RE-READING IS ENOUGH, rather than serializing the whole revaluation against the batch: the set
 * of cost layers a snapshot REFERENCES is stable under revaluation. `updateSnapshotsForCostLayerChange`
 * rewrites `unitCostBase` on entries that already name the layer; it never adds or removes an entry.
 * So the ids collected by the probe are still the right ids to lock a statement later, and the only
 * way a layer could escape the lock is a shipment or allocation row appearing after the probe — which
 * cannot happen for this window, because the real read is restricted to the probed shipment ids.
 * `assertGroupBSnapshotsWereLocked` asserts that closure on the data actually loaded instead of
 * leaving it as an argument in a comment.
 *
 * LOCK ORDER. `cost_layers` is taken first here and first in the revaluation (`tx.costLayer.update`
 * precedes its snapshot and allocation writes), so this does not introduce a cycle; the lock is taken
 * in one statement ordered by id so two batches cannot take the same rows in opposite orders.
 */

import { wasRevenueDeferred } from '@/lib/domain/accounting/revenue-deferral-state'
import { Prisma } from '@/app/generated/prisma/client'

import { parseCostLayerSnapshot } from '@/lib/cost-layer-snapshots'

type TxClient = Prisma.TransactionClient

/**
 * Group B's selection, in ONE place because the probe and the real read must agree on it exactly.
 * A shipment that stopped qualifying between the two — journaled by something else, unshipped, or
 * whose order was fully refunded — is dropped by the real read for free, which is the "revalidate
 * shipment status after acquiring the locks" half of the fix.
 *
 * TWO SHAPES (ACC-H12), distinguished by the order's deferral stamp and by nothing else:
 *
 *  - the ordinary shipment of a PAID order that Group A1 has deferred and Group A2 has reclassified:
 *    DR Unearned / CR Sales for its revenue and DR COGS / CR Allocated Inventory for its cost;
 *  - the shipment of an order that has NOT been deferred (not paid, or paid and still waiting for
 *    Group A1): COGS is posted when the goods leave whether or not the order is paid, and Group A2 has
 *    not run, so Allocated Inventory holds no debit for the units. Its cost is relieved straight out of
 *    Inventory (DR COGS / CR Inventory) and the shipment is marked (`cogsRelievedFromInventoryAt`) so the
 *    payment-time steps skip it. It posts no revenue leg: the invoice already put the revenue in Sales.
 *
 * The stamp the two shapes are told apart by is only ever written by Group A1, which runs under the same
 * batch lock as this read, so an order cannot move between the shapes inside a run.
 */
// A fully refunded order is NOT excluded: goods that left before the batch ran still cost what they cost. A full refund keeps
// the two stamps while a dispatched shipment waits for this pass (see the refund service), so this is where it is costed.
const GROUP_B_PAID_SHAPE = {
  status: 'SHIPPED',
  shipmentJournalDate: null,
  order: {
    revenueDeferredDate: { not: null },
    inventoryAllocatedDate: { not: null },
  },
} satisfies Prisma.ShipmentWhereInput

const GROUP_B_DIRECT_SHAPE = {
  status: 'SHIPPED',
  shipmentJournalDate: null,
  order: {
    // Never an order that still carries its A2 stamp: its cost sits in Allocated Inventory, so crediting Inventory would take it
    // out twice. With its A1 stamp too it is the paid pass's; without it (a full refund that could not prove its allocation
    // basis) NEITHER pass takes it (`loadOrdersNeitherPassCosts` names those).
    inventoryAllocatedDate: null,
    // The invoice (`accountingInvoiceId`) is what put this order's revenue in Sales, and what makes the order
    // undeletable under a journal (see Group A1). A shipment of an order IMS has not invoiced waits for it.
    revenueDeferredDate: null,
    accountingInvoiceId: { not: null },
  },
} satisfies Prisma.ShipmentWhereInput

/**
 * The paid shape for orders this run has still to defer or stamp: the same test without the two stamps Group A1 and
 * Group A2 write first. The batch preview uses it for the orders its own run takes through them.
 */
export function groupBShipmentWhereAfterStamps(orderIds: string[]): Prisma.ShipmentWhereInput {
  return { status: GROUP_B_PAID_SHAPE.status, shipmentJournalDate: GROUP_B_PAID_SHAPE.shipmentJournalDate, orderId: { in: orderIds }, order: { refundStatus: { not: 'FULL' } } }
}

/** Both shapes (the probe's superset and the one the tests pin). */
export const DAILY_BATCH_GROUP_B_SHIPMENT_WHERE = {
  OR: [GROUP_B_PAID_SHAPE, GROUP_B_DIRECT_SHAPE],
} satisfies Prisma.ShipmentWhereInput

/**
 * The ONE time rule that decides whether a shipment left BEFORE its order was paid, and so is costed at shipment
 * by the direct pass. It uses the same ship time the batch dates events with since #919 (`shippedAt`, falling
 * back to `createdAt`) against the order's `paidAt`.
 *
 * TIE RULE: a shipment made at exactly `paidAt` counts as made AFTER payment (strictly earlier is required), so
 * it takes the ordinary path (A1, A2, paid Group B). Group B's direct pass and Group A1's hold-back both call
 * this function, so a shipment is never taken by both passes and never by neither.
 */
export function shippedBeforePayment(input: {
  paidAt: Date | null | undefined
  shippedAt: Date | null | undefined
  createdAt: Date
}): boolean {
  if (!input.paidAt) return true
  return (input.shippedAt ?? input.createdAt).getTime() < input.paidAt.getTime()
}

/**
 * Whether a shipment read by the Group B probe or real read belongs to `mode`. The deferral stamp splits the
 * passes as before; the direct pass additionally requires the shipment to pre-date payment, which a Prisma
 * where-clause cannot express (it compares two different tables' columns).
 */
export function groupBShipmentBelongsToPass(
  mode: 'direct' | 'paid',
  shipment: {
    shippedAt?: Date | null
    createdAt: Date
    order: { revenueDeferredDate: Date | null; unearnedRevenueAmount: unknown; paidAt: Date | null; refundStatus?: string | null } | null | undefined
  },
): boolean {
  const order = shipment.order
  if (!order) return false
  if (mode === 'paid') return order.revenueDeferredDate !== null
  if (order.revenueDeferredDate !== null) return false
  // Group A1 never defers an order twice: one whose full refund cleared the mark is costed here, like a fully refunded one.
  return order.refundStatus === 'FULL'
    || wasRevenueDeferred(order)
    || shippedBeforePayment({ paidAt: order.paidAt, shippedAt: shipment.shippedAt, createdAt: shipment.createdAt })
}

/**
 * Whether Group B will ever cost a dispatched, not yet journaled shipment of this order: by the paid pass (the order is
 * deferred, or Group A1 will defer it) or by the direct one. Both need the invoice IMS raised (`accountingInvoiceId`), and
 * an order already deferred carries one by construction. An order with neither is never journaled, so nothing may be
 * reversed against it. Nor is one that carries the A2 stamp without the A1 stamp (`loadOrdersNeitherPassCosts`).
 */
export function groupBWillCostDispatched(order: { revenueDeferredDate: Date | null; inventoryAllocatedDate: Date | null; accountingInvoiceId: string | null }): boolean {
  return order.revenueDeferredDate !== null || (order.inventoryAllocatedDate === null && order.accountingInvoiceId !== null)
}

/**
 * Fully refunded, never deferred orders whose refunded goods came back but whose refund does not record it in a form this
 * pass can net (a refund written before the record existed). Costing their shipments would book the whole COGS of goods
 * that are back, or already in Stock in Transit, so the direct pass leaves them as they were: not costed, and reported.
 * Every full refund of an order that was never deferred takes the direct pass, so no other shape needs this.
 *
 * Recorded means: the return cost split (restocked at once); or a list of the shipments the returned units came from that
 * names none still waiting (a refund that returned nothing, or only units already journaled); or, in transit, a staged
 * snapshot entry for every waiting shipment it names.
 *
 * `reportRefundIds` leaves out a refund whose accounting is still to be staged (its first attempt or a retry): the order
 * is left alone this run all the same, but nothing is wrong with it yet.
 */
export async function loadFullOrdersWithUnrecordedReturns(
  client: Pick<Prisma.TransactionClient, 'salesOrder'>,
): Promise<Array<{ orderId: string; orderNumber: string | null; refundIds: string[]; reportRefundIds: string[] }>> {
  const orders = await client.salesOrder.findMany({
    where: {
      refundStatus: 'FULL',
      revenueDeferredDate: null,
      accountingInvoiceId: { not: null },
      shipments: { some: { status: 'SHIPPED', shipmentJournalDate: null } },
      refunds: { some: { deletedAt: null, chargeback: false, returnWarehouseId: { not: null } } },
    },
    select: {
      id: true,
      orderNumber: true,
      shipments: { where: { status: 'SHIPPED', shipmentJournalDate: null }, select: { id: true, lines: { select: { id: true } } } },
      refunds: {
        where: { deletedAt: null, chargeback: false, returnWarehouseId: { not: null } },
        select: {
          id: true, returnInTransit: true, returnCostSplit: true, returnShipmentQty: true, accountingRetryRequired: true, reversalStagingState: true,
          lines: { select: { costLayerSnapshot: true } },
        },
      },
    },
  })
  return orders.flatMap((order) => {
    const shipmentIdByLineId = new Map((order.shipments ?? []).flatMap((shipment) => shipment.lines.map((line) => [line.id, shipment.id] as const)))
    const waiting = new Set((order.shipments ?? []).map((shipment) => shipment.id))
    const unrecorded = (order.refunds ?? []).filter((refund) => {
      if (!refund.returnInTransit && refund.returnCostSplit != null) return false
      if (!Array.isArray(refund.returnShipmentQty)) return true
      const claims = refund.returnShipmentQty as Array<{ shipmentId?: string }>
      if (!refund.returnInTransit) return claims.some((claim) => !!claim.shipmentId && waiting.has(claim.shipmentId))
      const credited = new Set(refund.lines.flatMap((line) => parseCostLayerSnapshot(line.costLayerSnapshot))
        .flatMap((entry) => (entry.source === 'shipment' && entry.shipmentLineId ? [shipmentIdByLineId.get(entry.shipmentLineId)] : [])))
      return claims
        .some((claim) => !!claim.shipmentId && waiting.has(claim.shipmentId) && !credited.has(claim.shipmentId))
    })
    if (unrecorded.length === 0) return []
    const reportRefundIds = unrecorded.filter((refund) => !(refund.accountingRetryRequired && refund.reversalStagingState !== 'STAGED')).map((refund) => refund.id)
    return [{ orderId: order.id, orderNumber: order.orderNumber, refundIds: unrecorded.map((refund) => refund.id), reportRefundIds }]
  })
}

/**
 * Invoiced orders that carry the A2 stamp but no A1 stamp (a full refund that could not prove its allocation basis, whether
 * or not the order is still fully refunded), with dispatched shipments not journaled: the paid pass needs both stamps and
 * the direct pass needs neither, so no batch will cost what left. Read only to name them.
 */
export async function loadOrdersNeitherPassCosts(
  client: Pick<Prisma.TransactionClient, 'salesOrder'>,
): Promise<Array<{ orderId: string; orderNumber: string | null }>> {
  const orders = await client.salesOrder.findMany({
    where: {
      revenueDeferredDate: null,
      inventoryAllocatedDate: { not: null },
      accountingInvoiceId: { not: null },
      shipments: { some: { status: 'SHIPPED', shipmentJournalDate: null } },
    },
    select: { id: true, orderNumber: true },
  })
  return orders.map((order) => ({ orderId: order.id, orderNumber: order.orderNumber }))
}

/** One pass of Group B: `direct` runs before Group A1 and A2, `paid` after them (ACC-H12). */
export function groupBShipmentWhere(mode: 'direct' | 'paid'): Prisma.ShipmentWhereInput {
  return mode === 'direct' ? GROUP_B_DIRECT_SHAPE : GROUP_B_PAID_SHAPE
}

/**
 * Raised when the loaded data references a cost layer the lock did not cover.
 *
 * It fails the WHOLE WINDOW rather than one order, because it means the lock set itself was wrong and
 * no order's figures in this run can be trusted; the Group B catch turns it into a named
 * `result.errors` entry, nothing is stamped, and the next run's probe sees whatever appeared and locks
 * it — so it cannot loop. It should be unreachable: the layer ids an entry names are stable under
 * revaluation, the real read is restricted to the probed shipments, and the daily-batch advisory lock
 * is shared with refund creation, so the four sources cannot grow underneath a run. It is here because
 * "should be unreachable" is exactly the kind of claim this issue exists to stop trusting.
 */
export class UnlockedCostLayerError extends Error {
  override readonly name = 'UnlockedCostLayerError'
  readonly costLayerIds: string[]

  constructor(where: string, costLayerIds: string[]) {
    super(
      `Group B: ${where} references cost layer(s) ${costLayerIds.join(', ')} that this batch did not lock, so a `
      + 'concurrent landed-cost revaluation could still change them under it. Refusing the window rather than '
      + 'computing COGS from a value that may already be stale (o3d-c08y).',
    )
    this.costLayerIds = costLayerIds
  }
}

function collectCostLayerIds(rows: Array<{ costLayerSnapshot: unknown }>, into: Set<string>): void {
  for (const row of rows) {
    for (const entry of parseCostLayerSnapshot(row.costLayerSnapshot)) into.add(entry.costLayerId)
  }
}

/**
 * Lock every cost layer the Group B window could compute from, and hand back exactly which ids were
 * locked so the caller can prove its later reads stayed inside that set.
 *
 * The id set is gathered from all four snapshot-bearing sources the batch reads for these orders —
 * the candidate shipments' own lines (handed in as the probe rows), the orders' allocations, the
 * orders' ALREADY-journaled shipment lines and their refund lines — because all four feed the values
 * Group B posts (the last two through `allocationAvailability` in the legacy consumption path).
 *
 * The candidates' snapshots come from the PROBE read, i.e. from before the lock. That is sound for the
 * ID SET and only for the id set: which layers an entry names is stable under revaluation, while the
 * `unitCostBase` it carries is exactly what is not. Nothing here returns those pre-lock values to the
 * caller — the caller re-reads them under the lock.
 */
export async function lockCostLayersForGroupBWindow(
  tx: TxClient,
  input: {
    /** The probe rows: the candidate shipments, with their line snapshots and nothing else. */
    candidates: Array<{ id: string; orderId: string; lines: Array<{ costLayerSnapshot: unknown }> }>
  },
): Promise<Set<string>> {
  const costLayerIds = new Set<string>()
  const orderIds = Array.from(new Set(input.candidates.map((candidate) => candidate.orderId)))
  for (const candidate of input.candidates) collectCostLayerIds(candidate.lines, costLayerIds)

  if (orderIds.length > 0) {
    // The SAME where-shapes Group B uses for these three reads, so the ids locked here and the rows
    // checked afterwards are the same population by construction.
    const [allocations, priorShipmentLines, refundLines] = await Promise.all([
      tx.orderAllocation.findMany({ where: { orderId: { in: orderIds } }, select: { costLayerSnapshot: true } }),
      tx.shipmentLine.findMany({
        where: { shipment: { orderId: { in: orderIds }, shipmentJournalDate: { not: null } } },
        select: { costLayerSnapshot: true },
      }),
      tx.salesOrderRefundLine.findMany({ where: { refund: { orderId: { in: orderIds } } }, select: { costLayerSnapshot: true } }),
    ])
    collectCostLayerIds(allocations, costLayerIds)
    collectCostLayerIds(priorShipmentLines, costLayerIds)
    collectCostLayerIds(refundLines, costLayerIds)
  }

  const ids = [...costLayerIds]
  if (ids.length > 0) {
    // ORDER BY id: one canonical order for this lock set, so two batches (or a batch and a sweep)
    // cannot take the same rows in opposite orders and deadlock.
    await tx.$queryRaw(
      Prisma.sql`SELECT id FROM "cost_layers" WHERE id IN (${Prisma.join(ids)}) ORDER BY id FOR UPDATE`,
    )
  }
  return costLayerIds
}

/**
 * THE CLOSURE CHECK: nothing Group B is about to compute from references a cost layer outside the
 * locked set. Throws `UnlockedCostLayerError`, which the Group B catch turns into a named
 * `result.errors` entry — the window is skipped and retried, never posted from an unlocked value.
 */
export function assertGroupBSnapshotsWereLocked(
  lockedCostLayerIds: ReadonlySet<string>,
  sources: Array<{ what: string; rows: Array<{ costLayerSnapshot: unknown }> }>,
): void {
  for (const source of sources) {
    const escaped = new Set<string>()
    const seen = new Set<string>()
    collectCostLayerIds(source.rows, seen)
    for (const id of seen) if (!lockedCostLayerIds.has(id)) escaped.add(id)
    if (escaped.size > 0) throw new UnlockedCostLayerError(source.what, [...escaped].sort())
  }
}
