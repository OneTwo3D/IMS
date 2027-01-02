import type { Prisma } from '@/app/generated/prisma/client'
import { currencyMinorUnits, toDecimal, type Decimal } from '@/lib/domain/math/decimal'
import { postedAwareRateIndex, type PostedInvoiceTaxCodes } from '@/lib/domain/sales/posted-invoice-tax-codes'
import { priceSnapshottedTaxIdentity, type TaxTypeRateIndex } from '@/lib/domain/sales/refund-posted-tax-identity'
import { closingFactsOf, closingGross, countedStoreCredit, NET_SHORTFALL_ORDER_SELECT, ownRoundingGross, recordedRefundGross, refundLineRates, type NetShortfallOrder, type PriorRefund } from '@/lib/domain/sales/refund-remaining'
import { readOrderStoreCredit, splitRefund } from '@/lib/domain/sales/refund-money-split'
import { raiseWmsOperatorTask, type WmsOperatorTaskPayload } from '@/lib/domain/wms/operator-tasks'

/**
 * "REFUND IN WOOCOMMERCE": THE OPERATOR TASK FOR A REFUND IMS RECORDED THAT THE SHOP STILL HAS TO PAY BACK.
 *
 * Owner rulings 2026-09-28 (D7) and 2026-11-16. When a person records a refund in IMS on an order that came from WooCommerce, IMS books its own
 * credit note and writes NOTHING to WooCommerce: no refund record, no status change, no order note, no money movement. The customer's money
 * is returned by a person in WooCommerce. IMS raises ONE operator task per IMS refund so that person is told.
 *
 * THE DUPLICATE CREDIT NOTE THIS PREVENTS, AND WHY A PERSON DECIDES. The WooCommerce refund import dedups on the storefront refund id alone. The
 * person's later refund in WooCommerce has a new id, so, left alone, the import would raise a SECOND credit note for money IMS already credited.
 * But IMS writes no marker to WooCommerce, so an amount is NOT proof: a separate refund that began in WooCommerce can have the same amount as
 * an open IMS refund. So IMS never links on its own. `findOpenShopRefunds` asks whether the order has an open task:
 *
 *   no task open on the order      nothing here applies: the import runs exactly as before (a refund that began in WooCommerce is untouched)
 *   a task is open                 IMS records nothing and parks the storefront refund QUARANTINED, naming the IMS refunds still owed and the amounts
 *
 * The person then chooses, on that parked row:
 *   "Confirm this WooCommerce refund settles IMS refund <credit note>"   `confirmShopRefundSettlement`: sets the storefront refund id on that IMS
 *                                  refund and resolves the task and the park, with no credit note raised (only offered where the amount is equal)
 *   the existing recording action on the row  it is a separate refund: a credit note is raised for it as for any WooCommerce refund
 *
 * The task holds no personal data: ids, the credit note number and money. The free-text reason typed on the IMS refund is NOT copied; the task
 * states a fixed kind instead, and the operator reads the typed reason on the order.
 */

export const SHOP_REFUND_CONNECTOR = 'woocommerce'

type Money = Parameters<typeof toDecimal>[0]

/** What an IMS refund comes to INCLUDING tax, in the order currency, to the minor unit; null when any line's tax cannot be priced from the snapshot it carries. */
export function refundGrossForeign(
  lines: ReadonlyArray<{ totalForeign: Money; accountingTaxType?: string | null; reverseCharge?: boolean | null }>,
  rates: TaxTypeRateIndex,
  currency: string,
  places: number = currencyMinorUnits(currency),
): Decimal | null {
  let gross = toDecimal(0)
  for (const line of lines) {
    const net = toDecimal(line.totalForeign)
    if (line.reverseCharge === true) {
      gross = gross.plus(net)
      continue
    }
    const type = line.accountingTaxType?.trim()
    if (!type) return null
    const priced = priceSnapshottedTaxIdentity({ accountingTaxType: type, rateByTaxType: rates, label: 'refund line' })
    if (!priced.ok) return null
    gross = gross.plus(net.times(toDecimal(1).plus(priced.rate)))
  }
  return gross.toDecimalPlaces(places)
}

/**
 * The same figure from the rate STORED on each line when the refund was made (`postedTaxRate`), so that a tax table edited
 * since cannot change it. Null when a line that bears VAT has no stored rate. For the refunds of return cases.
 */
export function refundGrossFromStoredRates(
  lines: ReadonlyArray<{ totalForeign: Money; postedTaxRate?: Money | null; reverseCharge?: boolean | null }>,
  currency: string,
): Decimal | null {
  return storedGrossExact(lines)?.toDecimalPlaces(currencyMinorUnits(currency)) ?? null
}

