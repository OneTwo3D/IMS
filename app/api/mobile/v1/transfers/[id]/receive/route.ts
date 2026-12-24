import { revalidatePath } from 'next/cache'
import { z } from 'zod'
import { requirePermission } from '@/lib/auth/server'
import { toDecimal } from '@/lib/domain/math/decimal'
import { mobileRoute } from '@/lib/mobile/route'
import { findTransferReceipt, receiveTransferFromScanner, type TransferReceiptInput } from '@/lib/mobile/transfers'

export const dynamic = 'force-dynamic'

const bodySchema = z.object({
  requestId: z.uuid(),
  lines: z.array(z.object({
    lineId: z.string().min(1).max(64),
    // A transfer line keeps 4 decimals: a finer figure is refused, never rounded.
    qty: z.number().min(0.0001).max(10_000_000).refine((value) => toDecimal(value).decimalPlaces() <= 4),
  })).min(1).max(200)
    .refine((lines) => new Set(lines.map((line) => line.lineId)).size === lines.length),
})

function revalidateStockPages() {
  revalidatePath('/stock-control/transfers')
  revalidatePath('/inventory')
}

/** POST /transfers/:id/receive: book what arrived into the transfer's own destination. Stock only changes place, so no PIN. */
export const POST = mobileRoute<{ id: string }, TransferReceiptInput>(
  {
    write: {
      maxBytes: 32_768,
      parse: (body) => bodySchema.parse(body),
      committed: async (input, _ctx, { id }, { writesAllowed }) => findTransferReceipt(id, input, writesAllowed),
    },
  },
  async (_req, ctx, { id }, input) => {
    await requirePermission('stock_control.transfer')
    const answer = await receiveTransferFromScanner(id, input, ctx.session.user.id)
    revalidateStockPages()
    return answer
  },
)
