import { Prisma } from '@/app/generated/prisma/client'
import { db } from '@/lib/db'
import { claimRequestId } from '@/lib/domain/inventory/request-claim'
import { assertNotTakingHeldStock } from '@/lib/domain/inventory/quarantine-hold-guard'
import { lockStockLevelRow } from '@/lib/cost-layers'
import { logActivityInTransaction } from '@/lib/activity-log'
import { enqueueStockSync } from '@/lib/shopping'
import { allocateBackordersForProducts } from '@/lib/fulfillment/backorder-allocator'
import { releaseOverallocations } from '@/lib/fulfillment/overallocation-rebalancer'
import { isOperationalProductStatus } from '@/lib/products/lifecycle'
import { uniqueViolationTargetsField } from '@/lib/db/prisma-unique-violation'
import { toInventoryConstraintMessage } from '@/lib/domain/inventory/prisma-errors'
import {
  TRANSFER_SELECT,
  dispatchTransferInTx,
  receiveTransferInTx,
} from '@/lib/domain/inventory/transfer-execution'

/**
 * One-step move of stock between two of our own (non-WMS) warehouses: a transfer is created, dispatched and received in ONE transaction, so
 * the stock is never "in transit" and a failure of any half leaves nothing behind. The booking code is the transfer code itself
 * (dispatchTransferInTx / receiveTransferInTx), so cost layers, movements and values are exactly those of a normal transfer.
 *
 * Idempotent on `requestKey` (one per operator action): the same key with the same content answers the first result again without moving stock;
 * the same key with different content is refused.
 */

const STOCK_TX_OPTIONS = { maxWait: 5000, timeout: 20000 }
const MAX_REFERENCE_ATTEMPTS = 5

export type QuickMoveInput = {
  requestKey: string
  fromWarehouseId: string
  toWarehouseId: string
  lines: { productId: string; qty: number }[]
  notes?: string
}

export type QuickMoveResult =
  | { ok: true; transferId: string; reference: string; replayed: boolean }
  | { ok: false; code: 'refused' | 'conflict'; message: string }

export function makeTransferReference(): string {
  const ymd = new Date().toISOString().slice(0, 10).replace(/-/g, '')
  const rand = Math.random().toString(36).slice(2, 6).toUpperCase()
  return `TRF-${ymd}-${rand}`
}

/**
 * Lines merged per product and sorted, so equal content compares equal whatever order or splitting it arrived in. Quantities are summed as
 * Decimal and rounded to the line column's 4 dp, so what is compared on a replay is what was stored (0.1 + 0.2 is 0.3).
 */
function normaliseLines(lines: QuickMoveInput['lines']): Array<{ productId: string; qty: number }> {
  const byProduct = new Map<string, Prisma.Decimal>()
  for (const line of lines) {
    if (!line.productId || !Number.isFinite(line.qty) || line.qty <= 0) continue
    byProduct.set(line.productId, (byProduct.get(line.productId) ?? new Prisma.Decimal(0)).plus(line.qty))
  }
  return [...byProduct.entries()]
    .map(([productId, qty]) => ({ productId, qty: qty.toDecimalPlaces(4).toNumber() }))
    .filter((line) => line.qty > 0)
    .sort((a, b) => (a.productId < b.productId ? -1 : a.productId > b.productId ? 1 : 0))
}

/** The warehouses of an active WMS binding, on either side of the move (the binding's own warehouse or its returns warehouse). */
async function findWmsBoundSide(fromWarehouseId: string, toWarehouseId: string): Promise<string | null> {
  const binding = await db.externalWmsBinding.findFirst({
    where: {
      active: true,
      OR: [
        { warehouseId: { in: [fromWarehouseId, toWarehouseId] } },
        { returnsWarehouseId: { in: [fromWarehouseId, toWarehouseId] } },
      ],
    },
    select: { warehouseId: true, returnsWarehouseId: true },
  })
  if (!binding) return null
  const sides = [fromWarehouseId, toWarehouseId]
  const boundId = sides.find((id) => id === binding.warehouseId || id === binding.returnsWarehouseId)
  if (!boundId) return null
  const warehouse = await db.warehouse.findUnique({ where: { id: boundId }, select: { code: true } })
  return warehouse?.code ?? boundId
}