function storedGrossExact(lines: ReadonlyArray<{ totalForeign: Money; postedTaxRate?: Money | null; reverseCharge?: boolean | null }>): Decimal | null {
  let gross = toDecimal(0)
  for (const line of lines) {
    const net = toDecimal(line.totalForeign)
    // A line without money adds nothing, whatever its rate: it needs none.
    if (line.reverseCharge === true || net.isZero()) {
      gross = gross.plus(net)
      continue
    }
    if (line.postedTaxRate == null) return null
    gross = gross.plus(net.times(toDecimal(1).plus(toDecimal(line.postedTaxRate))))
  }
  return gross
}

const CASE_GROSS_SELECT = {
  id: true, orderId: true, returnCaseId: true, createdAt: true, deletedAt: true,
  totalForeign: true, totalsBasis: true, schemeTreatedAt: true, statedGrossForeign: true, paidGrossForeign: true, storefrontAmountForeign: true, easFeeGapForeign: true,
  order: { select: { ...NET_SHORTFALL_ORDER_SELECT, fxRateToBase: true } },
  lines: { select: { totalForeign: true, reverseCharge: true, postedTaxRate: true } },
} satisfies Prisma.SalesOrderRefundSelect

type CaseGrossRow = Prisma.SalesOrderRefundGetPayload<{ select: typeof CASE_GROSS_SELECT }>

/** An order without VAT charged none, whatever rate a line names: its figure is the net. */
const caseExact = (refund: CaseGrossRow): Decimal | null => (refund.lines.length === 0 ? null
  : toDecimal(refund.order.taxForeign).isZero() ? refund.lines.reduce((sum, line) => sum.plus(toDecimal(line.totalForeign)), toDecimal(0))
    : storedGrossExact(refund.lines))

/** A case refund's lines with their rates, as `caseExact` prices them. */
const caseLineRates = (refund: CaseGrossRow) => (toDecimal(refund.order.taxForeign).isZero()
  ? refund.lines.map((line) => ({ net: toDecimal(line.totalForeign).toNumber(), rate: 0 }))
  : refundLineRates(refund.lines))

/** What the case refunds standing on an order come to with VAT, unrounded. For what the next one will ask. */
export async function readCaseRefundsGrossExact(client: Pick<Prisma.TransactionClient, 'salesOrderRefund'>, orderId: string): Promise<Decimal> {
  const refunds = await client.salesOrderRefund.findMany({ where: { orderId, returnCaseId: { not: null }, deletedAt: null }, select: CASE_GROSS_SELECT })
  return refunds.reduce((sum, refund) => sum.plus(caseExact(refund) ?? 0), toDecimal(0))
}

/**
 * AT LEAST what the case refunds standing on an order have paid or will pay back, VAT included: the recorded payment, else the figure
 * from the stored rates, else the net. A refund that cannot be priced is never counted as nothing. For the check that the refunds
 * together stay within what the customer paid.
 */
export async function readCaseRefundsPaidAtLeast(
  client: Pick<Prisma.TransactionClient, 'salesOrderRefund'>, orderId: string,
  /** With store credit the recorded payment is only the money part of a refund, so the refund is priced from its lines. */
  options: { recordedIsMoneyOnly?: boolean } = {},
): Promise<Decimal> {
  const refunds = await client.salesOrderRefund.findMany({
    where: { orderId, returnCaseId: { not: null }, deletedAt: null }, select: CASE_GROSS_SELECT,
  })
  return refunds.reduce((sum, refund) => sum.plus(toDecimal((options.recordedIsMoneyOnly ? null : refund.paidGrossForeign) ?? caseExact(refund) ?? refund.totalForeign)), toDecimal(0))
}

/**
 * THE FIGURE OF A CASE REFUND THAT TAKES THE LAST OF ITS ORDER: what is left of the order's total with VAT after every refund that stood before
 * it (`closingGross`, the rule of the order page's refunds too). `own.gross` where it does not take the last, carries no money, or nothing may
 * be absorbed.
 */
export function closedCaseGross(
  order: NetShortfallOrder & { fxRateToBase: Money },
  priors: ReadonlyArray<PriorRefund>,
  /**
   * `gross`: the figure this refund has where nothing is taken up. `lines`: its lines with their rates, whose own rounding (VAT line by line,
   * as the order page works a refund out) is what may differ from the rest of the order by rounding only; null where a rate cannot be told.
   */
  own: { net: Money; gross: Decimal; lines: ReadonlyArray<{ net: number; rate: number }> | null },
): Decimal {
  const net = toDecimal(own.net).toNumber()
  if (!(net > 0) || own.lines === null) return own.gross
  const facts = closingFactsOf(order, priors)
  if (!facts) return own.gross
  const minorUnits = currencyMinorUnits(order.currency)
  const figure = closingGross({ ...facts, thisNet: net, thisGross: ownRoundingGross(own.lines, minorUnits), thisParts: own.lines.length, minorUnits })
  return figure.applies ? toDecimal(figure.gross) : own.gross
}

