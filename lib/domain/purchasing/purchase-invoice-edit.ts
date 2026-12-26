import { accountingPayloadKey } from '@/lib/accounting/payload-key'
import { rateBinding, resolvePurchaseLineTaxType } from '@/lib/accounting/reverse-charge'
import { usableStoredFxRate } from '@/lib/currencies/stored-document-rate'
import { addMoney, multiplyMoney, roundMoney, roundQuantity, subtractMoney, toDecimal, type Decimal, type DecimalInput } from '@/lib/domain/math/decimal'
import { noVatRateKind, type PurchaseNoTaxLineKind } from '@/lib/domain/accounting/purchase-document-tax-types'
import { effectiveTaxRateFromComponents } from '@/lib/tax/tax-rate-components'
import { purchaseOrderLineBillableOrderedQty, purchaseOrderLineKeptQty, type PoLineQty } from '@/lib/domain/inventory/po-line-landed-quantity'
import { purchaseBillQtyCap } from '@/lib/domain/purchasing/bill-dialog-cap'
import { creditedUnitsOfLine, orderCreditUnits, type CreditNoteUnitsRow } from '@/lib/domain/purchasing/credited-units'
import { isShortClosingCredit } from '@/lib/domain/purchasing/short-closing-credit'
import { withLedgerCheck } from '@/lib/domain/accounting/hand-post-instruction'
import { resolveOrderRateTaxCode, type OrderRateCandidate } from '@/lib/domain/purchasing/order-rate-tax-code'

export type PurchaseInvoiceEditHeader = {
  invoiceNumber: string | null
  invoiceDate: string | null
  dueDate: string | null
  notes: string | null
  supplierInvoiceUrl: string | null
}

export type PurchaseInvoiceEditLine = {
  id: string
  description: string | null
  qtyBilled: number
  unitCostForeign: number
  totalForeign: number
}

export type PurchaseInvoicePoLine = {
  id: string
  qty: unknown
  /**
   * Quantity received against this PO line. With qtyReturned, drives the
   * three-way match guard: a line can only be billed up to the NET received
   * quantity (received − returned), not the ordered quantity, so goods sent
   * back as defective before invoicing are not billable. Optional so legacy
   * callers still typecheck; when absent the guard falls back to the ordered
   * quantity cap.
   */
  qtyReceived?: unknown
  /**
   * Quantity returned to the supplier. Subtracted from qtyReceived to get the
   * billable net. Optional; treated as 0 when absent.
   */
  qtyReturned?: unknown
  product: { sku: string }
  /**
   * The line's own rate. `rate` is the stored fraction (0.2 = 20%). A compound rate has active `components`, and ITS effective rate is derived from
   * them with the compound-rate maths the sales side and the tax-rate code use (lib/tax/tax-rate-components.ts), never from a line's rounded tax over its net.
   */
  taxRate?: { id?: string; accountingTaxType: string | null; reverseCharge?: boolean; rate?: unknown; isCompound?: boolean; components?: ReadonlyArray<{ rate: unknown; compoundOnPrevious?: boolean }> } | null
  /** What the order line recorded when it was priced (stored tax and net), used only to check a reconstruction of a legacy bill line (see `BilledLineTaxTreatment.recordedRate`). */
  taxForeign?: unknown
  totalForeign?: unknown
}

/** An order line as the billing limit reads it. The replacement columns are required: a select that forgets them must not compile. */
export type PurchaseInvoiceBillablePoLine = PurchaseInvoicePoLine & {
  qtyReopened: PoLineQty
  qtyReplaced: PoLineQty
  qtyClosedShort: PoLineQty
  qtyClosedBilled: PoLineQty
  /** Units a posted supplier credit for returned goods covers (credited-units.ts). Absent = none. */
  qtyCredited?: number
  /** Said after a refusal when a credit on the order frees nothing (yet) and returned units are the reason to look. */
  creditHint?: string
}

export type PurchaseInvoiceCostLine = {
  id: string
  description: string
  amountForeign: unknown
  vatable: boolean
}

/**
 * THE TAX TREATMENT A BILL LINE WAS BOOKED WITH (the snapshot stored on the line): the tax code sent (null = none could be decided), the effective rate as a fraction,
 * the IMS rate it was read from, and whether it was reverse charge. An edit that does not change the tax passes it back in, and the line keeps exactly this treatment
 * however the purchase order's rate has changed since.
 */
export type BookedLineTax = { taxType: string | null; rate: number | string; taxRateId: string | null; reverseCharge: boolean }

/** A refusal with the operator's wording: a rate that cannot be used for a bill. Thrown by `calculatePurchaseInvoice`; the callers return `message`. */
export class PurchaseBillTaxRefusal extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'PurchaseBillTaxRefusal'
  }
}

export type PurchaseInvoiceInputLine =
  | {
      kind: 'product'
      id?: string
      poLineId: string
      qtyBilled: number
      unitCostForeign: number
      /** The line's booked treatment (an edit of an existing line that has one): kept as it is instead of being re-derived from today's rates. */
      booked?: BookedLineTax | null
    }
  | {
      kind: 'cost'
      id?: string
      costLineId: string
      description?: string | null
      amountForeign: number
      booked?: BookedLineTax | null
    }

export type PurchaseInvoiceLineDraft = {
  id?: string
  poLineId: string | null
  costLineId: string | null
  description: string | null
  qtyBilled: number
  unitCostForeign: number
  totalForeign: number
  totalBase: number
  /** Per-event FX PPV split: the PO goods unit cost (4dp) the line's stock part is billed at. Absent = the line was not split. */
  stockUnitForeign?: number
}

export type PurchaseInvoiceAccountingLine = {
  description: string
  quantity: number
  unitAmount: number
  accountCode: string
  taxType?: string
  /** PPV split only: the exact 2dp LineAmount and TaxAmount the ledger is sent (so the two parts total the supplier's line, tax included). */
  lineAmount?: number
  taxAmount?: number
  /** Why this line may carry NONE (lib/domain/accounting/purchase-document-tax-types.ts); never sent to the ledger. */
  noTaxKind?: PurchaseNoTaxLineKind
  /** The rate `taxType` was read from; never sent (the enqueue guard binds the code to it, lib/tax/retired-tax-code-guard.ts). */
  taxRateId?: string
  /** How `taxType` was derived from that rate (lib/accounting/reverse-charge.ts TaxBindingBasis); never sent. */
  taxRateBasis?: string
}

