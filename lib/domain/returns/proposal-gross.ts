/**
 * WHAT A PROPOSED CASE REFUND COMES TO WITH VAT, before it is requested. Each row and each discount part is given the tax
 * code the refund service will give it (the posted invoice's, else the order line's own, else the order's default) and
 * priced at that code's rate, so the figure is the one the request will store. The line nets are summed unrounded and rounded
 * once. Null when a code cannot be priced. Writes nothing.
 */
import type { Prisma } from '@/app/generated/prisma/client'
import { netRefundAsGross } from '@/lib/domain/accounting/payment-removal-reconciliation'
import { resolveSalesLineTaxType } from '@/lib/accounting/reverse-charge'
import { currencyMinorUnits, toDecimal } from '@/lib/domain/math/decimal'
import type { CaseRefundProposal } from '@/lib/domain/returns/case-refund'
import { countedStoreCredit, orderRefundTotals } from '@/lib/domain/sales/refund-remaining'
import { discountSplitEntryTaxType } from '@/lib/domain/sales/discount-tax-split'
import { postedAwareRateIndex, postedDiscountTaxType, postedHeaderDiscountTaxType, postedShippingTaxType, postedTaxTypeByLineId, readPostedInvoiceTaxCodes } from '@/lib/domain/sales/posted-invoice-tax-codes'
import { creditNoteLineTaxTypeResolver } from '@/lib/domain/sales/refund-posted-tax-identity'
import { readCaseRefundsGrossExact, readCaseRefundsPaidAtLeast, refundGrossForeign, refundGrossFromStoredRates } from '@/lib/domain/sales/shop-refund-tasks'
import { loadExportOrderZeroRate } from '@/lib/tax/export-order-zero-rate'

export async function readProposalGross(tx: Prisma.TransactionClient, proposal: CaseRefundProposal, reverseChargeSalesTaxType: string | null | undefined): Promise<string | null> {
  const order = await tx.salesOrder.findUniqueOrThrow({
    where: { id: proposal.orderId },
    select: {
      accountingInvoiceId: true, taxForeign: true, taxRateName: true, taxRatePercent: true, shippingAddress: true, billingAddress: true, euVatRegimeBasis: true,
      lines: { select: { id: true, productId: true, taxRateId: true, taxForeign: true, totalForeign: true, taxRate: { select: { accountingTaxType: true, reverseCharge: true } } } },
    },
  })
  const digits = currencyMinorUnits(proposal.currency)
  // Rounded cumulatively with the case refunds already on the order, as the request will be (shop-refund-tasks.ts).
  const rounded = async (own: ReturnType<typeof toDecimal>) => {
    const before = await readCaseRefundsGrossExact(tx, proposal.orderId)
    return before.plus(own).toDecimalPlaces(digits).minus(before.toDecimalPlaces(digits)).toFixed(digits)
  }
  // An order without VAT: the figure is the net.
  if (toDecimal(order.taxForeign).isZero()) return rounded(toDecimal(proposal.totalForeign))

  const orderDefaultTaxType = order.taxRateName
    ? (await tx.taxRate.findFirst({ where: { name: order.taxRateName, active: true }, select: { accountingTaxType: true } }))?.accountingTaxType ?? null
    : null
  const posted = await readPostedInvoiceTaxCodes(tx as never, proposal.orderId, order.accountingInvoiceId)
  const extras = (order.accountingInvoiceId ? null : (await loadExportOrderZeroRate(tx, order, {
    orderDefaultTaxType,
    lineTaxType: (line) => resolveSalesLineTaxType({ baseTaxType: line.taxRate?.accountingTaxType ?? orderDefaultTaxType, reverseCharge: line.taxRate?.reverseCharge, reverseChargeSalesTaxType }),
  }))?.accountingTaxType) ?? orderDefaultTaxType
  const shippingTaxType = postedShippingTaxType(posted) ?? extras
  const discountTaxType = postedHeaderDiscountTaxType(posted) ?? extras
  const codeOf = creditNoteLineTaxTypeResolver({
    orderLines: order.lines, reverseChargeSalesTaxType, orderDefaultTaxType, postedTaxTypeByLineId: postedTaxTypeByLineId(order.lines, posted),
    shippingTaxType, headerDiscountTaxType: discountTaxType,
  })
  const reverseCharged = new Map(order.lines.map((line) => [line.id, line.taxRate?.reverseCharge ?? null]))

  const lines = [
    ...proposal.rows.map((row) => ({
      totalForeign: row.amountForeign,
      accountingTaxType: codeOf({ lineId: row.salesOrderLineId, lineKind: row.kind === 'shipping' ? 'shipping' : 'sale' }),
      reverseCharge: row.salesOrderLineId ? reverseCharged.get(row.salesOrderLineId) ?? null : null,
    })),
    ...proposal.discountParts.map((part) => ({
      totalForeign: -part.foreign,
      accountingTaxType: part.entry
        ? postedDiscountTaxType(posted, part.entry) ?? discountSplitEntryTaxType(part.entry, { orderDefaultTaxType, reverseChargeSalesTaxType })
        : discountTaxType,
      reverseCharge: part.entry?.reverseCharge ?? null,
    })),
  ]
  const rates = postedAwareRateIndex(await tx.taxRate.findMany({ where: { usedFor: { not: 'PURCHASE' } }, select: { accountingTaxType: true, rate: true } }), posted)
  // Units cancelled for 0 carry no money and need no rate.
  const own = refundGrossForeign(lines.filter((line) => Number(line.totalForeign) !== 0), rates, proposal.currency, 8)
  return own ? rounded(own) : null
}

