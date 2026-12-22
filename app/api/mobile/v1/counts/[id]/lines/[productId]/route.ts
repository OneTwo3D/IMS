import { z } from 'zod'
import { revalidatePath } from 'next/cache'
import { requirePermission } from '@/lib/auth/server'
import { assertRequestIdUnusedElsewhere } from '@/lib/mobile/committed'
import { mobileRoute } from '@/lib/mobile/route'
import { findSavedLine, saveCountLine, type SaveLineInput } from '@/lib/mobile/stock-counts'

export const dynamic = 'force-dynamic'

type Params = { id: string; productId: string }

const schema = z.object({ requestId: z.uuid(), qty: z.number().min(0).max(10_000_000) })

/** PUT /counts/:id/lines/:productId: set one line's counted figure (it does not add). Books no stock. */
export const PUT = mobileRoute<Params, SaveLineInput>(
  {
    write: {
      parse: (body, params) => ({ ...schema.parse(body), countId: params.id, productId: params.productId }),
      committed: async (input) => {
        const saved = await findSavedLine(input)
        if (saved) return saved
        await assertRequestIdUnusedElsewhere(input.requestId, 'count_line')
        return null
      },
    },
  },
  async (_req, ctx, _params, input) => {
    await requirePermission('stock_control.adjust')
    const saved = await saveCountLine(input, ctx.session.user.id)
    revalidatePath('/stock-control/stock-counts')
    return saved
  },
)