/** The VAT rate each accounting line was taxed at in IMS, aligned with `accountingLines`, so it can be checked against the rate its tax code charges. */
export type PurchaseInvoiceLineTaxRate = {
  description: string
  taxType: string | undefined
  /** Fraction (0.2 = 20%). */
  rate: number
  /** False for a reverse-charge line, whose code is a self-accounting one whose ledger rate is not the supplier's charge. */
  checkable: boolean
  /** The IMS rate the code was read from, and whether the line was reverse charge: with `taxType` and `rate`, the snapshot stored on the booked line. */
  taxRateId?: string
  reverseCharge: boolean
}

export type PurchaseInvoiceCalculation = {
  lineData: PurchaseInvoiceLineDraft[]
  accountingLines: PurchaseInvoiceAccountingLine[]
  lineTaxRates: PurchaseInvoiceLineTaxRate[]
  subtotalForeign: number
  subtotalBase: number
  taxForeign: number
  taxBase: number
  totalForeign: number
  totalBase: number
  /**
   * Per-event FX PPV split (`ppvSplit`): the base total of the purchase price variance lines, and the part of the net subtotal that is coded to
   * Stock in Transit (`subtotalBase - ppvBase`). Without a split, `ppvBase` is 0 and `transitBase` is the whole net subtotal.
   */
  ppvBase: number
  transitBase: number
}

export type PurchaseInvoiceAccountingPayload = {
  accountingInvoiceId?: string
  /**
   * The SUPPLIER's invoice number — which is what Xero's ACCPAY InvoiceNumber means: their
   * document, not ours. Optional, because the buyer is not obliged to enter it (the Create Bill
   * form marks the date required and this field not).
   */
  invoiceNumber?: string
  contactName: string
  date: string
  dueDate?: string
  currency: string
  currencyRateToBase?: number
  /** OUR purchase order reference — how a bill is traced back to its PO from the ledger side. */
  reference: string
  lines: PurchaseInvoiceAccountingLine[]
  supplierInvoicePath?: string
}

export type ExistingPurchaseInvoiceLine = {
  poLineId: string | null
  costLineId: string | null
  qtyBilled: unknown
  totalForeign: unknown
}

export function assertPurchaseInvoiceEditable(invoice: { paidAt: Date | string | null }): void {
  if (invoice.paidAt) throw new Error('Paid bills cannot be edited')
}

export function dateKey(value: Date | string | null | undefined): string | null {
  if (!value) return null
  return (value instanceof Date ? value : new Date(value)).toISOString().slice(0, 10)
}

export function optionalText(value: string | null | undefined): string | null {
  const trimmed = value?.trim()
  return trimmed ? trimmed : null
}

function rounded4(value: DecimalInput): number {
  return roundQuantity(value, 4).toNumber()
}

function assertPositiveFxRate(fxRate: number): void {
  if (!Number.isFinite(fxRate) || fxRate <= 0) {
    throw new Error('Invalid FX rate')
  }
}

/**
 * A goods line's OWN VAT rate, as a fraction. A rate with active components takes its effective rate from them (the existing compound-rate maths); a simple
 * rate is its stored value; a line with no rate row takes the order's rate. On a FREIGHT order every line is taxed at the order's recorded rate.
 */
export function purchaseLineOwnRate(poLine: PurchaseInvoicePoLine, orderRate: Decimal, freightOrder: boolean): Decimal {
  if (freightOrder) return orderRate
  const rate = poLine.taxRate
  if (!rate) return orderRate
  const components = (rate.components ?? []).map((component) => ({ rate: Number(component.rate), compoundOnPrevious: component.compoundOnPrevious === true }))
  if (components.length > 0) {
    const effective = effectiveTaxRateFromComponents(components)
    if (effective != null) return toDecimal(effective)
  }
  return rate.rate != null ? toDecimal(String(rate.rate)) : orderRate
}

/**
 * THE RATE A NEW GOODS LINE IS BILLED AT IS THE RATE ITS ORDER LINE WAS RECORDED AT.
 *
 * An order line stores the tax it was priced with (`taxForeign` over `totalForeign`) but not the rate; the rate editor refreshes those only for DRAFT orders, so a
 * non-draft line recorded at 20% can sit on a rate row that now says 5%. The linked rate's current value is therefore checked against the recorded one:
 *   - net of at least 1: the recorded rate is stored tax over stored net, read to the four places a rate is stored in. Within rounding of the current rate: the current rate
 *     is used. Otherwise the line is put back on the RECORDED rate, with the code of an active purchase rate at that percentage (the order-rate resolver); with none, the
 *     bill is refused;
 *   - net below 1: the ratio cannot state a rate (rounding noise), and no rate is stored on the line, so the current rate is accepted only when its tax reproduces the
 *     recorded tax within one minor unit, else refused;
 *   - nothing recorded (a caller that did not read it): the current rate, as before.
 * A reverse-charge or compound line that has diverged cannot be put back on a code safely: refused.
 */
function recordedLineRate(
  poLine: PurchaseInvoicePoLine,
  orderRate: Decimal,
  currency: string,
  candidates: ReadonlyArray<OrderRateCandidate> | undefined,
): { rate: Decimal; code: { taxType: string; taxRateId: string } | null } | null {
  const rateRow = poLine.taxRate
  if (!rateRow || poLine.totalForeign == null || poLine.taxForeign == null) return null
  const net = toDecimal(String(poLine.totalForeign))
  if (net.lte(0)) return null
  const recordedTax = toDecimal(String(poLine.taxForeign))
  const current = purchaseLineOwnRate(poLine, orderRate, false)
  const sku = poLine.product.sku
  const changed = (recordedPercent: string) => new PurchaseBillTaxRefusal(RATE_CHANGED_AFTER_ORDER_MESSAGE(sku, recordedPercent, current.times(100).toDecimalPlaces(4).toString()))
  if (net.gte(RECORDED_RATE_MIN_NET)) {
    const recordedRate = recordedTax.div(net)
    if (recordedRate.minus(current).abs().lte(RECORDED_RATE_TOLERANCE)) return null
    const snapped = recordedRate.toDecimalPlaces(4)
    const percent = snapped.times(100).toString()
    if (rateRow.reverseCharge || rateRow.isCompound || (rateRow.components?.length ?? 0) > 0) throw changed(percent)
    const code = resolveOrderRateTaxCode({ recordedRate: snapped, candidates: candidates ?? [], supplierDefault: null })
    if (!code) throw changed(percent)
    return { rate: snapped, code }
  }
  const unit = toDecimal(1).div(toDecimal(10).pow(currencyMinorUnitsOf(currency)))
  if (roundMoney(multiplyMoney(net, current), currency).minus(roundMoney(recordedTax, currency)).abs().lte(unit)) return null
  throw changed('not stated: the line is too small')
}