const standsWhenMade = (other: CaseGrossRow, refund: CaseGrossRow): boolean => other.id !== refund.id
  && (other.createdAt < refund.createdAt || (other.createdAt.getTime() === refund.createdAt.getTime() && other.id < refund.id))
  && (other.deletedAt === null || other.deletedAt > refund.createdAt)

/** An earlier refund as the closing rule counts it: at what it states or was paid, else its case figure, else its lines' own rounding. */
function priorOf(refund: CaseGrossRow, figures: ReadonlyMap<string, Decimal>): PriorRefund {
  let gross: Money | null = recordedRefundGross(refund.order, refund)
  if (gross === null && refund.returnCaseId) gross = figures.get(refund.id) ?? null
  if (gross === null && !refund.returnCaseId) {
    const rates = refundLineRates(refund.lines)
    gross = rates === null ? null : ownRoundingGross(rates, currencyMinorUnits(refund.order.currency))
  }
  return { totalForeign: refund.totalForeign, totalsBasis: refund.totalsBasis, schemeTreatedAt: refund.schemeTreatedAt, gross, parts: refund.lines.length }
}

/**
 * The figure each open or past "Refund in WooCommerce" task of these case refunds asked for, while the refund's money is still what it was
 * then: what a person was asked to pay is the figure the case shows and a shop refund is matched against, also where the rule that works it
 * out has changed since.
 */
async function readAskedGross(client: Pick<Prisma.TransactionClient, 'wmsOperatorTask'>, refunds: ReadonlyArray<CaseGrossRow>): Promise<Map<string, Decimal>> {
  const asked = new Map<string, Decimal>()
  if (refunds.length === 0) return asked
  const tasks = await client.wmsOperatorTask.findMany({
    where: { connector: SHOP_REFUND_CONNECTOR, reason: 'SHOP_REFUND_DUE', externalOrderId: { in: refunds.map((refund) => refund.id) } },
    select: { externalOrderId: true, payload: true },
  })
  const byId = new Map(refunds.map((refund) => [refund.id, refund]))
  for (const task of tasks ?? []) {
    const stated = shopRefundOf(task.payload)
    const refund = byId.get(task.externalOrderId)
    if (!refund || !stated || stated.grossForeign === null) continue
    const places = currencyMinorUnits(refund.order.currency)
    if (stated.netForeign === toDecimal(refund.totalForeign).toFixed(places)) asked.set(refund.id, toDecimal(stated.grossForeign))
  }
  return asked
}

/** Every refund of these orders, deleted ones included, oldest first, and the figure of each case refund among them. */
async function readCaseFigures(client: Pick<Prisma.TransactionClient, 'salesOrderRefund' | 'wmsOperatorTask'>, orderIds: readonly string[]) {
  const all = await client.salesOrderRefund.findMany({
    where: { orderId: { in: [...orderIds] } }, select: CASE_GROSS_SELECT, orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
  })
  const asked = await readAskedGross(client, all.filter((refund) => refund.returnCaseId))
  const figures = new Map<string, Decimal>()
  // Oldest first: a refund's figure is worked out from those before it.
  for (const refund of all) {
    if (!refund.returnCaseId) continue
    const held = asked.get(refund.id)
    if (held) {
      figures.set(refund.id, held)
      continue
    }
    const own = caseExact(refund)
    if (own === null) continue
    const places = currencyMinorUnits(refund.order.currency)
    const before = all.filter((other) => other.orderId === refund.orderId && standsWhenMade(other, refund))
    const casesBefore = before.filter((other) => other.returnCaseId).reduce((sum, other) => sum.plus(caseExact(other) ?? 0), toDecimal(0))
    const rounded = casesBefore.plus(own).toDecimalPlaces(places).minus(casesBefore.toDecimalPlaces(places))
    // A refund that states its own figure (the EU scheme) is left as it is.
    figures.set(refund.id, refund.schemeTreatedAt != null || refund.statedGrossForeign !== null ? rounded
      : closedCaseGross(refund.order, before.map((other) => priorOf(other, figures)), { net: refund.totalForeign, gross: rounded, lines: caseLineRates(refund) }))
  }
  return { all, figures }
}

