import { z } from 'zod'
import { revalidatePath } from 'next/cache'
import { requirePermission } from '@/lib/auth/server'
import { assertRequestIdUnusedElsewhere } from '@/lib/mobile/committed'
import { mobileRoute } from '@/lib/mobile/route'
import { findStartedCount, loadCountOverview, startCount, type StartCountInput } from '@/lib/mobile/stock-counts'

export const dynamic = 'force-dynamic'

/** GET /counts: the warehouses that can be counted here, their open counts and the rolling count size. */
export const GET = mobileRoute({}, async () => {
  await requirePermission('stock_control.adjust')
  return loadCountOverview()
})

const schema = z.object({
  requestId: z.uuid(),
  warehouseId: z.string().min(1).max(64),
  kind: z.enum(['ROLLING', 'WHOLE', 'CHOSEN']),
})

/** POST /counts: start a count. */
export const POST = mobileRoute<Record<string, never>, StartCountInput>(
  {
    write: {
      parse: (body) => schema.parse(body),
      committed: async (input) => {
        const count = await findStartedCount(input)
        if (count) return { requestId: input.requestId, count }
        await assertRequestIdUnusedElsewhere(input.requestId, 'count')
        return null
      },
    },
  },
  async (_req, _ctx, _params, input) => {
    await requirePermission('stock_control.adjust')
    const count = await startCount(input)
    revalidatePath('/stock-control/stock-counts')
    return { requestId: input.requestId, count }
  },
)