/** A new bill refuses a goods line whose linked rate has changed since the order was raised and cannot be put back on the rate it was recorded at. */
export const RATE_CHANGED_AFTER_ORDER_MESSAGE = (sku: string, recordedPercent: string, currentPercent: string): string => withLedgerCheck(
  `The VAT rate on the purchase order line for ${sku} has changed since the order was raised (recorded ${recordedPercent}%, now ${currentPercent}%), and no active purchase tax type carries the recorded rate, `
  + 'so the bill was not saved. Correct the line\'s tax rate on the purchase order, then try again.',
)

export function calculatePurchaseInvoice(params: {
  lines: PurchaseInvoiceInputLine[]
  fxRateToBase: number
  /**
   * The bill's currency. VAT is worked out PER LINE and rounded to this currency's minor unit, the way the ledger computes tax on an exclusive line, and the
   * header tax is the sum of those rounded line amounts (three lines of 0.03 at 20% are 0.01 each, 0.03, not 0.018). Defaults to a two-decimal currency.
   */
  currency?: string
  poReference: string
  /**
   * The order's recorded VAT rate (a fraction; null = none). It is the rate its vatable cost lines (freight, duty, handling) were
   * charged at, and what a FREIGHT order's lines are all taxed at. THERE IS NO BLENDED RATE: the bill's VAT is each billed line's
   * own rate on its own net (a goods line its rate, a vatable cost line this one), never `order tax / order subtotal` - the order's tax
   * includes the cost lines' VAT while its subtotal does not (100 of goods at 20% plus 50 of vatable freight is a blended 30%, 45 of
   * VAT instead of 30), and a part-billed mixed-rate order has no single rate at all.
   */
  poType?: string
  poTaxRatePercent?: number | string | null
  transitAccount: string
  /**
   * The tax type of the rate the ORDER was charged at (lib/domain/purchasing/order-rate-tax-code.ts), NOT the supplier's current default: it
   * is the code of every vatable cost line and of a goods line with no rate row, whose VAT is taken at `poTaxRatePercent`. Undefined when no
   * code can be shown to agree with that rate, which leaves those lines without a type (refused downstream).
   */
  fallbackTaxType?: string
  /**
   * Set when the rate the ORDER was charged at is itself inactive (lib/domain/purchasing/order-rate-tax-code.ts): a line that would take its VAT and code from the
   * order's rate (a vatable cost line, a goods line with no rate row, any line of a freight order) is then refused with this message. A booked line keeps its snapshot.
   */
  orderRateProblem?: string
  /**
   * Every purchase-usable tax rate (lib/domain/purchasing/order-rate-tax-code.ts), so a NEW goods line whose linked rate has changed since the order was raised can be put
   * back on the code of the rate it was RECORDED at. Without it such a line is refused instead of re-priced.
   */
  rateCandidates?: ReadonlyArray<OrderRateCandidate>
  /** The rate `fallbackTaxType` was read from, bound beside the code for the enqueue guard (lib/tax/retired-tax-code-guard.ts). */
  fallbackTaxRateId?: string
  /**
   * Accounting tax type to use when a line's resolved TaxRate has
   * reverseCharge=true. Falls back to the line's normal taxType (or
   * fallbackTaxType) when empty — defensive default so the bill still
   * posts even if the admin hasn't configured the swap yet.
   */
  reverseChargeTaxType?: string
  poLineById: Map<string, PurchaseInvoicePoLine>
  costLineById: Map<string, PurchaseInvoiceCostLine>
  /**
   * Per-event FX (switch `purchase_event_fx_rates_enabled`, lib/domain/purchasing/purchase-bill-fx.ts): split every goods line into its STOCK part,
   * the billed quantity at the PO goods unit cost (`stockUnitForeignByPoLine`, 4dp, coded to transit), and its PURCHASE PRICE VARIANCE part, the
   * rest of the line (quantity 1, coded to `ppvAccount`, the same tax treatment). Each part is taxed on its own, as the ledger taxes each bill line.
   * Absent = no split, exactly as before.
   */
  ppvSplit?: { stockUnitForeignByPoLine: ReadonlyMap<string, DecimalInput>; ppvAccount: string }
}): PurchaseInvoiceCalculation {
  assertPositiveFxRate(params.fxRateToBase)
  let ppvBaseSum = toDecimal(0)

  // Accumulate AP base/foreign totals in Decimal so the invoice header reconciles
  // to the sum of its stored line bases (cogs-audit scjz.59). Float division and
  // `+=` accumulation could drift the header a penny from its lines.
  let subtotalForeign = toDecimal(0)
  let subtotalBase = toDecimal(0)
  let taxForeignSum = toDecimal(0)
  const orderRate = toDecimal(params.poTaxRatePercent ?? 0)
  const currency = params.currency ?? 'GBP'
  const lineData: PurchaseInvoiceLineDraft[] = []
  const accountingLines: PurchaseInvoiceAccountingLine[] = []
  const lineTaxRates: PurchaseInvoiceLineTaxRate[] = []

  for (const line of params.lines) {
    if (line.kind === 'product') {
      const poLine = params.poLineById.get(line.poLineId)
      if (!poLine) throw new Error(`Unknown PO line ${line.poLineId}`)
      if (!Number.isFinite(line.qtyBilled) || line.qtyBilled <= 0) {
        throw new Error(`Invalid quantity for ${poLine.product.sku}`)
      }
      if (!Number.isFinite(line.unitCostForeign) || line.unitCostForeign < 0) {
        throw new Error(`Invalid unit cost for ${poLine.product.sku}`)
      }

      const totalForeign = rounded4(multiplyMoney(line.qtyBilled, line.unitCostForeign))
      const totalBase = rounded4(toDecimal(totalForeign).div(params.fxRateToBase))
      subtotalForeign = addMoney(subtotalForeign, totalForeign)
      subtotalBase = addMoney(subtotalBase, totalBase)
      const usesOrderRate = !poLine.taxRate || params.poType === 'FREIGHT'
      if (!line.booked && usesOrderRate && params.orderRateProblem) throw new PurchaseBillTaxRefusal(params.orderRateProblem)
      // A NEW goods line takes the rate its order line was RECORDED at, not the linked rate's current value (the rate editor refreshes the order lines of draft orders only).
      const recorded = line.booked || usesOrderRate ? null : recordedLineRate(poLine, orderRate, params.currency ?? 'GBP', params.rateCandidates)
      const lineRate = line.booked ? toDecimal(String(line.booked.rate)) : recorded ? recorded.rate : purchaseLineOwnRate(poLine, orderRate, params.poType === 'FREIGHT')
      // Per-event FX PPV split: the stock part at the PO goods unit cost, the rest is price variance (positive = the bill is dearer).
      const stockUnitInput = params.ppvSplit?.stockUnitForeignByPoLine.get(line.poLineId)
      if (params.ppvSplit && stockUnitInput === undefined) throw new Error(`No PO goods unit cost for ${poLine.product.sku} to split the bill line at`)
      const stockUnitForeign = stockUnitInput === undefined ? null : roundQuantity(stockUnitInput, 4)
      // Step 3b (LOW): a split line is sent as Quantity x UnitAmount with an exact LineAmount; Xero keeps at most 4 decimal places of a quantity, so a
      // quantity finer than that could not reproduce the amounts and is refused rather than sent (nothing is saved).
      if (stockUnitForeign && toDecimal(line.qtyBilled).decimalPlaces() > 4) {
        throw new PurchaseBillTaxRefusal(`The billed quantity ${line.qtyBilled} of ${poLine.product.sku} has more than 4 decimal places, which the accounting system cannot hold on a bill line `
          + 'split into its stock and price-variance parts. Bill a quantity with at most 4 decimal places.')
      }
      // The line's tax is the line's tax, split or not (MED-4): the stock part and the PPV part are sent with exact 2dp amounts and tax that add up to
      // the supplier's single line (amount rounded to the currency, tax on the line), so the Xero bill total and VAT equal the supplier's.
      const lineTax = roundMoney(multiplyMoney(totalForeign, lineRate), currency)
      taxForeignSum = addMoney(taxForeignSum, lineTax)
      const stockForeign = stockUnitForeign ? roundMoney(multiplyMoney(line.qtyBilled, stockUnitForeign), currency) : null
      const ppvForeign = stockForeign ? roundMoney(totalForeign, currency).sub(stockForeign) : null
      const stockTax = stockForeign ? roundMoney(multiplyMoney(stockForeign, lineRate), currency) : null
      if (stockForeign) {
        const stockBase = roundQuantity(stockForeign.div(params.fxRateToBase), 4)
        ppvBaseSum = ppvBaseSum.add(toDecimal(totalBase).sub(stockBase))
      }

      lineData.push({
        id: line.id,
        poLineId: line.poLineId,
        costLineId: null,
        description: null,
        qtyBilled: line.qtyBilled,
        unitCostForeign: line.unitCostForeign,
        totalForeign,
        totalBase,
        ...(stockUnitForeign ? { stockUnitForeign: stockUnitForeign.toNumber() } : {}),
      })
      // A line with its own rate posts on that rate's code (blank when unmapped: refused downstream). Only a line with NO rate row follows the order's
      // recorded rate, and so its code - never an unmapped own rate falling back to a code of a different rate.
      const baseTaxType = recorded?.code ? recorded.code.taxType : poLine.taxRate ? poLine.taxRate.accountingTaxType : params.fallbackTaxType
      const productTaxType = line.booked
        ? (line.booked.taxType ?? undefined)
        : resolvePurchaseLineTaxType({
          baseTaxType,
          reverseCharge: poLine.taxRate?.reverseCharge,
          reverseChargePurchaseTaxType: params.reverseChargeTaxType,
        })
      const productRateId = line.booked ? (line.booked.taxRateId ?? undefined) : recorded?.code ? recorded.code.taxRateId : (poLine.taxRate?.id ?? params.fallbackTaxRateId)
      const productReverseCharge = line.booked ? line.booked.reverseCharge : !!poLine.taxRate?.reverseCharge
      lineTaxRates.push({
        description: `PO ${params.poReference} line`, taxType: productTaxType, rate: lineRate.toNumber(), checkable: !productReverseCharge,
        taxRateId: productRateId, reverseCharge: productReverseCharge,
      })
      const taxFields = {
        taxType: productTaxType,
        // A NONE that came out of the line's own (or the supplier's default) rate is that rate's decision, so it names its kind; a blank
        // is left blank and refused by the poster.
        ...(noVatRateKind(productTaxType) ? { noTaxKind: noVatRateKind(productTaxType) } : {}),
        // The rate that code was read from (never sent), with the basis it was derived on: the line's own rate is a purchase goods line (reverse-charge swap), the supplier default is plain.
        ...(line.booked
          ? rateBinding(line.booked.taxRateId, 'purchase_line')
          : recorded?.code ? rateBinding(recorded.code.taxRateId, 'plain')
          : poLine.taxRate?.id ? rateBinding(poLine.taxRate.id, 'purchase_line') : rateBinding(params.fallbackTaxRateId, 'plain')),
      }
      const hasPpvLine = Boolean(params.ppvSplit && ppvForeign && !ppvForeign.isZero())
      // Reverse charge: the ledger works the self-assessed tax out itself; no amount is imposed.
      const sendsTax = stockTax !== null && !productReverseCharge
      accountingLines.push({
        description: `PO ${params.poReference} line`,
        quantity: line.qtyBilled,
        unitAmount: stockUnitForeign ? stockUnitForeign.toNumber() : rounded4(line.unitCostForeign),
        accountCode: params.transitAccount,
        ...taxFields,
        ...(stockForeign ? { lineAmount: stockForeign.toNumber() } : {}),
        ...(sendsTax ? { taxAmount: (hasPpvLine ? stockTax! : lineTax).toNumber() } : {}),
      })
      if (params.ppvSplit && hasPpvLine && ppvForeign) {
        accountingLines.push({
          description: `PO ${params.poReference} ${poLine.product.sku}: price difference to the order`,
          quantity: 1,
          unitAmount: ppvForeign.toNumber(),
          accountCode: params.ppvSplit.ppvAccount,
          ...taxFields,
          lineAmount: ppvForeign.toNumber(),
          ...(sendsTax ? { taxAmount: lineTax.sub(stockTax!).toNumber() } : {}),
        })
      }
      continue
    }

    const costLine = params.costLineById.get(line.costLineId)
    if (!costLine) throw new Error(`Unknown cost line ${line.costLineId}`)
    if (!Number.isFinite(line.amountForeign) || line.amountForeign <= 0) {
      throw new Error(`Invalid amount for ${costLine.description}`)
    }

    const description = optionalText(line.description ?? costLine.description) ?? costLine.description
    const totalForeign = rounded4(line.amountForeign)
    const totalBase = rounded4(toDecimal(totalForeign).div(params.fxRateToBase))
    subtotalForeign = addMoney(subtotalForeign, totalForeign)
    subtotalBase = addMoney(subtotalBase, totalBase)
    if (!line.booked && costLine.vatable && params.orderRateProblem) throw new PurchaseBillTaxRefusal(params.orderRateProblem)
    const costRate = line.booked ? toDecimal(String(line.booked.rate)) : costLine.vatable ? orderRate : toDecimal(0)
    const costTaxType: string | undefined = line.booked ? (line.booked.taxType ?? undefined) : costLine.vatable ? params.fallbackTaxType : 'NONE'
    const costRateId = line.booked ? (line.booked.taxRateId ?? undefined) : costLine.vatable ? params.fallbackTaxRateId : undefined
    taxForeignSum = addMoney(taxForeignSum, roundMoney(multiplyMoney(totalForeign, costRate), currency))

    lineData.push({
      id: line.id,
      poLineId: null,
      costLineId: line.costLineId,
      description,
      qtyBilled: 1,
      unitCostForeign: totalForeign,
      totalForeign,
      totalBase,
    })
    lineTaxRates.push({ description, taxType: costTaxType, rate: costRate.toNumber(), checkable: true, taxRateId: costRateId, reverseCharge: false })
    accountingLines.push({
      description,
      quantity: 1,
      unitAmount: totalForeign,
      accountCode: params.transitAccount,
      // A vatable cost line takes the supplier's default type, and REFUSES downstream when there is none; a cost line the order flags as
      // not vatable is a decided No VAT. Neither is a default.
      taxType: costTaxType,
      ...(costLine.vatable
        ? (noVatRateKind(costTaxType) ? { noTaxKind: noVatRateKind(costTaxType) } : {})
        : { noTaxKind: 'cost-not-vatable' as const }),
      ...rateBinding(costRateId, 'plain'),
    })
  }

  // The header tax is the sum of each billed line's own tax, each already rounded to the currency's minor unit (as the ledger does), so the header, the
  // total and the base figure are all recomputed from the rounded lines.
  const taxForeign = rounded4(taxForeignSum)
  const taxBase = rounded4(toDecimal(taxForeign).div(params.fxRateToBase))

  return {
    lineData,
    accountingLines,
    lineTaxRates,
    subtotalForeign: rounded4(subtotalForeign),
    subtotalBase: rounded4(subtotalBase),
    taxForeign,
    taxBase,
    totalForeign: rounded4(addMoney(subtotalForeign, taxForeign)),
    totalBase: rounded4(addMoney(subtotalBase, taxBase)),
    ppvBase: rounded4(ppvBaseSum),
    transitBase: rounded4(toDecimal(rounded4(subtotalBase)).sub(rounded4(ppvBaseSum))),
  }
}

