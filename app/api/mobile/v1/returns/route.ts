import { revalidatePath } from 'next/cache'
import { z } from 'zod'
import { requirePermission } from '@/lib/auth/server'
import { db } from '@/lib/db'
import { bookScannedReturn, ScannedReturnExistsError } from '@/lib/domain/inventory/scanned-return-booking'
import { RequestIdClaimedError } from '@/lib/domain/inventory/request-claim'
import { getScannedReturnSetup } from '@/lib/domain/inventory/scanned-return-setup'
import { SCANNED_RETURN_CONNECTOR, scannedReturnIdPrefix } from '@/lib/domain/inventory/scanned-return-source'
import { toDecimal } from '@/lib/domain/math/decimal'
import { SCANNED_ORDER_SELECT, shopOrderNumber, shopOrderNumberFromRma } from '@/lib/domain/sales/scanned-return-order'
import { assertRequestIdUnusedElsewhere, requestIdConflict } from '@/lib/mobile/committed'
import { MobileApiError, mobileRoute } from '@/lib/mobile/route'

export const dynamic = 'force-dynamic'

const bodySchema = z.object({
  requestId: z.uuid(),
  orderId: z.string().min(1).max(64),
  rma: z.string().min(1).max(60),
  lines: z.array(z.object({
    productId: z.string().min(1).max(64),
    // The returns inbox keeps 4 decimals.
    qty: z.number().min(0.0001).max(10_000_000).refine((value) => toDecimal(value).decimalPlaces() <= 4),
    reasonId: z.string().min(1).max(64),
  })).min(1).max(100),
  confirmExtra: z.boolean().optional(),
})

type Input = z.infer<typeof bodySchema>

const answer = (input: Input) => ({
  requestId: input.requestId,
  lines: input.lines.map((line) => ({ productId: line.productId, qty: toDecimal(line.qty).toString() })),
})

/** The store's stock figures catch up after a booking; a failure here never turns a booked return into an error. */
async function pushStock(productIds: string[]) {
  try {
    const { enqueueStockSync } = await import('@/lib/shopping')
    await enqueueStockSync([...new Set(productIds)], 'IMS_CHANGE')
  } catch (error) {
    console.error('[mobile-api] return stock sync failed', error instanceof Error ? error.name : typeof error)
  }
}

/** POST /returns: book what came back on an order into goods-in. No refund is made and no customer is told. */
export const POST = mobileRoute<Record<string, never>, Input>(
  {
    write: {
      maxBytes: 32_768,
      parse: (body) => bodySchema.parse(body),
      committed: async (input, _ctx, _params, { writesAllowed }) => {
        const rows = await db.wmsReturnsInbox.findMany({
          where: { connector: SCANNED_RETURN_CONNECTOR, externalReturnId: { startsWith: scannedReturnIdPrefix(input.requestId) } },
          select: { orderId: true, productId: true, qty: true, reference: true, rawPayload: true },
        })
        if (rows.length === 0) {
          await assertRequestIdUnusedElsewhere(input.requestId, 'return')
          return null
        }
        const byProduct = new Map(rows.map((row) => [row.productId, row]))
        const same = rows.length === input.lines.length && input.lines.every((line) => {
          const row = byProduct.get(line.productId)
          if (!row?.qty || !toDecimal(row.qty).eq(toDecimal(line.qty))) return false
          if (row.orderId !== null && row.orderId !== input.orderId) return false
          if (row.reference !== input.rma) return false
          // Absent once an erasure has cleared the row.
          const reasonId = (row.rawPayload as { reasonId?: unknown } | null)?.reasonId
          return reasonId === undefined || reasonId === line.reasonId
        })
        if (!same) throw requestIdConflict()
        if (writesAllowed) await pushStock(input.lines.map((line) => line.productId))
        return answer(input)
      },
    },
  },
  async (_req, ctx, _params, input) => {
    await requirePermission('purchasing.receive')
    if (new Set(input.lines.map((line) => line.productId)).size !== input.lines.length) {
      // Refused rather than merged: two lines of one product may carry two reasons, and one booking has one.
      throw new MobileApiError(422, 'refused', 'A product is listed twice. Put all its units on one line.')
    }
    const setup = await getScannedReturnSetup()
    if (!setup.ok) throw new MobileApiError(422, 'refused', setup.message)
    const order = await db.salesOrder.findUnique({ where: { id: input.orderId }, select: SCANNED_ORDER_SELECT })
    if (!order) throw new MobileApiError(404, 'not_found', 'Order not found.')
    if (shopOrderNumberFromRma(input.rma).toLowerCase() !== shopOrderNumber(order).toLowerCase()) {
      throw new MobileApiError(422, 'refused', `${input.rma} is not the number of order ${shopOrderNumber(order)}. Look the order up again.`)
    }
    try {
      const result = await bookScannedReturn({
        requestId: input.requestId,
        orderId: order.id,
        rma: input.rma,
        lines: input.lines,
        confirmExtra: input.confirmExtra === true,
        warehouse: setup.warehouse,
        adjustmentReasonId: setup.adjustmentReasonId,
        userId: ctx.session.user.id,
      })
      if (!result.ok) throw new MobileApiError(result.code === 'not_found' ? 404 : 422, result.code, result.message)
    } catch (error) {
      // Both lead mobileRoute to ask `committed` again, which replays this request's own booking or answers 409.
      if (error instanceof RequestIdClaimedError || error instanceof ScannedReturnExistsError) throw requestIdConflict()
      throw error
    }
    await pushStock(input.lines.map((line) => line.productId))
    revalidatePath('/sync')
    return answer(input)
  },
)