/** The live refunds of an order, as the closing rule counts them when one more is made now. */
export async function readStandingRefunds(client: Pick<Prisma.TransactionClient, 'salesOrderRefund' | 'wmsOperatorTask'>, orderId: string): Promise<PriorRefund[]> {
  const { all, figures } = await readCaseFigures(client, [orderId])
  return all.filter((refund) => refund.deletedAt === null).map((refund) => priorOf(refund, figures))
}

/**
 * What return case refunds come to with VAT, from the rates stored on their lines. Rounded CUMULATIVELY over the case
 * refunds of the order, oldest first, so that two half pennies do not ask for more than the order was: a refund's figure is
 * the rounded total up to it less the rounded total before it. The one that takes the last of the order comes to what is
 * left of the order's total instead (`closedCaseGross`). Only refunds still standing when it was made count before it,
 * so a figure does not change because of what is done afterwards.
 */
export async function readCaseRefundGross(client: Pick<Prisma.TransactionClient, 'salesOrderRefund' | 'wmsOperatorTask'>, refundIds: readonly string[]): Promise<Map<string, Decimal>> {
  if (refundIds.length === 0) return new Map()
  const wanted = await client.salesOrderRefund.findMany({ where: { id: { in: [...refundIds] } }, select: { id: true, orderId: true, returnCaseId: true } })
  if (wanted.length === 0) return new Map()
  const { figures } = await readCaseFigures(client, [...new Set(wanted.map((refund) => refund.orderId))])
  const result = new Map<string, Decimal>()
  for (const { id } of wanted) {
    const figure = figures.get(id)
    if (figure) result.set(id, figure)
  }
  return result
}

/** The split of a refund of an order with store credit, as the task keeps it; empty where all of the refund is money. */
async function splitFields(
  client: Parameters<typeof readOrderStoreCredit>[0],
  orderId: string,
  refundId: string,
  gross: Decimal | null,
  currency: string,
): Promise<{ moneyForeign?: string; storeCreditForeign?: string; moneyAtMostForeign?: string }> {
  const order = await readOrderStoreCredit(client, orderId, refundId)
  const digits = currencyMinorUnits(currency)
  // Without a figure with VAT the split is unknown: the task says so, and what money is left at most.
  if (gross === null) return order && order.credit.gt(0) ? { moneyAtMostForeign: order.moneyLeft.toFixed(digits) } : {}
  const split = splitRefund(order, gross)
  return split ? { moneyForeign: split.money.toFixed(digits), storeCreditForeign: split.storeCredit.toFixed(digits) } : {}
}

export function shopRefundQuery(input: { orderNumber: string; creditNoteNumber: string | null; currency: string; grossForeign: string | null; moneyForeign?: string; storeCreditForeign?: string; moneyAtMostForeign?: string; netForeign: string; reasonKind: 'GOODS_RETURNED' | 'AMOUNT_ONLY' }): string {
  const cn = input.creditNoteNumber ? ` (IMS credit note ${input.creditNoteNumber})` : ''
  const what = input.reasonKind === 'GOODS_RETURNED' ? 'goods being returned' : 'an amount only'
  const amount = input.grossForeign !== null
    ? `${input.grossForeign} ${input.currency} including tax`
    : `${input.netForeign} ${input.currency} before tax (IMS could not work out the tax-inclusive figure, so check it against the credit note)`
  // Part of the order was paid with store credit, so not all of the refund is money: each figure is said apart.
  const ask = input.moneyAtMostForeign !== undefined
    ? `Please refund ${amount} to the customer of IMS order ${input.orderNumber} in WooCommerce${cn}. Part of this order was paid with store credit and IMS could not work out how much of this refund is money: check it, pay no more than ${input.moneyAtMostForeign} ${input.currency} in money, and give the rest as store credit there.`
    : input.moneyForeign === undefined || input.storeCreditForeign === undefined
    ? `Please refund ${amount} to the customer of IMS order ${input.orderNumber} in WooCommerce${cn}.`
    : Number(input.moneyForeign) > 0
      ? `Please refund ${input.moneyForeign} ${input.currency} in money to the customer of IMS order ${input.orderNumber} in WooCommerce, and give ${input.storeCreditForeign} ${input.currency} as store credit there${cn}. Do NOT pay more than ${input.moneyForeign} ${input.currency} in money: the rest of the order was paid with store credit. The credit note is for ${amount}.`
      : `Please give the customer of IMS order ${input.orderNumber} ${input.storeCreditForeign} ${input.currency} as store credit in WooCommerce${cn}. Do NOT refund money: the money paid for this order has already been given back.`
  return `${ask} IMS recorded this refund for ${what} and has written nothing to WooCommerce: no refund, no status change, no note. `
    + 'The typed reason is on the IMS order. When IMS imports the refund you make in WooCommerce it does not link it on its own, because IMS cannot tell it from a separate refund. It lists it under parked refunds, where you confirm that it settles this credit note (no second credit note is raised and this task is marked done) or record it as a separate refund.'
}

