/**
 * WHAT A PROPOSED CASE REFUND COMES TO WITH VAT, before it is requested. Each row and each discount part is given the tax
 * code the refund service will give it (the posted invoice's, else the order line's own, else the order's default) and
 * priced at that code's rate, so the figure is the one the request will store. The line nets are summed unrounded and rounded
 * once; a refund that takes the last of the order comes to what is left of its total (`closedCaseGross`). Null when a code cannot be priced.
 * Writes nothing.
 */
import type { Prisma } from '@/app/generated/prisma/client'
import { netRefundAsGross } from '@/lib/domain/accounting/payment-removal-reconciliation'
import { resolveSalesLineTaxType } from '@/lib/accounting/reverse-charge'
import { currencyMinorUnits, toDecimal } from '@/lib/domain/math/decimal'
import type { CaseRefundProposal } from '@/lib/domain/returns/case-refund'
import { countedStoreCredit, grossRoundingShortfall, NET_SHORTFALL_ORDER_SELECT, orderRefundTotals } from '@/lib/domain/sales/refund-remaining'
import { resolveRefundScheme } from '@/lib/domain/sales/refund-scheme-posting'
import { refundAllowancePart, refundRoundingAllowance } from '@/lib/domain/sales/refund-target-balances'
import { discountSplitEntryTaxType } from '@/lib/domain/sales/discount-tax-split'
import { postedAwareRateIndex, postedDiscountTaxType, postedHeaderDiscountTaxType, postedShippingTaxType, postedTaxTypeByLineId, readPostedInvoiceTaxCodes } from '@/lib/domain/sales/posted-invoice-tax-codes'
import { creditNoteLineTaxTypeResolver } from '@/lib/domain/sales/refund-posted-tax-identity'
import { closedCaseGross, readCaseRefundsGrossExact, readCaseRefundsPaidAtLeast, readStandingRefunds, refundGrossForeign, refundGrossFromStoredRates } from '@/lib/domain/sales/shop-refund-tasks'
import { loadExportOrderZeroRate } from '@/lib/tax/export-order-zero-rate'

export async function readProposalGross(
  tx: Prisma.TransactionClient, proposal: CaseRefundProposal, reverseChargeSalesTaxType: string | null | undefined,
  options: {
    /** Whether refunds are written under the EU scheme (`euVatSchemeSnapshotOn`): a scheme refund states its own figure and takes nothing up. */
    euVatScheme?: boolean
    /** False: the figure of the refund's own lines, also where it takes the last of the order. For cutting a refund in two. */
    takeUpRest?: boolean
  } = {},
): Promise<string | null> {
  const order = await tx.salesOrder.findUniqueOrThrow({
    where: { id: proposal.orderId },
    select: {
      ...NET_SHORTFALL_ORDER_SELECT, fxRateToBase: true, accountingInvoiceId: true, taxRateName: true, shippingAddress: true, billingAddress: true, euVatRegimeBasis: true,
      lines: { select: { id: true, productId: true, taxRateId: true, taxForeign: true, totalForeign: true, taxRate: { select: { accountingTaxType: true, reverseCharge: true } } } },
    },
  })
  const digits = currencyMinorUnits(proposal.currency)
  // Rounded cumulatively with the case refunds already on the order, as the request will be (shop-refund-tasks.ts).
  /** `lines`: the refund's lines as the writer will make them, with their rates. */
  const rounded = async (own: ReturnType<typeof toDecimal>, lines: ReadonlyArray<{ net: number; rate: number }>) => {
    const before = await readCaseRefundsGrossExact(tx, proposal.orderId)
    const cumulative = before.plus(own).toDecimalPlaces(digits).minus(before.toDecimalPlaces(digits))
    if (options.takeUpRest === false || (await resolveRefundScheme(tx, proposal.orderId, options.euVatScheme === true)).treated) return cumulative.toFixed(digits)
    return closedCaseGross(order, await readStandingRefunds(tx, proposal.orderId), { net: proposal.totalForeign, gross: cumulative, lines }).toFixed(digits)
  }
  // An order without VAT: the figure is the net.
  if (toDecimal(order.taxForeign).isZero()) {
    const nets = [...proposal.rows.map((row) => row.amountForeign), ...proposal.discountParts.map((part) => -part.foreign)]
    return rounded(toDecimal(proposal.totalForeign), nets.map((net) => ({ net, rate: 0 })))
  }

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
  if (!own) return null
  const rated = lines.map((line) => {
    const net = Number(line.totalForeign)
    // The rate of the line's code, as the figure above priced it.
    return { net, rate: net === 0 ? 0 : refundGrossForeign([{ ...line, totalForeign: 1 }], rates, proposal.currency, 8)!.toNumber() - 1 }
  })
  return rounded(own, rated)
}