export function buildPurchaseInvoiceAccountingPayload(params: {
  accountingInvoiceId?: string | null
  poReference: string
  contactName: string | null | undefined
  date: string
  dueDate?: string | null
  currency: string
  fxRateToBase: number
  reference?: string | null
  lines: PurchaseInvoiceAccountingLine[]
  supplierInvoicePath?: string | null
}): PurchaseInvoiceAccountingPayload {
  return {
    accountingInvoiceId: params.accountingInvoiceId ?? undefined,
    // THE SUPPLIER'S NUMBER GOES IN InvoiceNumber; OUR PO REFERENCE GOES IN Reference (o3d-6l3).
    //
    // These were the wrong way round, and it destroyed data. Xero's POST /Invoices UPSERTS on
    // InvoiceNumber, so sending our PO reference — identical for every bill raised against that
    // PO — meant the second instalment did not create a bill: it OVERWROTE the first and returned
    // its InvoiceID. Two GBP 25 bills became one GBP 25 bill carrying the later reference, with
    // no error on either side, while the IMS recorded both as SYNCED. Payables understated by
    // every instalment but the last. Proven against the live ledger: the invoice bill #1 claimed
    // came back holding bill #2's reference.
    //
    // The supplier's invoice number is rarely reused, so this makes the collision rare — but NOT
    // impossible, and the earlier claim that it is "unique by nature" was too strong: Xero
    // documents ACCPAY InvoiceNumber as NON-unique, because suppliers number their own documents.
    // A supplier reusing "123", or a buyer typing it twice, would collide identically. What
    // actually removes the failure mode is pushPurchaseBill using PUT (create-only) rather than
    // POST (update-or-create) — see bills.ts. This mapping fixes the semantics; PUT fixes the
    // consequence of getting them wrong. When the supplier number is absent
    // (the field is optional) InvoiceNumber is simply omitted, which is both honest and safe:
    // Xero cannot upsert on a value that is not there. The PO reference stays on the bill as
    // Reference, so the ledger-side trail back to the PO survives either way.
    invoiceNumber: params.reference?.trim() || undefined,
    contactName: params.contactName ?? 'Unknown Supplier',
    date: params.date,
    dueDate: params.dueDate ?? undefined,
    currency: params.currency,
    // o3d-q0x56.3: the PO's STORED booked rate, or absent (a foreign bill without one is refused at the enqueue and at the connector).
    currencyRateToBase: usableStoredFxRate(params.fxRateToBase)?.toNumber(),
    reference: params.poReference,
    lines: params.lines,
    supplierInvoicePath: params.supplierInvoicePath ?? undefined,
  }
}