async function readExisting(requestKey: string) {
  return db.stockTransfer.findUnique({
    where: { requestKey },
    select: {
      id: true,
      reference: true,
      fromWarehouseId: true,
      toWarehouseId: true,
      lines: { select: { productId: true, qty: true } },
    },
  })
}

/** Replay when the stored transfer carries the same warehouses and lines as this request; otherwise a conflict. */
async function answerFromExisting(input: QuickMoveInput, lines: Array<{ productId: string; qty: number }>): Promise<QuickMoveResult | null> {
  const existing = await readExisting(input.requestKey)
  if (!existing) return null
  const stored = normaliseLines(existing.lines.map((l) => ({ productId: l.productId, qty: Number(l.qty) })))
  const same =
    existing.fromWarehouseId === input.fromWarehouseId &&
    existing.toWarehouseId === input.toWarehouseId &&
    stored.length === lines.length &&
    stored.every((l, i) => l.productId === lines[i].productId && l.qty === lines[i].qty)
  if (!same) {
    return { ok: false, code: 'conflict', message: 'This request key was already used for a different move. Nothing was moved.' }
  }
  return { ok: true, transferId: existing.id, reference: existing.reference, replayed: true }
}

/** The answer a request already committed under this key gets (replay or conflict), or null when nothing was moved under it. Reads only. */
export async function findCommittedQuickMove(input: QuickMoveInput): Promise<QuickMoveResult | null> {
  return answerFromExisting({ ...input, requestKey: input.requestKey.trim() }, normaliseLines(input.lines))
}

/**
 * The work that follows a committed quick move. Never throws. Books and logs nothing for the move itself.
 *
 * Also run when the same request is repeated, because the first attempt may have stopped between its commit and here. As for stock
 * adjustments (stock-adjustment-followups.ts), each step reads CURRENT stock under its own locks and does nothing when there is
 * nothing left to do, so a repeat may also arrive while the first attempt is still in here.
 */
export async function runQuickMoveFollowUps(move: {
  transferId: string
  reference: string
  fromWarehouseId: string
  productIds: string[]
}): Promise<void> {
  const { transferId, reference, fromWarehouseId, productIds } = move
  const label = `quick move ${reference}`
  try {
    await releaseOverallocations(
      productIds.map((productId) => ({ productId, warehouseId: fromWarehouseId })),
      { source: 'transfer_dispatch', referenceId: transferId, referenceLabel: label },
    )
  } catch (rebalanceError) {
    console.error(rebalanceError)
  }
  try {
    await allocateBackordersForProducts(productIds, { source: 'transfer_receive', referenceId: transferId, referenceLabel: label })
  } catch (allocError) {
    console.error(allocError)
  }
  try {
    await enqueueStockSync(productIds, 'IMS_CHANGE')
  } catch (syncError) {
    console.error(syncError)
  }
}

/**
 * `actor.userId` is who the move's activity entry is attributed to. `respectHolds` (the handheld scanner) refuses a move that would
 * take units on quarantine hold.
 */
