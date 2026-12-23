import type { Prisma } from '@/app/generated/prisma/client'
import { findOrdersByShopNumber, type ScannedOrder } from '@/lib/domain/sales/scanned-return-order'
import { MobileApiError } from '@/lib/mobile/route'

/** The order with this shop order number, or none. Refused when two orders share it: the scanner cannot say which one the parcel is from. */
export async function findOnlyOrderByShopNumber(client: Pick<Prisma.TransactionClient, 'salesOrder'>, number: string): Promise<ScannedOrder | null> {
  const orders = await findOrdersByShopNumber(client, number)
  if (orders.length > 1) {
    throw new MobileApiError(422, 'refused', `More than one order has the number ${number}. Book this return in the IMS.`)
  }
  return orders[0] ?? null
}
