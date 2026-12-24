import { z } from 'zod'
import { revalidatePath } from 'next/cache'
import { requirePermission } from '@/lib/auth/server'
import { assertRequestIdUnusedElsewhere } from '@/lib/mobile/committed'
import { isParcelLineSaved, setParcelLine, type ParcelLineInput } from '@/lib/mobile/parcel'
import { MobileApiError, mobileRoute } from '@/lib/mobile/route'

export const dynamic = 'force-dynamic'

type Params = { productId: string }

const schema = z.object({ requestId: z.uuid(), qty: z.number().min(0).max(10_000_000), expectedQty: z.number().min(0).max(10_000_000) })

/** PUT /parcel/lines/:productId: set the new total of one product in the parcel. The requestId is kept, so a repeat writes nothing. */
export const PUT = mobileRoute<Params, ParcelLineInput>(
  {
    write: {
      parse: (body, params) => {
        const input = schema.parse(body)
        if (!Number.isInteger(input.qty)) throw new MobileApiError(422, 'refused', 'The 3PL takes whole units only.')
        return { ...input, productId: params.productId }
      },
      committed: async (input) => {
        if (await isParcelLineSaved(input)) return { requestId: input.requestId, qty: String(input.qty) }
        await assertRequestIdUnusedElsewhere(input.requestId, 'parcel_line')
        return null
      },
    },
  },
  async (_req, ctx, _params, input) => {
    await requirePermission('stock_control.transfer')
    await setParcelLine(input, ctx.session.user.id)
    revalidatePath('/stock-control/transfers')
    return { requestId: input.requestId, qty: String(input.qty) }
  },
)
