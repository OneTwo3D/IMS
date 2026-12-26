import { revalidatePath } from 'next/cache'
import { z } from 'zod'
import { requirePermission } from '@/lib/auth/server'
import { db } from '@/lib/db'
import { toDecimal } from '@/lib/domain/math/decimal'
import { PO_SHORT_NOTE_MAX_LENGTH } from '@/lib/domain/purchasing/po-line-short-note'
import { SHORT_RESOLUTIONS } from '@/lib/mobile/dto'
import { mobileRoute } from '@/lib/mobile/route'
import { closeFromScanner, findShortRequest, saveComingLater, type ShortNoteInput } from '@/lib/mobile/short-lines'

export const dynamic = 'force-dynamic'

const bodySchema = z.object({
  requestId: z.uuid(),
  // A line keeps 4 decimals: a finer figure is refused, never rounded.
  qty: z.number().min(0.0001).max(10_000_000).refine((value) => toDecimal(value).decimalPlaces() <= 4),
  resolution: z.enum(SHORT_RESOLUTIONS),
  // Plain text the database can hold as sent, so that a repeat compares equal: no NUL, no lone surrogate.
  note: z.string().trim().max(PO_SHORT_NOTE_MAX_LENGTH).refine((value) => !/[\u0000\p{Surrogate}]/u.test(value)).nullish(),
}).transform((body): ShortNoteInput => ({ ...body, note: body.note || null }))

/**
 * POST /pos/lines/:poLineId/short: what happens to the units of a line that are short. "Coming later" is a note and books nothing, so no
 * PIN. A supplier refund and a write-off close the units: they need a PIN sign-in, and the person must hold both purchasing.receive and
 * purchasing.create. A scanner that asks for no PIN acts as Warehouse, so it can close nothing.
 */
export const POST = mobileRoute<{ poLineId: string }, ShortNoteInput>(
  {
    operator: (input) => input.resolution !== 'COMING_LATER',
    write: {
      parse: (body) => bodySchema.parse(body),
      committed: async (input, _ctx, { poLineId }) => findShortRequest(poLineId, input),
    },
  },
  async (_req, ctx, { poLineId }, input) => {
    await requirePermission('purchasing.receive')
    const { resolution } = input
    if (resolution !== 'COMING_LATER') {
      await requirePermission('purchasing.create')
      const { poId, answer } = await closeFromScanner(poLineId, { ...input, resolution }, ctx.session.user.id)
      revalidatePath('/purchase-orders')
      revalidatePath(`/purchase-orders/${poId}`)
      return answer
    }
    const answer = await saveComingLater(poLineId, input, ctx.session.user.id)
    const line = await db.purchaseOrderLine.findUnique({ where: { id: poLineId }, select: { poId: true } })
    if (line) revalidatePath(`/purchase-orders/${line.poId}`)
    return answer
  },
)
