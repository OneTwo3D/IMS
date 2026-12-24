import { revalidatePath } from 'next/cache'
import { z } from 'zod'
import { requirePermission } from '@/lib/auth/server'
import { toDecimal } from '@/lib/domain/math/decimal'
import { db } from '@/lib/db'
import { mobileRoute } from '@/lib/mobile/route'
import { findSupplierReturn, returnToSupplierFromScanner, type SupplierReturnInput } from '@/lib/mobile/supplier-returns'

export const dynamic = 'force-dynamic'

const bodySchema = z.object({
  requestId: z.uuid(),
  poLineId: z.string().min(1).max(64),
  warehouseId: z.string().min(1).max(64),
  // A return line keeps 4 decimals: a finer figure is refused, never rounded.
  qty: z.number().min(0.0001).max(10_000_000).refine((value) => toDecimal(value).decimalPlaces() <= 4),
  outcome: z.enum(['CREDIT', 'REPLACEMENT']),
  reasonId: z.string().min(1).max(64),
  // Plain text as typed; trimmed, and empty is none. What the database cannot keep is refused.
  note: z.string().trim().max(500).refine((value) => value.isWellFormed() && !value.includes('\u0000')).nullish()
    .transform((value) => value || null),
})

/** POST /supplier-returns: goods leave stock and go back to the supplier, so a PIN while the scanner asks for one. */
export const POST = mobileRoute<Record<string, never>, SupplierReturnInput>(
  {
    operator: true,
    write: {
      parse: (body) => bodySchema.parse(body),
      committed: async (input, _ctx, _params, { writesAllowed }) => findSupplierReturn(input, writesAllowed),
    },
  },
  async (_req, ctx, _params, input) => {
    await requirePermission('purchasing.receive')
    const answer = await returnToSupplierFromScanner(input, ctx.session.user.id)
    const line = await db.purchaseOrderLine.findUnique({ where: { id: input.poLineId }, select: { poId: true } })
    if (line) revalidatePath(`/purchase-orders/${line.poId}`)
    revalidatePath('/purchase-orders')
    revalidatePath('/inventory')
    return answer
  },
)