export function validatePurchaseInvoiceLineLimits(params: {
  lineData: PurchaseInvoiceLineDraft[]
  alreadyBilledLines: ExistingPurchaseInvoiceLine[]
  poLineById: Map<string, PurchaseInvoiceBillablePoLine>
  costLineById: Map<string, PurchaseInvoiceCostLine>
  /**
   * When false (the default), product lines may only be billed up to the
   * received quantity — the three-way match control (PO ↔ receipt ↔ bill).
   * When true, billing is capped at the ordered quantity instead, intended
   * for prepaid / deposit suppliers (Supplier.prepaid) that legitimately
   * bill before goods arrive.
   *
   * The cap only relaxes to the ordered quantity when a PO line has a known
   * qtyReceived; lines whose qtyReceived is undefined (legacy callers that
   * don't select it) always fall back to the ordered-quantity cap regardless
   * of this flag, preserving prior behaviour.
   */
  allowBillBeforeReceipt?: boolean
  /**
   * Quantities already on the invoice being EDITED, keyed by poLineId.
   * Grandfathers existing billing: a line that was legitimately billed under
   * the policy in force at creation (e.g. the supplier was prepaid then, or
   * goods were later returned) stays editable at up to its current quantity
   * even if today's cap is lower. Only INCREASES beyond the grandfathered
   * quantity must satisfy the current cap. The ordered quantity remains a
   * hard ceiling in all cases.
   */
  grandfatheredQtyByPoLineId?: Map<string, number>
}): void {
  const alreadyProductByLine = new Map<string, number>()
  const alreadyCostByLine = new Map<string, number>()

  for (const existingLine of params.alreadyBilledLines) {
    if (existingLine.poLineId) {
      alreadyProductByLine.set(
        existingLine.poLineId,
        (alreadyProductByLine.get(existingLine.poLineId) ?? 0) + Number(existingLine.qtyBilled),
      )
    }
    if (existingLine.costLineId) {
      alreadyCostByLine.set(
        existingLine.costLineId,
        (alreadyCostByLine.get(existingLine.costLineId) ?? 0) + Number(existingLine.totalForeign),
      )
    }
  }

  // The same PO line (or cost line) repeated inside ONE request counts cumulatively: each entry is checked against what earlier
  // bills AND earlier entries of this request already take, or two entries that each fit would together bill past the cap.
  const requestProductByLine = new Map<string, number>()
  const requestCostByLine = new Map<string, number>()

  for (const line of params.lineData) {
    if (line.poLineId) {
      const poLine = params.poLineById.get(line.poLineId)
      if (!poLine) throw new Error(`Unknown PO line ${line.poLineId}`)
      const alreadyBilled = alreadyProductByLine.get(line.poLineId) ?? 0
      const earlierInRequest = requestProductByLine.get(line.poLineId) ?? 0
      const already = alreadyBilled + earlierInRequest
      requestProductByLine.set(line.poLineId, earlierInRequest + Number(line.qtyBilled))
      // Closed units that were never billed cannot be billed any more.
      const orderedQty = purchaseOrderLineBillableOrderedQty({ qty: Number(poLine.qty), qtyClosedShort: poLine.qtyClosedShort, qtyClosedBilled: poLine.qtyClosedBilled }).toNumber()
      const closedUnbilled = roundQuantity(subtractMoney(toDecimal(poLine.qtyClosedShort), toDecimal(poLine.qtyClosedBilled)), 4).toNumber()
      // Three-way match: cap at the NET received quantity (received − returned)
      // unless the supplier is prepaid (allowBillBeforeReceipt). Goods returned
      // to the supplier before invoicing are not billable. Fall back to the
      // ordered quantity when qtyReceived is unknown (un-migrated caller).
      // Clamp the net into [0, ordered] so anomalous data (negative returns)
      // can never EXPAND the billable quantity beyond what was ordered.
      const receivedKnown = poLine.qtyReceived !== undefined && poLine.qtyReceived !== null
      const netReceived = Math.min(
        orderedQty,
        purchaseOrderLineKeptQty({
          qtyReceived: Number(poLine.qtyReceived ?? 0),
          qtyReturned: Number(poLine.qtyReturned ?? 0),
          qtyReopened: poLine.qtyReopened,
          qtyReplaced: poLine.qtyReplaced,
          qtyClosedBilled: poLine.qtyClosedBilled,
        }).toNumber(),
      )
      const grandfathered = params.grandfatheredQtyByPoLineId?.get(line.poLineId) ?? 0
      const credited = Math.max(0, Math.min(poLine.qtyCredited ?? 0, alreadyBilled + grandfathered))
      const policyCap = (!params.allowBillBeforeReceipt && receivedKnown)
        ? purchaseBillQtyCap({ qty: orderedQty, qtyKept: netReceived, qtyClosedShort: 0, qtyClosedBilled: 0, qtyCredited: credited }, alreadyBilled + grandfathered, false)
        : orderedQty
      // Grandfather: when editing an existing bill, quantities billed under
      // the policy in force at creation stay valid; only increases beyond the
      // grandfathered quantity have to satisfy today's policy cap. Never
      // above the ordered quantity.
      const effectiveCap = Math.min(orderedQty, Math.max(policyCap, alreadyBilled + grandfathered))
      if (already + line.qtyBilled > effectiveCap + 1e-6) {
        // A prepaid supplier is capped at what was ordered, and a credit frees nothing there: say nothing about one.
        const creditedNote = credited > 0 && !params.allowBillBeforeReceipt ? `, ${credited} of them credited by the supplier` : ''
        const billedSoFar = already > 0 ? ` (${already} already billed${creditedNote})` : ''
        // With credited units the gross cap can reach the ordered quantity while what is kept is still below it: say "net received" then too.
        if (closedUnbilled > 0 && already + line.qtyBilled <= Number(poLine.qty) + 1e-6 && effectiveCap >= orderedQty) {
          throw new Error(`${closedUnbilled} ${closedUnbilled === 1 ? 'unit' : 'units'} of ${poLine.product.sku} ${closedUnbilled === 1 ? 'was' : 'were'} closed as missing and cannot be billed. Undo that first.`)
        }
        const reason = (!params.allowBillBeforeReceipt && receivedKnown && (effectiveCap < orderedQty || (credited > 0 && netReceived < orderedQty)))
          ? `exceeds net received qty ${netReceived}${billedSoFar} — only received, un-returned goods can be billed`
          : `exceeds remaining qty${billedSoFar}`
        throw new Error(`Line ${poLine.product.sku} ${reason}${poLine.creditHint && !params.allowBillBeforeReceipt ? `. ${poLine.creditHint}` : ''}`)
      }
    }
    if (line.costLineId) {
      const costLine = params.costLineById.get(line.costLineId)
      if (!costLine) throw new Error(`Unknown cost line ${line.costLineId}`)
      const earlierInRequest = requestCostByLine.get(line.costLineId) ?? 0
      const already = (alreadyCostByLine.get(line.costLineId) ?? 0) + earlierInRequest
      requestCostByLine.set(line.costLineId, earlierInRequest + Number(line.totalForeign))
      if (already + line.totalForeign > Number(costLine.amountForeign) + 1e-4) {
        throw new Error(`Cost line "${costLine.description}" exceeds remaining amount`)
      }
    }
  }
}