export async function quickMove(
  input: QuickMoveInput,
  actor: { userId: string | null } = { userId: null },
  options: { respectHolds?: boolean } = {},
): Promise<QuickMoveResult> {
  const requestKey = typeof input.requestKey === 'string' ? input.requestKey.trim() : ''
  if (!requestKey) return { ok: false, code: 'refused', message: 'A request key is required.' }
  if (!input.fromWarehouseId || !input.toWarehouseId) return { ok: false, code: 'refused', message: 'Choose both warehouses.' }
  if (input.fromWarehouseId === input.toWarehouseId) {
    return { ok: false, code: 'refused', message: 'Source and destination warehouses must be different.' }
  }
  const lines = normaliseLines(input.lines)
  if (lines.length === 0) return { ok: false, code: 'refused', message: 'Add at least one product with a quantity.' }
  const normalised: QuickMoveInput = { ...input, requestKey }
  const productIds = lines.map((l) => l.productId)
  const followUps = (moved: { transferId: string; reference: string }) =>
    runQuickMoveFollowUps({ ...moved, fromWarehouseId: input.fromWarehouseId, productIds })

  // A repeat of an earlier request is answered before anything is validated, so a retry never fails on state the first call changed.
  const earlier = await answerFromExisting(normalised, lines)
  if (earlier) {
    // The first attempt may have stopped after its commit, before this.
    if (earlier.ok) await followUps(earlier)
    return earlier
  }

  const warehouses = await db.warehouse.findMany({
    where: { id: { in: [input.fromWarehouseId, input.toWarehouseId] } },
    select: { id: true, active: true },
  })
  if (warehouses.length !== 2 || warehouses.some((w) => !w.active)) {
    return { ok: false, code: 'refused', message: 'Both warehouses must exist and be active.' }
  }
  const boundCode = await findWmsBoundSide(input.fromWarehouseId, input.toWarehouseId)
  if (boundCode) return { ok: false, code: 'refused', message: `Use a normal transfer: ${boundCode} is run by the 3PL.` }

  const products = await db.product.findMany({
    where: { id: { in: lines.map((l) => l.productId) } },
    select: { id: true, sku: true, name: true, lifecycleStatus: true },
  })
  if (products.length !== lines.length) return { ok: false, code: 'refused', message: 'Invalid product in move.' }
  if (products.some((p) => !isOperationalProductStatus(p.lifecycleStatus))) {
    return { ok: false, code: 'refused', message: 'Archived products cannot be moved.' }
  }
  const productById = new Map(products.map((p) => [p.id, p]))

  let created: { id: string; reference: string } | null = null
  for (let attempt = 1; attempt <= MAX_REFERENCE_ATTEMPTS; attempt++) {
    try {
      created = await db.$transaction(async (tx) => {
        await claimRequestId(tx, requestKey, 'move')
        const transfer = await tx.stockTransfer.create({
          data: {
            reference: makeTransferReference(),
            requestKey,
            fromWarehouseId: input.fromWarehouseId,
            toWarehouseId: input.toWarehouseId,
            notes: input.notes?.trim() || null,
            lines: {
              create: lines.map((l) => ({
                productId: l.productId,
                sku: productById.get(l.productId)!.sku,
                productName: productById.get(l.productId)!.name,
                qty: l.qty,
              })),
            },
          },
          select: { ...TRANSFER_SELECT },
        })
        // Under the source stock-level lock, which dispatch takes anyway (in this same product order) and a new hold takes too.
        if (options.respectHolds) {
          for (const { productId, qty } of lines) {
            const level = await lockStockLevelRow(tx, productId, input.fromWarehouseId)
            await assertNotTakingHeldStock(tx, {
              productId, warehouseId: input.fromWarehouseId, qty, onHand: level.quantity, reserved: level.reservedQty,
            })
          }
        }
        await dispatchTransferInTx(tx, transfer.id)
        await receiveTransferInTx(tx, transfer.id)
        // Commits or rolls back with the move: a repeat writes nothing, so an entry written afterwards could be lost for good.
        await logActivityInTransaction(tx, {
          userId: actor.userId,
          entityType: 'STOCK_TRANSFER',
          entityId: transfer.id,
          action: 'quick_moved',
          tag: 'stock',
          description: `Quick move ${transfer.reference}: ${lines.length} product(s) moved in one step`,
          metadata: { reference: transfer.reference, fromWarehouseId: input.fromWarehouseId, toWarehouseId: input.toWarehouseId, lines: lines.length },
        })
        return { id: transfer.id, reference: transfer.reference }
      }, STOCK_TX_OPTIONS)
      break
    } catch (e) {
      if (uniqueViolationTargetsField(e, ['request_key', 'requestKey'])) {
        // A concurrent call with the same key committed first (or this one did and its reply was lost): compare, never move twice.
        const answer = await answerFromExisting(normalised, lines)
        if (answer) {
          if (answer.ok) await followUps(answer)
          return answer
        }
      }
      if (attempt < MAX_REFERENCE_ATTEMPTS && uniqueViolationTargetsField(e, 'reference')) continue
      console.error(e)
      return { ok: false, code: 'refused', message: toInventoryConstraintMessage(e, 'Failed to move stock.') }
    }
  }
  if (!created) return { ok: false, code: 'refused', message: 'Failed to move stock.' }

  await followUps({ transferId: created.id, reference: created.reference })

  return { ok: true, transferId: created.id, reference: created.reference, replayed: false }
}
