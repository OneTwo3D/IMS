import { requirePermission } from '@/lib/auth/server'
import { db } from '@/lib/db'
import { loadReturnQuantities, shopOrderNumber, shopOrderNumberFromRma } from '@/lib/domain/sales/scanned-return-order'
import type { ReturnOrder } from '@/lib/mobile/dto'
import { findOnlyOrderByShopNumber } from '@/lib/mobile/return-order'
import { MobileApiError, mobileRoute } from '@/lib/mobile/route'

export const dynamic = 'force-dynamic'

/** GET /returns/order?rma=: the order behind an RMA and what of it can come back. No name, address or price. */
export const GET = mobileRoute({}, async (req): Promise<ReturnOrder> => {
  await requirePermission('purchasing.receive')
  const rma = new URL(req.url).searchParams.get('rma') ?? ''
  const number = shopOrderNumberFromRma(rma)
  if (!number || rma.length > 60) throw new MobileApiError(400, 'invalid', 'Give the RMA or order number.')
  return db.$transaction(async (tx) => {
    const order = await findOnlyOrderByShopNumber(tx, number)
    if (!order) throw new MobileApiError(404, 'not_found', `No order ${number}.`)
    const quantities = await loadReturnQuantities(tx, order)
    const shippedIds = [...quantities].filter(([, entry]) => entry.shipped.gt(0)).map(([productId]) => productId)
    if (shippedIds.length === 0) {
      throw new MobileApiError(422, 'refused', `Order ${shopOrderNumber(order)} has not shipped anything, so nothing can come back from it.`)
    }
    const products = await tx.product.findMany({
      where: { id: { in: shippedIds } },
      select: { id: true, sku: true, name: true, barcode: true, imageUrl: true },
      orderBy: [{ sku: 'asc' }, { id: 'asc' }],
    })
    return {
      orderId: order.id,
      orderNumber: shopOrderNumber(order),
      orderedAt: order.createdAt.toISOString(),
      status: order.status,
      lines: products.map((product) => {
        const entry = quantities.get(product.id)!
        return {
          productId: product.id,
          sku: product.sku,
          name: product.name,
          barcode: product.barcode,
          imageUrl: product.imageUrl,
          shipped: entry.shipped.toString(),
          returned: entry.returned.toString(),
          restockedByRefund: entry.restockedByRefund.toString(),
        }
      }),
      refunded: order.refundStatus !== 'NONE',
    }
  })
})