/**
 * THE REFUNDS OF AN ORDER TOGETHER NEVER PAY BACK MORE THAN THE CUSTOMER PAID, in money and counted store credit, VAT included. The limits of a refund are net figures, and
 * where an order's lines carry different rates, a net amount that fits can come to more money than was taken. Returns the sentence that
 * says so, or null. Every figure is a lower bound where it is not known, so a refund that is in order is never refused.
 */
export async function overpaidWithVat(tx: Prisma.TransactionClient, proposal: CaseRefundProposal, reverseChargeSalesTaxType: string | null | undefined): Promise<string | null> {
  // Where the VAT of this refund cannot be worked out, it pays back at least its net.
  const own = toDecimal(await readProposalGross(tx, proposal, reverseChargeSalesTaxType) ?? proposal.totalForeign)
  if (own.lte(0)) return null
  const order = await tx.salesOrder.findUniqueOrThrow({
    where: { id: proposal.orderId },
    select: {
      totalForeign: true, storeCreditForeign: true, storeCreditAssessment: true, taxForeign: true, shippingForeign: true, discountAmount: true,
      lines: { select: { totalForeign: true } },
      refunds: {
        where: { deletedAt: null, returnCaseId: null },
        select: {
          totalForeign: true, totalsBasis: true, paidGrossForeign: true, storefrontAmountForeign: true, statedGrossForeign: true,
          lines: { select: { totalForeign: true, reverseCharge: true, postedTaxRate: true, chargedTaxForeign: true, salesOrderLine: { select: { totalForeign: true, taxForeign: true } } } },
        },
      },
    },
  })
  const digits = currencyMinorUnits(proposal.currency)
  const noVat = toDecimal(order.taxForeign).isZero()
  const withCredit = countedStoreCredit(order).gt(0)
  const elsewhere = order.refunds.reduce((sum, refund) => {
    const recorded = (withCredit ? null : refund.paidGrossForeign) ?? refund.storefrontAmountForeign ?? refund.statedGrossForeign
    if (recorded !== null) return sum.plus(toDecimal(recorded))
    // Any other figure is gross already unless it says it is net; and an order without VAT has none to add.
    const net = toDecimal(refund.totalForeign)
    if (noVat || refund.totalsBasis !== 'NET') return sum.plus(net)
    // The stored rates, where they account for the whole refund; else the VAT stated on its lines, else that of the order lines.
    const covered = refund.lines.reduce((total, line) => total.plus(toDecimal(line.totalForeign)), toDecimal(0)).minus(net).abs().lte('0.01')
    const stored = covered ? refundGrossFromStoredRates(refund.lines, proposal.currency) : null
    const estimate = stored ?? netRefundAsGross({
      totalForeign: refund.totalForeign,
      lines: refund.lines.map((line) => (line.reverseCharge === true ? { ...line, chargedTaxForeign: null, postedTaxRate: null, salesOrderLine: null } : line)),
    })
    // Rounded down: an estimate must not add a rounding step of its own.
    return sum.plus(estimate.toDecimalPlaces(digits, 1))
  }, toDecimal(0))
  const cases = (await readCaseRefundsPaidAtLeast(tx, proposal.orderId, { recordedIsMoneyOnly: withCredit })).toDecimalPlaces(digits)
  const over = elsewhere.plus(cases).plus(own).minus(orderRefundTotals({ total: order.totalForeign, tax: order.taxForeign, storeCredit: countedStoreCredit(order) }).gross)
  // The order's total adds up VAT rounded line by line (and for shipping and the discount), the refund's is rounded once: half a minor
  // unit per such part is rounding, not money the customer never paid.
  const parts = [...order.lines.map((line) => line.totalForeign), order.shippingForeign, order.discountAmount].filter((value) => !toDecimal(value).isZero()).length
  const rounding = noVat ? 1 : Math.max(1, parts / 2)
  if (over.lte(toDecimal(rounding).div(10 ** digits))) return null
  return `With VAT this would pay back ${over.toFixed(digits)} more than the customer paid. Lower one of the amounts.`
}