/**
 * THE REFUNDS OF AN ORDER TOGETHER NEVER PAY BACK MORE THAN THE CUSTOMER PAID, in money and counted store credit, VAT included. The limits of a refund are net figures, and
 * where an order's lines carry different rates, a net amount that fits can come to more money than was taken. Returns the sentence that
 * says so, or null. Every figure is a lower bound where it is not known, so a refund that is in order is never refused.
 */
export async function overpaidWithVat(
  tx: Prisma.TransactionClient, proposal: CaseRefundProposal, reverseChargeSalesTaxType: string | null | undefined, options: { euVatScheme?: boolean } = {},
): Promise<string | null> {
  // Where the VAT of this refund cannot be worked out, it pays back at least its net.
  const own = toDecimal(await readProposalGross(tx, proposal, reverseChargeSalesTaxType, options) ?? proposal.totalForeign)
  if (own.lte(0)) return null
  const order = await tx.salesOrder.findUniqueOrThrow({
    where: { id: proposal.orderId },
    select: {
      ...NET_SHORTFALL_ORDER_SELECT,
      lines: { select: { id: true, totalForeign: true, taxForeign: true } },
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
  // The order's total adds up VAT rounded part by part: what that can make is not money the customer never paid. The writer's own allowance
  // (`refundRoundingAllowance`) over the parts refunded so far and now; an order without VAT has no VAT to round.
  const allowance = noVat ? toDecimal(1).div(10 ** digits)
    : toDecimal(refundRoundingAllowance(await partRates(tx, proposal, order), digits)).plus(grossRoundingShortfall(order))
  if (over.lte(allowance.plus('0.000001'))) return null
  return `With VAT this would pay back ${over.toFixed(digits)} more than the customer paid. Lower one of the amounts.`
}

/** The distinct parts of an order refunded so far and by this proposal, each with its VAT rate. */
async function partRates(
  tx: Prisma.TransactionClient,
  proposal: CaseRefundProposal,
  order: { taxRatePercent: unknown; lines: ReadonlyArray<{ id: string; totalForeign: unknown; taxForeign: unknown }> },
): Promise<Iterable<number>> {
  const orderRate = toDecimal((order.taxRatePercent ?? 0) as never).toNumber()
  const lineRates = new Map(order.lines.map((line) => {
    const net = toDecimal(line.totalForeign as never).toNumber()
    return [line.id, net > 0 ? toDecimal(line.taxForeign as never).toNumber() / net : orderRate]
  }))
  const parts = new Map<string, number>()
  const add = (lineId: string | null, kind: string | null, rate: number) => {
    const part = refundAllowancePart(lineId, kind, rate)
    parts.set(part, Math.max(rate, parts.get(part) ?? 0))
  }
  const prior = await tx.salesOrderRefundLine.findMany({
    where: { refund: { orderId: proposal.orderId, deletedAt: null } },
    select: { salesOrderLineId: true, lineKind: true, totalForeign: true, reverseCharge: true, postedTaxRate: true },
  })
  for (const line of prior) {
    if (toDecimal(line.totalForeign).isZero()) continue
    add(line.salesOrderLineId, line.lineKind, line.reverseCharge === true ? 0 : line.postedTaxRate === null ? orderRate : toDecimal(line.postedTaxRate).toNumber())
  }
  for (const row of proposal.rows) {
    if (row.amountForeign === 0) continue
    add(row.salesOrderLineId, row.kind === 'shipping' ? 'shipping' : 'sale', (row.salesOrderLineId ? lineRates.get(row.salesOrderLineId) : undefined) ?? orderRate)
  }
  if (proposal.discountParts.length > 0) add(null, 'discount', orderRate)
  return parts.values()
}
