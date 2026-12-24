import { revalidatePath } from 'next/cache'
import { z } from 'zod'
import { requirePermission } from '@/lib/auth/server'
import { db } from '@/lib/db'
import { toDecimal } from '@/lib/domain/math/decimal'
import { PO_SHORT_NOTE_MAX_LENGTH } from '@/lib/domain/purchasing/po-line-short-note'
import { SHORT_RESOLUTIONS } from '@/lib/mobile/dto'
import { MobileApiError, mobileRoute } from '@/lib/mobile/route'
import { findShortNote, saveComingLater, type ShortNoteInput } from '@/lib/mobile/short-lines'

export const dynamic = 'force-dynamic'

const bodySchema = z.object({
  requestId: z.uuid(),
  // A line keeps 4 decimals: a finer figure is refused, never rounded.
  qty: z.number().min(0.0001).max(10_000_000).refine((value) => toDecimal(value).decimalPlaces() <= 4),
  resolution: z.enum(SHORT_RESOLUTIONS),
  // Plain text the database can hold as sent, so that a repeat compares equal: no NUL, no lone surrogate.
  note: z.string().trim().max(PO_SHORT_NOTE_MAX_LENGTH).refine((value) => !/[\u0000\p{Surrogate}]/u.test(value)).nullish(),
}).transform((body): ShortNoteInput => ({ ...body, note: body.note || null }))

/** POST /pos/lines/:poLineId/short: note the short quantity as coming later. It books nothing, so no PIN. */
export const POST = mobileRoute<{ poLineId: string }, ShortNoteInput>(
  {
    write: {
      parse: (body) => bodySchema.parse(body),
      committed: async (input, _ctx, { poLineId }) => findShortNote(poLineId, input),
    },
  },
  async (_req, ctx, { poLineId }, input) => {
    await requirePermission('purchasing.receive')
    if (input.resolution !== 'COMING_LATER') {
      throw new MobileApiError(422, 'refused', 'Only "coming later" can be chosen here. Closing a quantity is not available yet.')
    }
    const answer = await saveComingLater(poLineId, input, ctx.session.user.id)
    const line = await db.purchaseOrderLine.findUnique({ where: { id: poLineId }, select: { poId: true } })
    if (line) revalidatePath(`/purchase-orders/${line.poId}`)
    return answer
  },
)