/**
 * What a recorded refund comes to including tax, in the order currency, by the lines as they stand; null when it cannot be priced.
 * A return case's refund is priced from the rates stored on its lines; any other refund from the tax table.
 */
export async function readRefundGrossForeign(
  tx: Pick<Prisma.TransactionClient, 'salesOrderRefund' | 'taxRate' | 'wmsOperatorTask'>,
  refundId: string,
  postedCodes: PostedInvoiceTaxCodes | null,
): Promise<Decimal | null> {
  const refund = await tx.salesOrderRefund.findUniqueOrThrow({
    where: { id: refundId },
    select: { returnCaseId: true, statedGrossForeign: true, order: { select: { currency: true } }, lines: { select: { totalForeign: true, accountingTaxType: true, reverseCharge: true, postedTaxRate: true } } },
  })
  if (refund.returnCaseId) return (await readCaseRefundGross(tx, [refundId])).get(refundId) ?? null
  // Only an EU scheme refund states a figure, and its credit note totals exactly that.
  if (refund.statedGrossForeign != null) return toDecimal(refund.statedGrossForeign)
  const rates = postedAwareRateIndex(await tx.taxRate.findMany({ where: { usedFor: { not: 'PURCHASE' } }, select: { accountingTaxType: true, rate: true } }), postedCodes)
  return refundGrossForeign(refund.lines, rates, refund.order.currency)
}

/** A refund's money was corrected while it waited: its open task must ask for the corrected amount, or the shop refund can never be matched to it. */
export async function reviseShopRefundTask(
  tx: Pick<Prisma.TransactionClient, 'wmsOperatorTask' | 'salesOrderRefund' | 'payment' | 'taxRate' | 'salesOrder'>,
  /** `paidGross`: what was paid, where that is known to differ from what the lines come to by their own rounding. */
  input: { refundId: string; postedCodes: PostedInvoiceTaxCodes | null; paidByHandOn?: string; paidGross?: Decimal | null },
): Promise<void> {
  const task = await tx.wmsOperatorTask.findFirst({
    where: { connector: SHOP_REFUND_CONNECTOR, reason: 'SHOP_REFUND_DUE', externalOrderId: input.refundId, status: 'OPEN' },
    select: { id: true, orderId: true, payload: true },
  })
  const shopRefund = task ? shopRefundOf(task.payload) : null
  if (!task || !shopRefund) {
    const owner = await tx.salesOrderRefund.findUnique({ where: { id: input.refundId }, select: { orderId: true } })
    if (owner) await refreshShopRefundSplits(tx, owner.orderId)
    return
  }
  const refund = await tx.salesOrderRefund.findUniqueOrThrow({ where: { id: input.refundId }, select: { totalForeign: true } })
  const gross = input.paidGross ?? await readRefundGrossForeign(tx, input.refundId, input.postedCodes)
  const digits = currencyMinorUnits(shopRefund.currency)
  const { moneyForeign: _money, storeCreditForeign: _credit, moneyAtMostForeign: _most, ...kept } = shopRefund
  const revised = {
    ...kept, grossForeign: gross === null ? null : gross.toFixed(digits), netForeign: toDecimal(refund.totalForeign).toFixed(digits),
    ...await splitFields(tx, task.orderId, input.refundId, gross, shopRefund.currency),
  }
  const payload = task.payload as unknown as WmsOperatorTaskPayload
  await tx.wmsOperatorTask.update({
    where: { id: task.id },
    data: {
      // A payment recorded by hand leaves the task open, so a shop refund that WAS that payment is still matched to it rather than credited again.
      queryText: (input.paidByHandOn ? `IMS records this refund as paid in the shop on ${input.paidByHandOn}. Do NOT pay it again. A WooCommerce refund for the same amount is matched to it when it arrives; if there will be none, mark this task done. ` : '')
        + shopRefundQuery({ orderNumber: payload.orderNumber ?? '', ...revised }),
      payload: { ...payload, shopRefund: revised } as unknown as Prisma.InputJsonValue,
    },
  })
  await refreshShopRefundSplits(tx, task.orderId)
}

/**
 * The split of every open task of an order, again: one refund's money changing moves what is money on the refunds made after it, and together they
 * must never ask for more money than was paid. Does nothing on an order without store credit.
 */
