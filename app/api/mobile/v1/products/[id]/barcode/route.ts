import { z } from 'zod'
import { setProductBarcode } from '@/app/actions/product-barcode'
import { db } from '@/lib/db'
import { gtinCheck, normaliseScan } from '@/lib/products/scan-code'
import { MobileApiError, mobileRoute } from '@/lib/mobile/route'

export const dynamic = 'force-dynamic'

const bodySchema = z.object({
  barcode: z.string().min(1).max(100),
  moveFromProductId: z.string().min(1).max(64).optional(),
  requestId: z.uuid().optional(),
})

export const PUT = mobileRoute<{ id: string }, z.infer<typeof bodySchema>>(
  {
    operator: true,
    write: {
      parse: (body) => bodySchema.parse(body),
      // The product already carries this barcode: the request (or one like it) is done.
      committed: async ({ barcode, requestId }, _ctx, { id }) => {
        const code = normaliseScan(barcode)
        const product = await db.product.findUnique({ where: { id }, select: { barcode: true } })
        if (!code || product?.barcode !== code) return null
        return {
          ...(requestId ? { requestId } : {}),
          barcode: code,
          ...(gtinCheck(code) === 'invalid' ? { warning: `The check digit of ${code} is wrong. Saved anyway; check the label.` } : {}),
        }
      },
    },
  },
  async (_req, _ctx, { id }, { barcode, moveFromProductId, requestId }) => {
    if (!(await db.product.findUnique({ where: { id }, select: { id: true } }))) {
      throw new MobileApiError(404, 'not_found', 'Product not found.')
    }
    const result = await setProductBarcode({ productId: id, barcode, moveFromProductId })
    if (!result.ok) {
      if (result.code === 'conflict') throw new MobileApiError(409, 'conflict', result.message, { owner: result.owner })
      throw new MobileApiError(422, 'refused', result.message)
    }
    return { ...(requestId ? { requestId } : {}), barcode: result.barcode, ...(result.warning ? { warning: result.warning } : {}) }
  },
)
