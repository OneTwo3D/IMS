import { z } from 'zod'
import { requirePermission } from '@/lib/auth/server'
import { assertRequestIdUnusedElsewhere } from '@/lib/mobile/committed'
import { findPlacedHold, placeHold, type PlaceHoldInput } from '@/lib/mobile/quarantine'
import { mobileRoute } from '@/lib/mobile/route'

export const dynamic = 'force-dynamic'

const schema = z.object({
  requestId: z.uuid(),
  productId: z.string().min(1).max(64),
  qty: z.number().min(0.0001).max(10_000_000),
  reason: z.string().trim().min(1).max(200),
})

/** POST /quarantine/holds: put a quantity on hold. */
export const POST = mobileRoute<Record<string, never>, PlaceHoldInput>(
  {
    write: {
      parse: (body) => schema.parse(body),
      committed: async (input) => {
        const hold = await findPlacedHold(input)
        if (hold) return { requestId: input.requestId, hold }
        await assertRequestIdUnusedElsewhere(input.requestId, 'hold')
        return null
      },
    },
  },
  async (_req, _ctx, _params, input) => {
    const session = await requirePermission('stock_control.adjust')
    return { requestId: input.requestId, hold: await placeHold(input, session.user.id) }
  },
)