export async function refreshShopRefundSplits(
  tx: Pick<Prisma.TransactionClient, 'wmsOperatorTask' | 'salesOrderRefund' | 'payment' | 'salesOrder'>,
  orderId: string,
): Promise<void> {
  const tasks = await tx.wmsOperatorTask.findMany({
    where: { orderId, connector: SHOP_REFUND_CONNECTOR, reason: 'SHOP_REFUND_DUE', status: 'OPEN' },
    select: { id: true, externalOrderId: true, queryText: true, payload: true },
  })
  if (!tasks?.length) return
  const credit = await readOrderStoreCredit(tx, orderId)
  if (!credit || credit.credit.isZero()) return
  for (const task of tasks) {
    const shopRefund = shopRefundOf(task.payload)
    if (!shopRefund) continue
    const payload = task.payload as unknown as WmsOperatorTaskPayload
    const { moneyForeign: _money, storeCreditForeign: _credit, moneyAtMostForeign: _most, ...kept } = shopRefund
    const gross = shopRefund.grossForeign === null ? null : toDecimal(shopRefund.grossForeign)
    const revised = { ...kept, ...await splitFields(tx, orderId, task.externalOrderId, gross, shopRefund.currency) }
    const was = shopRefundQuery({ orderNumber: payload.orderNumber ?? '', ...shopRefund })
    const now = shopRefundQuery({ orderNumber: payload.orderNumber ?? '', ...revised })
    if (was === now) continue
    await tx.wmsOperatorTask.update({
      where: { id: task.id },
      // Only the request itself is replaced: what stands before it (a payment already recorded) stays.
      data: { queryText: task.queryText.replace(was, () => now), payload: { ...payload, shopRefund: revised } as unknown as Prisma.InputJsonValue },
    })
  }
}

/** The task of a refund that no WooCommerce refund will follow (paid from the bank), or whose WooCommerce refund has been linked. */
export async function closeShopRefundTask(
  tx: Pick<Prisma.TransactionClient, 'wmsOperatorTask'>,
  refundId: string,
  actorId: string | null,
): Promise<void> {
  await tx.wmsOperatorTask.updateMany({
    where: { connector: SHOP_REFUND_CONNECTOR, reason: 'SHOP_REFUND_DUE', externalOrderId: refundId, status: 'OPEN' },
    data: { status: 'DONE', doneAt: new Date(), doneBy: actorId },
  })
}

/**
 * Raise the task, once per IMS refund. Called inside the refund's own transaction: the refund and its task commit together or not at all.
 * Returns true when a new task was written.
 */
export async function raiseShopRefundTask(
  tx: Pick<Prisma.TransactionClient, 'wmsOperatorTask' | 'taxRate' | 'salesOrderRefund' | 'payment' | 'salesOrder'>,
  input: {
    /** A return case's refund (already marked as one): priced as the case page shows it, rounded over the order's case refunds. */
    caseRefund?: boolean
    orderId: string
    orderNumber: string
    refundId: string
    creditNoteNumber: string | null
    currency: string
    /** The codes the order's posted invoice carried: a refund line's snapshotted (posted) code is priced at the rate it was posted at even when a remap left it on no rate row. */
    postedCodes?: PostedInvoiceTaxCodes | null
    lines: ReadonlyArray<{ totalForeign: Money; qty: number; accountingTaxType?: string | null; reverseCharge?: boolean | null }>
    /** An EU scheme refund's frozen gross: its credit note totals exactly that. Any other refund has none. */
    statedGrossForeign?: number | null
  },
): Promise<boolean> {
  const rates = postedAwareRateIndex(await tx.taxRate.findMany({ where: { usedFor: { not: 'PURCHASE' } }, select: { accountingTaxType: true, rate: true } }), input.postedCodes ?? null)
  const gross = (input.caseRefund ? (await readCaseRefundGross(tx, [input.refundId])).get(input.refundId) : null)
    ?? (input.statedGrossForeign != null ? toDecimal(input.statedGrossForeign) : null)
    ?? refundGrossForeign(input.lines, rates, input.currency)
  const net = input.lines.reduce((sum, line) => sum.plus(toDecimal(line.totalForeign)), toDecimal(0)).toDecimalPlaces(currencyMinorUnits(input.currency))
  const reasonKind: 'GOODS_RETURNED' | 'AMOUNT_ONLY' = input.lines.some((line) => line.qty > 0) ? 'GOODS_RETURNED' : 'AMOUNT_ONLY'
  const shopRefund = {
    refundId: input.refundId,
    creditNoteNumber: input.creditNoteNumber,
    currency: input.currency,
    grossForeign: gross === null ? null : gross.toFixed(currencyMinorUnits(input.currency)),
    netForeign: net.toFixed(currencyMinorUnits(input.currency)),
    reasonKind,
    ...await splitFields(tx, input.orderId, input.refundId, gross, input.currency),
  }
  return raiseWmsOperatorTask(tx, {
    connector: SHOP_REFUND_CONNECTOR,
    orderId: input.orderId,
    // The IMS refund the task is about: one task per refund.
    externalOrderId: input.refundId,
    reason: 'SHOP_REFUND_DUE',
    queryText: shopRefundQuery({ orderNumber: input.orderNumber, ...shopRefund }),
    dedupeBasis: `shop-refund:${input.refundId}`,
    payload: { orderNumber: input.orderNumber, shopRefund },
  })
}

