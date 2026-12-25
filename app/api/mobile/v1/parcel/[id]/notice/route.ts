import { z } from 'zod'
import { requirePermission } from '@/lib/auth/server'
import { findScannerParcel, noticeState, sendNotice } from '@/lib/mobile/parcel'
import { MobileApiError, mobileRoute } from '@/lib/mobile/route'

export const dynamic = 'force-dynamic'

type Params = { id: string }
type Input = { requestId: string; id: string }

const schema = z.object({ requestId: z.uuid() })

/** POST /parcel/:id/notice: try the missing goods-in notice again. A confirmed one is answered without sending anything. */
export const POST = mobileRoute<Params, Input>(
  {
    write: {
      parse: (body, params) => ({ ...schema.parse(body), id: params.id }),
      committed: async (input) => {
        const parcel = await findScannerParcel(input.id)
        if (!parcel) return null
        const state = await noticeState(parcel.id)
        return state.notice === 'SENT' ? { requestId: input.requestId, ...state } : null
      },
    },
  },
  async (_req, _ctx, _params, input) => {
    await requirePermission('stock_control.transfer')
    const parcel = await findScannerParcel(input.id)
    if (!parcel) throw new MobileApiError(404, 'not_found', 'Parcel not found.')
    if (parcel.status === 'DRAFT') return { requestId: input.requestId, notice: 'MISSING', message: 'This parcel has not been sent yet.' }
    return { requestId: input.requestId, ...await sendNotice(parcel.id) }
  },
)
