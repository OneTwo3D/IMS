/**
 * WHAT A RETURN CASE'S REFUND COMES TO WITH VAT, from the rates stored on its own lines when it was made: the one figure the
 * case page, the list, the customer text and a payment are compared on. A refund with a line whose rate was not stored, or
 * without lines, has no figure. One query for any number of refunds. Writes nothing.
 */
import type { Prisma } from '@/app/generated/prisma/client'
import type { Decimal } from '@/lib/domain/math/decimal'
import { readCaseRefundGross } from '@/lib/domain/sales/shop-refund-tasks'

export async function readRefundGrossFromLines(client: Prisma.TransactionClient, refundIds: readonly string[]): Promise<Map<string, Decimal>> {
  return readCaseRefundGross(client, refundIds)
}
