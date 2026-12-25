import { z } from 'zod'
import { receivePurchaseOrder } from '@/app/actions/purchase-orders'
import { requirePermission } from '@/lib/auth/server'
import { db } from '@/lib/db'
import { matchCommittedPoReceipt } from '@/lib/domain/purchasing/receipt-replay'
import { assertRequestIdUnusedElsewhere, requestIdConflict } from '@/lib/mobile/committed'
import { EXTERNAL_WMS_PO_REFUSAL, externalWmsWarehouseIds } from '@/lib/mobile/dto'
import { refusedByAction } from '@/lib/mobile/refusal'
import { MobileApiError, mobileRoute } from '@/lib/mobile/route'

export const dynamic = 'force-dynamic'

const bodySchema = z.object({
  requestId: z.uuid(),
  lines: z.array(z.object({ poLineId: z.string().min(1).max(64), qty: z.number().min(0.0001).max(10_000_000) })).min(1).max(200),
})

type Input = z.infer<typeof bodySchema>

const receiptLines = (input: Input, warehouseId: string) =>
  input.lines.map((line) => ({ poLineId: line.poLineId, qtyReceived: line.qty, warehouseId }))

const receiptOptions = (requestId: string) => ({ idempotencyToken: requestId, bindTokenToPayload: true, withholdCosts: true })

/**
 * POST /pos/:id/receive: book quantities into the order's own destination warehouse. The scanner never chooses it. It changes stock
 * and its value, so it needs a PIN sign-in while the scanner asks for one.
 */
export const POST = mobileRoute<{ id: string }, Input>(
  {
    operator: true,
    write: {
      maxBytes: 32_768,
      parse: (body) => bodySchema.parse(body),
      committed: async (input, _ctx, { id }, { writesAllowed }) => {
        const { requestId } = input
        const lines = receiptLines(input, '')
        const match = await matchCommittedPoReceipt(db, { token: requestId, poId: id, lines })
        if (match === 'conflict') throw requestIdConflict()
        if (match === 'none') {
          await assertRequestIdUnusedElsewhere(requestId, 'receipt')
          return null
        }
        // Booked already, and acknowledged whatever happens next. Nothing more is done while writes are refused.
        if (!writesAllowed) return { requestId, warnings: [] }
        // The action's replay path finishes any follow-up work the first call did not get to; whatever it answers (the
        // permission may be gone by now), the receipt is booked.
        try {
          const po = await db.purchaseOrder.findUnique({ where: { id }, select: { destinationWarehouseId: true } })
          await receivePurchaseOrder(id, receiptLines(input, po?.destinationWarehouseId ?? id), undefined, receiptOptions(requestId))
        } catch (error) {
          console.error('[mobile-api] receipt catch-up failed', error instanceof Error ? error.name : typeof error)
        }
        return { requestId, warnings: [] }
      },
    },
  },
  async (_req, _ctx, { id }, input) => {
    // Checked here so that a role without it gets 403, not the action's refusal text.
    await requirePermission('purchasing.receive')
    const po = await db.purchaseOrder.findUnique({ where: { id }, select: { destinationWarehouseId: true } })
    if (!po) throw new MobileApiError(404, 'not_found', 'Purchase order not found.')
    if (!po.destinationWarehouseId) {
      throw new MobileApiError(422, 'refused', 'This purchase order has no destination warehouse. Set one in the IMS first.')
    }
    if ((await externalWmsWarehouseIds()).includes(po.destinationWarehouseId)) throw new MobileApiError(422, 'refused', EXTERNAL_WMS_PO_REFUSAL)
    const result = await receivePurchaseOrder(id, receiptLines(input, po.destinationWarehouseId), undefined, receiptOptions(input.requestId))
    if (!result.success) {
      if (result.code === 'conflict') throw requestIdConflict()
      throw refusedByAction(result.error)
    }
    return { requestId: input.requestId, warnings: result.warnings ?? [] }
  },
)
