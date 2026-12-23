import { revalidatePath } from 'next/cache'
import { z } from 'zod'
import { requirePermission } from '@/lib/auth/server'
import { db } from '@/lib/db'
import { bookScannedReturn, ScannedReturnExistsError } from '@/lib/domain/inventory/scanned-return-booking'
import { RequestIdClaimedError } from '@/lib/domain/inventory/request-claim'
import { getScannedReturnSetup } from '@/lib/domain/inventory/scanned-return-setup'
import { SCANNED_RETURN_CONNECTOR, scannedReturnIdPrefix, scannedReturnLineKey } from '@/lib/domain/inventory/scanned-return-source'
import { toDecimal, type Decimal } from '@/lib/domain/math/decimal'
import { SCANNED_ORDER_SELECT, shopOrderNumber, shopOrderNumberFromRma } from '@/lib/domain/sales/scanned-return-order'
import { assertRequestIdUnusedElsewhere, requestIdConflict } from '@/lib/mobile/committed'
import { MobileApiError, mobileRoute } from '@/lib/mobile/route'

export const dynamic = 'force-dynamic'

/** The returns inbox stores a quantity as Decimal(12, 4). */
const MAX_LINE_QTY = 10_000_000

type Line = { productId: string; qty: number; reasonId: string }

/** A product may come in several lines, one per reason; lines with the same product AND reason are one. */
function mergeSameReason(lines: Line[]): Line[] {
  const merged = new Map<string, Line>()
  for (const line of lines) {
    const key = scannedReturnLineKey(line.productId, line.reasonId)
    const known = merged.get(key)
    merged.set(key, known ? { ...known, qty: toDecimal(known.qty).add(toDecimal(line.qty)).toNumber() } : line)
  }
  return [...merged.values()]
}

const bodySchema = z.object({
  requestId: z.uuid(),
  orderId: z.string().min(1).max(64),
  rma: z.string().min(1).max(60),
  lines: z.array(z.object({
    productId: z.string().min(1).max(64),
    // The returns inbox keeps 4 decimals.
    qty: z.number().min(0.0001).max(MAX_LINE_QTY).refine((value) => toDecimal(value).decimalPlaces() <= 4),
    reasonId: z.string().min(1).max(64),
  })).min(1).max(100).transform(mergeSameReason)
    // Checked again: lines merged into one must still fit the column.
    .refine((lines) => lines.every((line) => line.qty <= MAX_LINE_QTY)),
  confirmExtra: z.boolean().optional(),
})

type Input = z.infer<typeof bodySchema>

/** One line per product, whatever reasons it came back for. */
function answer(input: Input) {
  const totals = new Map<string, Decimal>()
  for (const line of input.lines) totals.set(line.productId, (totals.get(line.productId) ?? toDecimal(0)).add(toDecimal(line.qty)))
  return { requestId: input.requestId, lines: [...totals].map(([productId, qty]) => ({ productId, qty: qty.toString() })) }
}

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
    // Confirming extra units adds stock that was never on the order, so it is guarded like a stock change; an ordinary return needs no PIN.
    operator: (input) => input.confirmExtra === true,
    write: {
      maxBytes: 32_768,
      parse: (body) => bodySchema.parse(body),
      committed: async (input, _ctx, _params, { writesAllowed }) => {
        const rows = await db.wmsReturnsInbox.findMany({
          where: { connector: SCANNED_RETURN_CONNECTOR, externalReturnId: { startsWith: scannedReturnIdPrefix(input.requestId) } },
          select: { externalReturnId: true, orderId: true, qty: true, reference: true },
        })
        if (rows.length === 0) {
          await assertRequestIdUnusedElsewhere(input.requestId, 'return')
          return null
        }
        // Per product and reason (both are in the external id, which an erasure keeps), whatever order the lines come in.
        const byId = new Map(rows.map((row) => [row.externalReturnId, row]))
        const same = rows.length === input.lines.length && input.lines.every((line) => {
          const row = byId.get(`${scannedReturnIdPrefix(input.requestId)}${scannedReturnLineKey(line.productId, line.reasonId)}`)
          if (!row?.qty || !toDecimal(row.qty).eq(toDecimal(line.qty))) return false
          if (row.orderId !== null && row.orderId !== input.orderId) return false
          return row.reference === input.rma
        })
        if (!same) throw requestIdConflict()
        if (writesAllowed) await pushStock(input.lines.map((line) => line.productId))
        return answer(input)
      },
    },
  },
  async (_req, ctx, _params, input) => {
    await requirePermission('purchasing.receive')
    if (input.confirmExtra) await requirePermission('stock_control.adjust')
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
