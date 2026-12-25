import { z } from 'zod'
import { requirePermission } from '@/lib/auth/server'
import { assertRequestIdUnusedElsewhere } from '@/lib/mobile/committed'
import { dispatchParcel, findDispatchAnswer, type ParcelDispatchInput } from '@/lib/mobile/parcel'
import { mobileRoute } from '@/lib/mobile/route'

export const dynamic = 'force-dynamic'

const text = (max: number) => z.string().trim().max(max).nullish().transform((value) => value || null)

const schema = z.object({
  requestId: z.uuid(),
  parcelId: z.string().min(1).max(64),
  lines: z.array(z.object({ productId: z.string().min(1).max(64), qty: z.number().positive().max(10_000_000) })).min(1).max(1000),
  carrier: text(60),
  trackingNumber: text(100),
})

/** POST /parcel/dispatch: send the parcel the operator was shown, then ask the 3PL connector for its goods-in notice. */
export const POST = mobileRoute<Record<string, never>, ParcelDispatchInput>(
  {
    write: {
      maxBytes: 131_072,
      parse: (body) => schema.parse(body),
      committed: async (input, _ctx, _params, gate) => {
        const answer = await findDispatchAnswer(input, gate.writesAllowed)
        if (answer) return answer
        await assertRequestIdUnusedElsewhere(input.requestId, 'parcel')
        return null
      },
    },
  },
  async (_req, ctx, _params, input) => {
    await requirePermission('stock_control.transfer')
    return dispatchParcel(input, ctx.session.user.id)
  },
)