export type OpenShopRefund = { taskId: string; refundId: string; creditNoteNumber: string | null; currency: string | null; grossForeign: string | null; moneyForeign?: string }

/** What a WooCommerce refund of an open IMS refund comes to: its money part where store credit pays the rest. */
export const shopRefundExpected = (open: Pick<OpenShopRefund, 'grossForeign' | 'moneyForeign'>): string | null => open.moneyForeign ?? open.grossForeign

type OpenClient = Pick<Prisma.TransactionClient, 'wmsOperatorTask' | 'salesOrderRefund'>

function shopRefundOf(payload: Prisma.JsonValue | null): NonNullable<WmsOperatorTaskPayload['shopRefund']> | null {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return null
  const value = (payload as WmsOperatorTaskPayload).shopRefund
  return value && typeof value === 'object' ? value : null
}

/** The IMS refunds on this order that the shop still has to pay back: an OPEN task whose IMS refund has no storefront refund id yet. Read-only. */
export async function findOpenShopRefunds(client: OpenClient, orderId: string): Promise<OpenShopRefund[]> {
  const open = await client.wmsOperatorTask.findMany({
    where: { orderId, connector: SHOP_REFUND_CONNECTOR, reason: 'SHOP_REFUND_DUE', status: 'OPEN' },
    select: { id: true, externalOrderId: true, payload: true },
    orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
  })
  if (open.length === 0) return []
  const waiting = new Set((await client.salesOrderRefund.findMany({
    where: { id: { in: open.map((task) => task.externalOrderId) }, orderId, externalRefundId: null, deletedAt: null },
    select: { id: true },
  })).map((refund) => refund.id))
  return open
    .filter((task) => waiting.has(task.externalOrderId))
    .map((task) => {
      const facts = shopRefundOf(task.payload)
      return {
        taskId: task.id, refundId: task.externalOrderId, creditNoteNumber: facts?.creditNoteNumber ?? null, currency: facts?.currency ?? null, grossForeign: facts?.grossForeign ?? null,
        ...(facts?.moneyForeign !== undefined ? { moneyForeign: facts.moneyForeign } : {}),
      }
    })
}

/** Whether an open IMS refund is for exactly this storefront amount: the same currency and the tax-inclusive amount equal to the minor unit. An unpriced one never is. */
export function shopRefundAmountEquals(open: OpenShopRefund, orderCurrency: string, amountForeign: Decimal): boolean {
  const expected = shopRefundExpected(open)
  if (open.currency !== orderCurrency || expected === null) return false
  const digits = currencyMinorUnits(orderCurrency)
  return toDecimal(expected).toDecimalPlaces(digits).equals(amountForeign.toDecimalPlaces(digits))
}

/**
 * What the parked row says. The figures are IMS's and the storefront's own: amounts, currency and credit note numbers. It says plainly which of the
 * two choices to make and why: IMS cannot tell, because it writes no marker to WooCommerce.
 */
