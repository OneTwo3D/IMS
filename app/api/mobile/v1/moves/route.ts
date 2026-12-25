import { z } from 'zod'
import { moveStock, scrapStock } from '@/app/actions/goods-in'
import { db } from '@/lib/db'
import { ADDS_ONLY_SCRAP_REFUSAL, canReduceStock, INACTIVE_REASON_REFUSAL } from '@/lib/domain/inventory/adjustment-reason-direction'
import { findCommittedQuickMove, runQuickMoveFollowUps } from '@/lib/domain/inventory/quick-move'
import { isSameRequestOnceAdjustment } from '@/lib/domain/inventory/stock-adjustment-apply'
import { runStockAdjustmentFollowUps } from '@/lib/domain/inventory/stock-adjustment-followups'
import { requestOnceStockAdjustmentMovementKey } from '@/lib/domain/inventory/stock-movement-idempotency'
import { assertRequestIdUnusedElsewhere, requestIdConflict } from '@/lib/mobile/committed'
import { refusedByAction } from '@/lib/mobile/refusal'
import { MobileApiError, mobileRoute } from '@/lib/mobile/route'

export const dynamic = 'force-dynamic'

const common = {
  requestId: z.uuid(),
  productId: z.string().min(1).max(64),
  qty: z.number().min(0.0001).max(10_000_000),
  fromWarehouseId: z.string().min(1).max(64),
}
const moveSchema = z.object({ ...common, scrap: z.literal(false).optional(), toWarehouseId: z.string().min(1).max(64) })
const scrapSchema = z.object({ ...common, scrap: z.literal(true), reasonId: z.string().min(1).max(64), note: z.string().max(500).optional() })

type Input = z.infer<typeof moveSchema> | z.infer<typeof scrapSchema>

const moveInput = (input: z.infer<typeof moveSchema>) => ({
  requestKey: input.requestId,
  fromWarehouseId: input.fromWarehouseId,
  toWarehouseId: input.toWarehouseId,
  lines: [{ productId: input.productId, qty: input.qty }],
})

/** POST /moves: move stock between our own warehouses, or (with `scrap: true`) write it off. */
export const POST = mobileRoute<Record<string, never>, Input>(
  {
    // A write-off needs a PIN sign-in (while the scanner asks for one); a move does not.
    operator: (input) => input.scrap === true,
    write: {
      parse: (body) => (body.scrap === true ? scrapSchema.parse(body) : moveSchema.parse(body)),
      committed: async (input, _ctx, _params, { writesAllowed }) => {
        const { requestId } = input
        if (input.scrap) {
          const movement = await db.stockMovement.findUnique({
            where: { idempotencyKey: requestOnceStockAdjustmentMovementKey(requestId) },
            select: { id: true, productId: true, fromWarehouseId: true, toWarehouseId: true, qty: true, note: true },
          })
          if (!movement) {
            await assertRequestIdUnusedElsewhere(requestId, 'scrap')
            return null
          }
          const same = await isSameRequestOnceAdjustment(db, movement, {
            productId: input.productId,
            warehouseId: input.fromWarehouseId,
            qty: -input.qty,
            reasonId: input.reasonId,
            note: input.note?.trim() || undefined,
          })
          if (!same) throw requestIdConflict()
          // Booked already. The first call may have stopped before its follow-up work; finish it, unless writes are refused just now.
          // The write-off is acknowledged whatever happens here.
          if (writesAllowed) {
            try {
              const warehouse = await db.warehouse.findUnique({ where: { id: input.fromWarehouseId }, select: { name: true } })
              await runStockAdjustmentFollowUps({
                productId: input.productId,
                warehouseId: input.fromWarehouseId,
                qty: -input.qty,
                warehouseName: warehouse?.name ?? input.fromWarehouseId,
              })
            } catch (error) {
              console.error('[mobile-api] write-off catch-up failed', error instanceof Error ? error.name : typeof error)
            }
          }
          return { requestId, replayed: true }
        }
        const earlier = await findCommittedQuickMove(moveInput(input))
        if (!earlier) {
          await assertRequestIdUnusedElsewhere(requestId, 'move')
          return null
        }
        if (!earlier.ok) throw requestIdConflict()
        // As for a write-off: finish what the first call may not have reached.
        if (writesAllowed) {
          await runQuickMoveFollowUps({
            transferId: earlier.transferId,
            reference: earlier.reference,
            fromWarehouseId: input.fromWarehouseId,
            productIds: [input.productId],
          })
        }
        return { requestId, reference: earlier.reference, replayed: true }
      },
    },
  },
  async (_req, _ctx, _params, input) => {
    const { requestId } = input
    if (input.scrap) {
      const reason = await db.adjustmentReason.findUnique({ where: { id: input.reasonId }, select: { active: true, direction: true } })
      if (!reason?.active) throw new MobileApiError(422, 'refused', INACTIVE_REASON_REFUSAL)
      if (!canReduceStock(reason.direction)) throw new MobileApiError(422, 'refused', ADDS_ONLY_SCRAP_REFUSAL)
      const result = await scrapStock({
        requestKey: requestId,
        productId: input.productId,
        warehouseId: input.fromWarehouseId,
        qty: input.qty,
        reasonId: input.reasonId,
        note: input.note,
        respectHolds: true,
      })
      if (!result.ok) throw refusedByAction(result.message)
      return { requestId, replayed: result.replayed === true }
    }
    const result = await moveStock(moveInput(input), { respectHolds: true })
    if (!result.ok) {
      if (result.code === 'conflict') throw requestIdConflict()
      throw refusedByAction(result.message)
    }
    return { requestId, reference: result.reference, replayed: result.replayed }
  },
)