/**
 * The order lines as `validatePurchaseInvoiceLineLimits` judges them: each with the units posted supplier credits cover. Call it with
 * the credit notes read under the purchase order's lock.
 */
export function withSupplierCreditUnits<L extends PurchaseInvoiceBillablePoLine & { id: string }>(
  lines: ReadonlyArray<L>,
  creditNotes: ReadonlyArray<CreditNoteUnitsRow>,
): Map<string, L> {
  const units = orderCreditUnits(creditNotes)
  const handPosted = creditNotes.some((note) => !note.isReturnGenerated && !isShortClosingCredit(note) && note.status === 'POSTED')
  return new Map(lines.map((line) => {
    const qtyCredited = creditedUnitsOfLine(units.posted.get(line.id), line)
    const uncredited = creditedUnitsOfLine(Number.MAX_SAFE_INTEGER, line) - qtyCredited
    let creditHint: string | undefined
    if (uncredited > 0 && units.draft.has(line.id)) {
      creditHint = 'A draft supplier credit note for returned goods is not posted yet: the units it covers can be billed once it is posted'
        // With a posted hand-entered note on the order that draft may duplicate it, and then stays as it is.
        + (handPosted ? '. It stays unposted if a posted hand-entered credit note already covers them; then ask Finance about the rest of the supplier\'s bill' : '')
    } else if (uncredited > 0 && units.postedWithoutUnits) {
      creditHint = 'A posted supplier credit note on this order does not say how many units it covers, so it frees none to be billed again. '
        + 'Bill what is offered here. Then ask Finance to check whether the accounting system already has the rest of the supplier\'s bill, and to add it there only if it does not'
    }
    return [line.id, { ...line, qtyCredited, ...(creditHint ? { creditHint } : {}) }]
  }))
}