export function shopRefundParkMessage(input: { wcRefundId: number; orderCurrency: string; amountForeign: Decimal; open: OpenShopRefund[] }): string {
  const digits = currencyMinorUnits(input.orderCurrency)
  const amount = `${input.amountForeign.toDecimalPlaces(digits).toFixed(digits)} ${input.orderCurrency}`
  const owed = input.open.map((o) => `${o.creditNoteNumber ?? o.refundId}: ${shopRefundExpected(o) ?? 'tax-inclusive amount unknown'} ${o.currency ?? input.orderCurrency}${o.moneyForeign === undefined ? '' : ' in money'}`).join('; ')
  const equal = input.open.filter((o) => shopRefundAmountEquals(o, input.orderCurrency, input.amountForeign))
  const choice = equal.length > 0
    ? 'IMS cannot tell whether this WooCommerce refund is the payment of one of those IMS refunds, because IMS writes no marker to WooCommerce and the amount alone is not proof. '
      + 'Look at the refund in WooCommerce, then choose one. If it is the payment IMS asked for, choose "Confirm this WooCommerce refund settles IMS refund" and name the credit note: IMS links them, resolves the task and raises no second credit note. '
      + 'If it is a separate refund, record it as a separate refund from this row (the usual recording action): a credit note is raised for it as for any WooCommerce refund and the IMS refund stays owed.'
    : 'None of them has this amount, so IMS cannot link this refund to any of them. Look at the refund in WooCommerce. It is a separate refund, so record it as one from this row (the usual recording action): a credit note is raised for it as for any WooCommerce refund and the IMS refunds stay owed. '
      + 'If it was meant to pay one of them for a different amount, check the credit note and the refund first.'
  return `WooCommerce refund ${input.wcRefundId} (${amount}) was NOT recorded and nothing was linked. This order has IMS refund(s) the shop still has to pay back in WooCommerce (${owed}). ${choice}`
}

export type ConfirmShopRefundResult =
  | { ok: true; taskId: string; creditNoteNumber: string | null }
  | { ok: false; error: string }

/**
 * THE OPERATOR'S "CONFIRM": this storefront refund settles that IMS refund. The caller holds the per-refund advisory lock and the order lock and runs
 * this inside the same transaction as the park resolution and the audit entry. It re-checks everything the person looked at: the IMS refund is the
 * one named, is on this order, still has no storefront refund id, still has an open task, and is for exactly this amount and currency. Then it sets
 * the storefront refund id (the unique key; a clash is a refusal) and resolves the task. No credit note is raised.
 */
export async function confirmShopRefundSettlement(
  tx: Pick<Prisma.TransactionClient, 'wmsOperatorTask' | 'salesOrderRefund' | 'payment' | 'salesOrder'>,
  input: { orderId: string; orderCurrency: string; imsRefundId: string; wcRefundId: number; amountForeign: Decimal; userId: string; now?: Date },
): Promise<ConfirmShopRefundResult> {
  const open = (await findOpenShopRefunds(tx, input.orderId)).find((o) => o.refundId === input.imsRefundId)
  if (!open) return { ok: false, error: 'That IMS refund is no longer waiting for a WooCommerce refund (it was settled, or its task was marked done). Nothing was changed.' }
  if (!shopRefundAmountEquals(open, input.orderCurrency, input.amountForeign)) {
    return { ok: false, error: `That IMS refund (${open.creditNoteNumber ?? open.refundId}) is not for this WooCommerce refund's amount, so it cannot be confirmed as settled by it. Nothing was changed.` }
  }
  // soft-delete exception (identity check): includes a soft-deleted refund on purpose, so a redelivered external refund is recognised and never re-created (the row still holds the unique external id).
  const taken = await tx.salesOrderRefund.findFirst({ where: { externalRefundId: input.wcRefundId }, select: { id: true } })
  if (taken) return { ok: false, error: `WooCommerce refund ${input.wcRefundId} is already recorded in IMS. Nothing was changed.` }
  const linked = await tx.salesOrderRefund.updateMany({ where: { id: input.imsRefundId, orderId: input.orderId, deletedAt: null, externalRefundId: null }, data: { externalRefundId: input.wcRefundId } })
  if (linked.count === 0) return { ok: false, error: 'That IMS refund changed while it was being linked. Nothing was changed.' }
  const done = await tx.wmsOperatorTask.updateMany({ where: { id: open.taskId, status: 'OPEN' }, data: { status: 'DONE', doneAt: input.now ?? new Date(), doneBy: input.userId } })
  if (done.count === 0) throw new Error('The refund task was resolved by someone else while the WooCommerce refund was being linked; nothing was changed.')
  // WHERE STORE CREDIT COUNTS, THE CONFIRMED AMOUNT IS THE MONEY PAID, and it is kept: a linked refund with none recorded counts as money in full.
  // A refund that waits for its payment gets it from the settlement, which the caller records next.
  const order = await tx.salesOrder.findUniqueOrThrow({ where: { id: input.orderId }, select: { storeCreditForeign: true, storeCreditAssessment: true } })
  if (countedStoreCredit(order).gt(0)) {
    await tx.salesOrderRefund.updateMany({ where: { id: input.imsRefundId, paymentState: null, paidGrossForeign: null }, data: { paidGrossForeign: input.amountForeign } })
  }
  await refreshShopRefundSplits(tx, input.orderId)
  return { ok: true, taskId: open.taskId, creditNoteNumber: open.creditNoteNumber }
}
