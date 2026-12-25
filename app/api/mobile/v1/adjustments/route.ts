import { z } from 'zod'
import { changeStockLevel } from '@/app/actions/goods-in'
import { db } from '@/lib/db'
import { isSameRequestOnceAdjustment } from '@/lib/domain/inventory/stock-adjustment-apply'
import { runStockAdjustmentFollowUps } from '@/lib/domain/inventory/stock-adjustment-followups'
import { stockLevelQtySchema } from '@/lib/domain/inventory/stock-level-change'
import { requestOnceStockChangeMovementKey } from '@/lib/domain/inventory/stock-movement-idempotency'
import { toDecimal } from '@/lib/domain/math/decimal'
import { assertRequestIdUnusedElsewhere, requestIdConflict } from '@/lib/mobile/committed'
import { refusedByAction } from '@/lib/mobile/refusal'
import { MobileApiError, mobileRoute } from '@/lib/mobile/route'

export const dynamic = 'force-dynamic'

const schema = z.object({
  requestId: z.uuid(),
  productId: z.string().min(1).max(64),
  warehouseId: z.string().min(1).max(64),
  fromQty: stockLevelQtySchema,
  toQty: stockLevelQtySchema,
  reasonId: z.string().min(1).max(64),
})

type Input = z.infer<typeof schema>

/** `qty` is on-hand right after the booking, also for a repeat made after it has changed again. */
const answer = (input: Input, replayed: boolean) => ({ requestId: input.requestId, qty: toDecimal(input.toQty).toString(), replayed })

/** POST /adjustments: change one product's stock in one warehouse from the figure shown to a new one. */
export const POST = mobileRoute<Record<string, never>, Input>(
  {
    // As a write-off: a PIN sign-in while the scanner asks for one.
    operator: true,
    write: {
      parse: (body) => schema.parse(body),
      committed: async (input, _ctx, _params, { writesAllowed }) => {
        const movement = await db.stockMovement.findUnique({
          where: { idempotencyKey: requestOnceStockChangeMovementKey(input.requestId) },
          select: { id: true, productId: true, fromWarehouseId: true, toWarehouseId: true, qty: true, note: true },
        })
        if (!movement) {
          await assertRequestIdUnusedElsewhere(input.requestId, 'change')
          return null
        }
        const fromQty = toDecimal(input.fromQty)
        const toQty = toDecimal(input.toQty)
        const difference = toQty.minus(fromQty).toNumber()
        const same = await isSameRequestOnceAdjustment(db, movement, {
          productId: input.productId,
          warehouseId: input.warehouseId,
          qty: difference,
          reasonId: input.reasonId,
          levelChange: { fromQty, toQty },
        })
        if (!same) throw requestIdConflict()
        // Booked already. The first call may have stopped before its follow-up work; finish it, unless writes are refused just now.
        // The change is acknowledged whatever happens here.
        if (writesAllowed) {
          try {
            const warehouse = await db.warehouse.findUnique({ where: { id: input.warehouseId }, select: { name: true } })
            await runStockAdjustmentFollowUps({
              productId: input.productId,
              warehouseId: input.warehouseId,
              qty: difference,
              warehouseName: warehouse?.name ?? input.warehouseId,
            })
          } catch (error) {
            console.error('[mobile-api] stock change catch-up failed', error instanceof Error ? error.name : typeof error)
          }
        }
        return answer(input, true)
      },
    },
  },
  async (_req, _ctx, _params, input) => {
    const { requestId, productId, warehouseId, fromQty, toQty, reasonId } = input
    const result = await changeStockLevel({ requestKey: requestId, productId, warehouseId, fromQty, toQty, reasonId })
    if (!result.ok) {
      if (result.code === 'not_found') throw new MobileApiError(404, 'not_found', result.message)
      throw refusedByAction(result.message)
    }
    return answer(input, result.replayed === true)
  },
)