export function purchaseInvoiceLineChangeSnapshot(line: PurchaseInvoiceLineDraft | PurchaseInvoiceEditLine): PurchaseInvoiceEditLine {
  return {
    id: line.id ?? '',
    description: optionalText(line.description),
    qtyBilled: line.qtyBilled,
    unitCostForeign: line.unitCostForeign,
    totalForeign: line.totalForeign,
  }
}

function sortedLines(lines: PurchaseInvoiceEditLine[]): PurchaseInvoiceEditLine[] {
  return [...lines].sort((a, b) => a.id.localeCompare(b.id))
}

export function hasPurchaseInvoiceEditChanges(params: {
  existingHeader: PurchaseInvoiceEditHeader
  nextHeader: PurchaseInvoiceEditHeader
  existingLines: PurchaseInvoiceEditLine[]
  nextLines: PurchaseInvoiceEditLine[]
}): boolean {
  return JSON.stringify(params.existingHeader) !== JSON.stringify(params.nextHeader)
    || JSON.stringify(sortedLines(params.existingLines)) !== JSON.stringify(sortedLines(params.nextLines))
}

export function buildPurchaseInvoiceUpdateIdempotencyKey(params: {
  invoiceId: string
  accountingInvoiceId: string
  payload: Record<string, unknown>
}): string {
  return accountingPayloadKey(
    `purchase-invoice-update:${params.invoiceId}:${params.accountingInvoiceId}`,
    params.payload,
  )
}


// ---------------------------------------------------------------------------
// The order changed between reading it and locking it
// ---------------------------------------------------------------------------

/** Shown to the operator when `createInvoice` finds the order or its cost lines edited after it read them. Nothing was saved. */
export const PURCHASE_INVOICE_INPUTS_CHANGED_MESSAGE =
  'This purchase order or its cost lines were changed while the bill was being prepared, so the bill was not saved. Reload the order and create the bill again.'

export class PurchaseInvoiceInputsChangedError extends Error {
  constructor() {
    super(PURCHASE_INVOICE_INPUTS_CHANGED_MESSAGE)
    this.name = 'PurchaseInvoiceInputsChangedError'
  }
}

type Numeric = number | string | { toString(): string }
export type PurchaseInvoiceTaxInputs = {
  fxRateToBase: Numeric
  type: string
  taxRatePercent: Numeric | null
  taxForeign: Numeric
  subtotalForeign: Numeric
  costLines: Array<{ id: string; description: string; amountForeign: Numeric; vatable: boolean }>
}

const sameNumber = (a: Numeric | null, b: Numeric | null) =>
  a === null || b === null ? a === b : toDecimal(a.toString()).eq(toDecimal(b.toString()))

/**
 * Whether anything `calculatePurchaseInvoice` consumed differs between the unlocked read the bill was calculated
 * from and the same rows re-read under the invoice transaction's locks: the order's rate, VAT figures and recorded
 * rate, and each cost line's amount, description and vatable flag (a cost line that appeared or vanished counts).
 */
export function purchaseInvoiceInputsChanged(before: PurchaseInvoiceTaxInputs, locked: PurchaseInvoiceTaxInputs): boolean {
  if (before.type !== locked.type) return true
  if (!sameNumber(before.fxRateToBase, locked.fxRateToBase)) return true
  if (!sameNumber(before.taxRatePercent, locked.taxRatePercent)) return true
  if (!sameNumber(before.taxForeign, locked.taxForeign)) return true
  if (!sameNumber(before.subtotalForeign, locked.subtotalForeign)) return true
  if (before.costLines.length !== locked.costLines.length) return true
  const lockedById = new Map(locked.costLines.map((line) => [line.id, line]))
  return before.costLines.some((line) => {
    const now = lockedById.get(line.id)
    return !now || now.vatable !== line.vatable || now.description !== line.description || !sameNumber(line.amountForeign, now.amountForeign)
  })
}

/** The SHARED check for `createInvoice` and `updateInvoice`: throws `PurchaseInvoiceInputsChangedError` if the locked re-read differs. */
export function assertPurchaseInvoiceInputsUnchanged(before: PurchaseInvoiceTaxInputs, locked: PurchaseInvoiceTaxInputs): void {
  if (purchaseInvoiceInputsChanged(before, locked)) throw new PurchaseInvoiceInputsChangedError()
}

/** Refusal for an edit that would recompute an order's lines, totals, VAT or exchange rate while a bill exists against it. */
export const PO_BILLED_FIGURES_EDIT_MESSAGE =
  'This purchase order already has a bill, so its lines, costs, VAT or exchange rate cannot be changed: the bill would keep the old figures. Correct or credit the bill first.'


/**
 * THE TAX TREATMENT EACH LINE OF AN EXISTING BILL WAS BOOKED WITH: the same code and rate `calculatePurchaseInvoice` gave it (a goods line its own
 * rate row's code and rate, a line with no rate row the order's recorded rate and its code, a vatable cost line the order's rate and code, a non-vatable
 * cost line No VAT). A supplier credit note against the bill mirrors THESE, never the supplier's current default type.
 */
export type BilledLineTaxTreatment = {
  taxType: string | undefined
  rate: number
  taxRateId?: string
  reverseCharge: boolean
  /** The line's net, for the check that a legacy reconstruction reproduces the bill's recorded VAT. */
  net: number
  /** True when the treatment was RECONSTRUCTED from the order's current rates (a line booked before the snapshot existed), false when it is the booked snapshot. */
  legacy: boolean
  /**
   * The rate the order line RECORDED when it was priced (its stored tax over its stored net, a fraction), for a reconstructed goods line whose stored net is large enough
   * to state it. The order's stored line tax is not refreshed when a rate is changed on a non-draft order, so it is the rate the line was booked at: a reconstruction that
   * disagrees with it is on a rate that has changed since.
   */
  recordedRate?: number
}

/** What the bill line row stores of its booked treatment (the five snapshot columns). */
export type BilledLineSnapshotColumns = {
  taxBookedAt?: Date | string | null
  taxType?: string | null
  taxRateValue?: unknown
  taxRateId?: string | null
  taxReverseCharge?: boolean | null
}

