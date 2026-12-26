/**
 * WHAT A REFUND COMES TO WITH VAT, from the tax codes its own lines carry: the figure the "refund in the shop" task asks a
 * person to pay, and the one a payment is compared with (shop-refund-tasks.ts). A refund with a line whose VAT cannot be
 * priced, or without lines, has no figure. Two queries for any number of refunds. Writes nothing.
 */
import type { Prisma } from '@/app/generated/prisma/client'
import type { Decimal } from '@/lib/domain/math/decimal'
import { postedAwareRateIndex, type PostedInvoiceTaxCodes } from '@/lib/domain/sales/posted-invoice-tax-codes'
import { refundGrossForeign } from '@/lib/domain/sales/shop-refund-tasks'

export async function readRefundGrossFromLines(
  client: Prisma.TransactionClient,
  refundIds: readonly string[],
  postedCodes: PostedInvoiceTaxCodes | null = null,
): Promise<Map<string, Decimal>> {
  const gross = new Map<string, Decimal>()
  if (refundIds.length === 0) return gross
  const refunds = await client.salesOrderRefund.findMany({
    where: { id: { in: [...refundIds] } },
    select: { id: true, order: { select: { currency: true } }, lines: { select: { totalForeign: true, accountingTaxType: true, reverseCharge: true } } },
  })
  const rates = postedAwareRateIndex(await client.taxRate.findMany({ where: { usedFor: { not: 'PURCHASE' } }, select: { accountingTaxType: true, rate: true } }), postedCodes)
  for (const refund of refunds) {
    const figure = refund.lines.length === 0 ? null : refundGrossForeign(refund.lines, rates, refund.order.currency)
    if (figure !== null) gross.set(refund.id, figure)
  }
  return gross
}