/** The booked treatment of a stored bill line, or null for a line booked before the snapshot existed. */
export function bookedTaxFromLine(line: BilledLineSnapshotColumns): BookedLineTax | null {
  if (!line.taxBookedAt) return null
  // A blank booked type is NOT booked (a snapshot that froze "undecided"): the line is re-derived from today's mapping on the next edit or credit.
  if (!line.taxType || line.taxType.trim() === '') return null
  return { taxType: line.taxType ?? null, rate: line.taxRateValue == null ? 0 : String(line.taxRateValue), taxRateId: line.taxRateId ?? null, reverseCharge: line.taxReverseCharge === true }
}

/** The snapshot columns to write for a booked line (`lineTaxRates` of `calculatePurchaseInvoice`, one entry per line). */
export function snapshotColumnsFor(line: PurchaseInvoiceLineTaxRate, bookedAt: Date): { taxType: string | null; taxRateValue: number | null; taxRateId: string | null; taxReverseCharge: boolean | null; taxBookedAt: Date | null } {
  // NEVER store a blank snapshot: a line whose type is undecided is left unbooked, so a later edit re-derives it.
  if (!line.taxType || line.taxType.trim() === '') return { taxType: null, taxRateValue: null, taxRateId: null, taxReverseCharge: null, taxBookedAt: null }
  return { taxType: line.taxType ?? null, taxRateValue: line.rate, taxRateId: line.taxRateId ?? null, taxReverseCharge: line.reverseCharge, taxBookedAt: bookedAt }
}

export function billLineTaxTreatments(params: {
  billLines: ReadonlyArray<{ poLineId: string | null; costLineId: string | null; totalForeign?: unknown } & BilledLineSnapshotColumns>
  poLineById: Map<string, PurchaseInvoicePoLine>
  costLineById: Map<string, { vatable: boolean }>
  poType?: string
  poTaxRatePercent?: number | string | null
  /** The code (and its rate id) of the rate the order was charged at (lib/domain/purchasing/order-rate-tax-code.ts). */
  orderRateTaxType?: string
  orderRateTaxRateId?: string
  /** The configured reverse-charge purchase tax type, for the swap of a RECONSTRUCTED reverse-charge line (a booked line already carries the swapped code). */
  reverseChargeTaxType?: string | null
}): BilledLineTaxTreatment[] {
  const orderRate = toDecimal(params.poTaxRatePercent ?? 0)
  return params.billLines.map((line) => {
    const net = Number(line.totalForeign ?? 0)
    const booked = bookedTaxFromLine(line)
    if (booked) {
      return { taxType: booked.taxType ?? undefined, rate: Number(booked.rate), taxRateId: booked.taxRateId ?? undefined, reverseCharge: booked.reverseCharge, net, legacy: false }
    }
    if (line.poLineId) {
      const poLine = params.poLineById.get(line.poLineId)
      if (!poLine) return { taxType: undefined, rate: 0, reverseCharge: false, net, legacy: true }
      const recordedNet = Number(poLine.totalForeign ?? 0)
      const recordedRate = poLine.totalForeign != null && poLine.taxForeign != null && recordedNet >= RECORDED_RATE_MIN_NET
        ? toDecimal(String(poLine.taxForeign)).div(recordedNet).toNumber()
        : undefined
      return {
        recordedRate,
        taxType: poLine.taxRate
          ? resolvePurchaseLineTaxType({ baseTaxType: poLine.taxRate.accountingTaxType, reverseCharge: poLine.taxRate.reverseCharge, reverseChargePurchaseTaxType: params.reverseChargeTaxType })
          : params.orderRateTaxType,
        rate: purchaseLineOwnRate(poLine, orderRate, params.poType === 'FREIGHT').toNumber(),
        taxRateId: poLine.taxRate ? poLine.taxRate.id : params.orderRateTaxRateId,
        reverseCharge: !!poLine.taxRate?.reverseCharge,
        net,
        legacy: true,
      }
    }
    const vatable = line.costLineId ? params.costLineById.get(line.costLineId)?.vatable === true : false
    return vatable
      ? { taxType: params.orderRateTaxType, rate: orderRate.toNumber(), taxRateId: params.orderRateTaxRateId, reverseCharge: false, net, legacy: true }
      : { taxType: 'NONE', rate: 0, reverseCharge: false, net, legacy: true }
  })
}

/** A stored line tax is rounded to four places, so it only states a rate once the line's net is at least this large (a smaller line would put the rate within rounding noise). */
const RECORDED_RATE_MIN_NET = 1
/** A rate read back from a line's stored tax over its stored net is accepted within this (four-place rounding of the tax on a net of at least RECORDED_RATE_MIN_NET, plus a margin). */
const RECORDED_RATE_TOLERANCE = 0.0002

/**
 * DOES A RECONSTRUCTION REPRODUCE WHAT THE BILL RECORDED? A line booked before the snapshot existed can only be re-derived from the order's CURRENT rates, which may have
 * changed since. The reconstruction is accepted only when BOTH hold; otherwise the original treatment cannot be established and the caller refuses:
 *   1. DOCUMENT LEVEL: priced line by line the way the bill is (each line's VAT rounded to the currency's minor unit), it adds up to the VAT the bill's header recorded within
 *      ONE minor unit IN TOTAL, not a unit per line (a per-line allowance would let a hundred-line bill accept a completely different rate);
 *   2. LINE LEVEL, where the line states it: a reconstructed goods line's rate must reproduce the rate its order line RECORDED when it was priced (`recordedRate`).
 * A line with no recorded tax relies on the header check alone.
 */
export function legacyTreatmentsReproduceBillTax(params: { treatments: ReadonlyArray<BilledLineTaxTreatment>; billTaxForeign: DecimalInput; currency: string }): boolean {
  let sum = toDecimal(0)
  for (const t of params.treatments) sum = addMoney(sum, roundMoney(multiplyMoney(t.net, t.rate), params.currency))
  const unit = toDecimal(1).div(toDecimal(10).pow(currencyMinorUnitsOf(params.currency)))
  if (sum.minus(toDecimal(params.billTaxForeign)).abs().gt(unit)) return false
  return params.treatments.every((t) => t.recordedRate === undefined || Math.abs(t.rate - t.recordedRate) <= RECORDED_RATE_TOLERANCE)
}

function currencyMinorUnitsOf(currency: string): number {
  return roundMoney(1.23456789, currency).decimalPlaces()
}

/** The refusal text for a bill with a legacy line the order's current rates cannot reproduce. */
export const LEGACY_BILL_TAX_AMBIGUOUS_MESSAGE = withLedgerCheck(
  'This bill was booked before its tax treatment was recorded, and the purchase order\'s VAT rates no longer reproduce the VAT the bill recorded, so its tax cannot be '
  + 'worked out safely. Re-save the bill (Edit bill, then Save) to record its tax treatment at the order\'s current rates, then try again.',
)
