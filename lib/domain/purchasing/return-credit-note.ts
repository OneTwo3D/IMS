import {
  addMoney,
  multiplyMoney,
  roundMoney,
  roundQuantity,
  subtractMoney,
  toDecimal,
  type Decimal,
  type DecimalInput,
} from '@/lib/domain/math/decimal'
import { purchaseOrderLineCreditableReturnedQty, purchaseOrderLineKeptQty, type PoLineQty } from '@/lib/domain/inventory/po-line-landed-quantity'
import { ownLineVat, unroundedGross, type ShortCreditBill } from '@/lib/domain/purchasing/short-closing-credit'
import { supplierCreditNoteAmountBase } from '@/lib/domain/purchasing/supplier-credit-note-amount'

// ---------------------------------------------------------------------------
// Auto-draft supplier credit note for goods returned from a billed PO
//
// Returning goods that were billed leaves the AP liability standing at the full
// amount. This computes the DRAFT supplier credit note to raise so the books
// reflect that the supplier owes us for the returned goods — netting any credit
// notes already recorded (so repeated returns each top the credit up to the
// over-billed total rather than double-crediting).
//
// Invoice LINES are stored NET (ex-VAT); the credit note amount is GROSS
// (tax-inclusive — `lineAmountsIncludeTax: true` on the Xero payload, and the
// over-credit cap is the bill's gross total). So the net over-billed value of each
// line takes that line's own VAT on a bill with more than one rate (the rule of
// closed missing units, short-closing-credit.ts), else the chosen bill's gross/net
// ratio, and is capped to that bill's remaining creditable amount.
// ---------------------------------------------------------------------------

export type ReturnCreditNoteBillLine = {
  poLineId: string | null
  qtyBilled: DecimalInput
  /** Line NET value in the PO/bill foreign currency (ex-VAT). */
  totalForeign: DecimalInput
  /** The VAT rate the line was booked with, and whether it is reverse charge. */
  taxRateValue?: DecimalInput | null
  taxReverseCharge?: boolean | null
}

export type ReturnCreditNoteBill = {
  invoiceId: string
  /** Bill NET subtotal (ex-VAT), foreign. Used to derive the gross-up ratio. */
  subtotalForeign: DecimalInput
  /** Bill GROSS total (incl-VAT), foreign. The over-credit ceiling. */
  totalForeign: DecimalInput
  /**
   * What is OWED to the supplier on the bill (lib/domain/purchasing/bill-net-payable.ts): the stored gross total less the VAT of its reverse-charge lines, which the bill accounts
   * for itself. The credit is grossed up to, and capped at, this figure, not the stored total. Omitted = the stored total (a bill with no reverse-charge line).
   */
  netPayableForeign?: DecimalInput
  fxRateToBase: DecimalInput
  /**
   * Sum of amountForeign of ALL credit notes recorded against this bill (manual +
   * return-generated). Used only as the over-credit CAP — the bill can never be
   * credited beyond its gross across every credit note.
   */
  alreadyCreditedForeign: DecimalInput
  /**
   * Sum of amountForeign of RETURN-generated credit notes recorded against this
   * bill. The return-credit top-up nets against THIS (not the all-credits sum) so
   * a manual allowance can't silently suppress return credit.
   */
  alreadyReturnCreditedForeign: DecimalInput
  createdAt: number
  lines: ReturnCreditNoteBillLine[]
}

export type ReturnCreditNotePoLine = {
  poLineId: string
  qtyReceived: DecimalInput
  /** Cumulative returned quantity AFTER the current return is applied. */
  qtyReturned: DecimalInput
  qtyReopened: PoLineQty
  qtyReplaced: PoLineQty
  qtyClosedShort: PoLineQty
  qtyClosedBilled: PoLineQty
}

export type ReturnCreditNoteDraft = {
  invoiceId: string
  /** Incremental GROSS credit to record now, PO/bill foreign currency. */
  amountForeign: number
  /** amountForeign × the bill's fx rate, base currency. */
  amountBase: number
  fxRateToBase: number
  /**
   * The units of each order line this credit is for, to be stored with it. Present only when `coveredUnits` was given and the draft is
   * not cut short: a credit for less than is owed cannot say which units it pays for.
   */
  returnedUnits?: Record<string, string>
}

export type ReturnCreditNoteComputation = {
  /** The credit note to auto-create now, or null when there's nothing to create. */
  draft: ReturnCreditNoteDraft | null
  /**
   * GROSS return credit (bill foreign currency) the over-billing warrants but
   * that could NOT be auto-created because existing credit notes (e.g. manual
   * allowances) already consumed the bill's creditable capacity. > 0 means
   * finance should review and raise the remainder manually.
   */
  suppressedForeign: number
  /** Units are over-billed on more than one bill, so no draft was worked out. */
  severalBills?: boolean
  /** With a hand-entered credit note on the order: units returned earlier that no return credit records, so may still be owed. */
  earlierUnitsUnpaid?: boolean
  /** An earlier return credit that records no units made this draft smaller than the current return alone, or left none. */
  earlierCreditCounted?: boolean
}

const EPSILON = 0.0001

/** One minor unit of the currency for each of `lines` lines: as far as rounding line by line can move a total. */
export function roundingSlack(currency: string, lines: number): Decimal {
  return multiplyMoney(toDecimal(1).div(toDecimal(10).pow(roundMoney('1.23456789', currency).decimalPlaces())), lines)
}

/** The units a return credit records, as their net on the bill it is against. Null when one of them is not on that bill. */
export function returnCreditPieces(
  lines: ReadonlyArray<ReturnCreditNoteBillLine>,
  units: ReadonlyMap<string, number> | null,
): Array<{ poLineId: string; netForeign: Decimal }> | null {
  if (!units || units.size === 0) return null
  const pieces: Array<{ poLineId: string; netForeign: Decimal }> = []
  for (const [poLineId, qty] of units) {
    const own = lines.filter((line) => line.poLineId === poLineId)
    const billed = own.reduce((sum, line) => addMoney(sum, line.qtyBilled), toDecimal(0))
    if (!billed.gt(0)) return null
    const net = own.reduce((sum, line) => addMoney(sum, line.totalForeign), toDecimal(0))
    pieces.push({ poLineId, netForeign: multiplyMoney(net, qty).div(billed) })
  }
  return pieces
}

/**
 * Whether a return credit's amount is what its units come to with their own lines' VAT. A draft made at the bill's average rate is not,
 * and must not be posted on the units' tax code.
 */
export function returnCreditAtOwnVat(
  bill: ShortCreditBill,
  pieces: ReadonlyArray<{ poLineId: string; netForeign: DecimalInput }>,
  amountForeign: DecimalInput,
  currency: string,
): boolean {
  const expected = pieces.reduce((sum, piece) => addMoney(sum, unroundedGross(bill, piece.poLineId, piece.netForeign, currency)), toDecimal(0))
  // Each line may be a minor unit off by its own rounding, and another where the last units took the rest of the bill.
  return subtractMoney(amountForeign, expected).abs().lte(roundingSlack(currency, pieces.length * 2))
}

/**
 * Compute the DRAFT credit note (if any) to raise after a return, plus any
 * return credit that's warranted but couldn't be auto-created. `draft` is null
 * when there's nothing new to credit (no bills, nothing over-billed, or the
 * return credit is already fully covered by prior RETURN credits). `suppressedForeign`
 * is > 0 when the over-billing warrants more return credit than the bill's
 * remaining capacity allows because existing (e.g. manual) credits consumed it —
 * the caller should warn finance to raise the remainder manually.
 *
 * The credit is raised against a SINGLE bill — the most recent bill that billed
 * an over-billed line — mirroring the manual single-bill credit-note model. The
 * top-up nets against prior RETURN credits only; the bill's gross (across ALL
 * credit notes) is the hard over-credit cap.
 *
 * A HAND-ENTERED credit note records no units, so nobody can tell what it paid for. With one on the order, the draft is for the
 * current return only, up to that return's quantity: earlier units are never topped up, only reported (`earlierUnitsUnpaid`).
 */
export function computeReturnCreditNoteDraft(input: {
  poLines: ReturnCreditNotePoLine[]
  bills: ReturnCreditNoteBill[]
  /** The order's currency, for the rounding of VAT. */
  currency?: string
  /**
   * Units per order line that the order's earlier return credits (draft or posted) already record; null when one of them records none,
   * so what is covered cannot be told. Omitted: no units are worked out.
   */
  coveredUnits?: ReadonlyMap<string, number> | null
  /** The units the earlier return credits that do record them cover, whether or not all of them do. */
  knownCreditedUnits?: ReadonlyMap<string, number>
  /** The units of each order line in the return being credited. */
  currentReturnUnits?: ReadonlyMap<string, number>
  /** The order has a credit note that no return drafted (draft or posted). */
  hasHandEnteredCredit?: boolean
}): ReturnCreditNoteComputation {
  if (input.bills.length === 0) return { draft: null, suppressedForeign: 0 }

  const netReceivedByLine = new Map<string, Decimal>()
  for (const l of input.poLines) {
    netReceivedByLine.set(l.poLineId, purchaseOrderLineKeptQty({ ...l, qtyReceived: toDecimal(l.qtyReceived), qtyReturned: toDecimal(l.qtyReturned) }))
  }

  // Sum billed qty + net value per PO line across ALL bills, and remember which
  // bills billed each line.
  const billedByLine = new Map<string, { qty: Decimal; netForeign: Decimal; billIds: Set<string> }>()
  for (const bill of input.bills) {
    for (const line of bill.lines) {
      if (!line.poLineId) continue
      const existing = billedByLine.get(line.poLineId) ?? { qty: toDecimal(0), netForeign: toDecimal(0), billIds: new Set<string>() }
      existing.qty = addMoney(existing.qty, line.qtyBilled)
      existing.netForeign = addMoney(existing.netForeign, line.totalForeign)
      existing.billIds.add(bill.invoiceId)
      billedByLine.set(line.poLineId, existing)
    }
  }

  // Per line: how far it is billed beyond what is kept, and how much of that is units that went back for credit.
  const over = [...billedByLine].flatMap(([poLineId, billed]) => {
    if (billed.qty.lte(0)) return []
    const netReceived = netReceivedByLine.get(poLineId) ?? toDecimal(0)
    const overBilledQty = subtractMoney(billed.qty, netReceived)
    const poLine = input.poLines.find((l) => l.poLineId === poLineId)
    const creditable = poLine
      ? purchaseOrderLineCreditableReturnedQty({ qtyReturned: toDecimal(poLine.qtyReturned), qtyReopened: poLine.qtyReopened })
      : toDecimal(0)
    return [{ poLineId, billed, overBilledQty, creditable, avgNetUnitForeign: billed.netForeign.div(billed.qty) }]
  })

  /**
   * What a return credit may owe on a line: the units billed beyond what is kept, but never more than went back for credit. The rest of an
   * over-billing is goods billed and not (yet) received, which no return sends back.
   */
  const owedUnits = (l: (typeof over)[number]): Decimal => l.overBilledQty.gt(l.creditable) ? l.creditable : l.overBilledQty

  /**
   * BY UNITS: when every earlier return credit says which units it paid for, this credit is for exactly the returned, over-billed units not
   * yet paid for, line by line, at the price they were billed at. Nothing is subtracted in money, so what was credited for one line never
   * comes off another.
   */
  const thisReturnOnly = !!input.hasHandEnteredCredit && !!input.currentReturnUnits
  const byUnits = !thisReturnOnly && !!input.coveredUnits
  // In both of these the money is exactly the units chosen, and nothing is subtracted from it.
  const moneyIsUnits = byUnits || thisReturnOnly
  const newUnits: Record<string, string> = {}
  if (input.coveredUnits) {
    for (const l of over) {
      const units = subtractMoney(owedUnits(l), input.coveredUnits.get(l.poLineId) ?? 0)
      if (units.gt(0)) newUnits[l.poLineId] = roundQuantity(units, 4).toString()
    }
  }

  let earlierUnitsUnpaid = false
  let chosen = over.flatMap((l) => {
    if (thisReturnOnly) {
      const unpaid = subtractMoney(owedUnits(l), input.knownCreditedUnits?.get(l.poLineId) ?? 0)
      const returned = toDecimal(input.currentReturnUnits!.get(l.poLineId) ?? 0)
      const qty = returned.gt(unpaid) ? unpaid : returned
      if (subtractMoney(unpaid, qty.gt(0) ? qty : 0).gt(EPSILON)) earlierUnitsUnpaid = true
      return qty.gt(0) ? [{ ...l, qty }] : []
    }
    if (byUnits) return newUnits[l.poLineId] ? [{ ...l, qty: toDecimal(newUnits[l.poLineId]!) }] : []
    // Otherwise (an earlier return credit does not say which units it paid for): the whole owed value, less the earlier return credits
    // (below). A unit already paid for by a credit still counts here after it has been billed again, or that credit's money would come off
    // other lines.
    const paid = toDecimal(input.knownCreditedUnits?.get(l.poLineId) ?? 0)
    const owed = owedUnits(l)
    const qty = paid.gt(owed) ? paid : owed
    return qty.gt(0) ? [{ ...l, qty }] : []
  })
  // By units, a line this return did not touch (still unpaid from an earlier one) joins only on the same bill, so it cannot stop
  // this return's own credit.
  if (byUnits && input.currentReturnUnits) {
    const current = chosen.filter((l) => input.currentReturnUnits!.has(l.poLineId))
    const bills = new Set(current.flatMap((l) => [...l.billed.billIds]))
    if (bills.size > 0) chosen = chosen.filter((l) => input.currentReturnUnits!.has(l.poLineId) || [...l.billed.billIds].every((id) => bills.has(id)))
    for (const poLineId of Object.keys(newUnits)) if (!chosen.some((l) => l.poLineId === poLineId)) delete newUnits[poLineId]
  }
  if (thisReturnOnly) {
    for (const poLineId of Object.keys(newUnits)) delete newUnits[poLineId]
    for (const l of chosen) newUnits[l.poLineId] = roundQuantity(l.qty, 4).toString()
  }
  const report: Pick<ReturnCreditNoteComputation, 'earlierUnitsUnpaid' | 'earlierCreditCounted'> = earlierUnitsUnpaid ? { earlierUnitsUnpaid } : {}

  let overBilledNetForeign = toDecimal(0)
  const contributingBillIds = new Set<string>()
  for (const l of chosen) {
    overBilledNetForeign = addMoney(overBilledNetForeign, multiplyMoney(l.qty, l.avgNetUnitForeign))
    for (const billId of l.billed.billIds) contributingBillIds.add(billId)
  }
  if (overBilledNetForeign.lte(EPSILON)) return { draft: null, suppressedForeign: 0, ...report }

  // Only auto-create when a SINGLE bill billed the over-billed goods. Spreading
  // a credit across multiple bills with potentially different tax rates and FX
  // rates can't be done correctly from a PO-level average, so multi-bill cases
  // fall back to manual handling (the caller logs a warning).
  if (contributingBillIds.size !== 1) return { draft: null, suppressedForeign: 0, severalBills: contributingBillIds.size > 1, ...report }
  const targetBill = input.bills.find((b) => contributingBillIds.has(b.invoiceId))
  if (!targetBill) return { draft: null, suppressedForeign: 0, ...report }

  // Gross up the net over-billed value by the bill's gross/net ratio so the
  // credit is tax-inclusive like the bill it offsets. A zero net subtotal (no
  // VAT, or a degenerate bill) falls back to a 1:1 ratio.
  const subtotal = toDecimal(targetBill.subtotalForeign)
  const grossTotal = targetBill.netPayableForeign === undefined ? toDecimal(targetBill.totalForeign) : toDecimal(targetBill.netPayableForeign)
  const grossUpRatio = subtotal.gt(0) ? grossTotal.div(subtotal) : toDecimal(1)
  const currency = input.currency ?? 'GBP'
  const ownVat = (poLineId: string) => ownLineVat(targetBill, poLineId, currency)
  /**
   * The gross of these units, each line's with its own VAT where the bill has more than one rate (else the bill's ratio). Own-VAT money is
   * whole pennies, taken as the difference between everything credited after and before (`paid`), so part returns of a line add up to the line.
   */
  const grossOf = (items: ReadonlyArray<{ line: (typeof over)[number]; qty: Decimal; paid?: DecimalInput }>): Decimal => {
    let atBillRatio = toDecimal(0)
    let atOwnRates = toDecimal(0)
    for (const { line, qty, paid = 0 } of items) {
      const own = ownVat(line.poLineId)
      if (!own) { atBillRatio = addMoney(atBillRatio, multiplyMoney(qty, line.avgNetUnitForeign)); continue }
      const upTo = (units: Decimal) => roundMoney(multiplyMoney(multiplyMoney(units, line.billed.netForeign), own.gross).div(multiplyMoney(line.billed.qty, own.net)), currency)
      atOwnRates = addMoney(atOwnRates, subtractMoney(upTo(addMoney(paid, qty)), upTo(toDecimal(paid))))
    }
    return addMoney(multiplyMoney(atBillRatio, grossUpRatio), atOwnRates)
  }
  const paidUnits = thisReturnOnly ? input.knownCreditedUnits : byUnits ? input.coveredUnits : undefined
  const overBilledGrossForeign = grossOf(chosen.map((l) => ({ line: l, qty: l.qty, paid: paidUnits?.get(l.poLineId) ?? 0 })))

  // By units, the gross above is for units not yet paid for: it IS the amount to record now. Otherwise it is the cumulative RETURN
  // credit this bill should carry, and the amount to record now tops that up over prior RETURN credits only. Manual allowances
  // never reduce what the return warrants. Either way it is capped at the bill's own total.
  const targetCumulative = overBilledGrossForeign.gt(grossTotal) ? grossTotal : overBilledGrossForeign
  let incremental = moneyIsUnits ? targetCumulative : subtractMoney(targetCumulative, targetBill.alreadyReturnCreditedForeign)
  // The credit that pays for the last units of a bill takes exactly what is left of it, so rounded parts add up to the whole.
  const paysOffBill = byUnits && targetBill.lines.every((line) => {
    const billed = line.poLineId ? billedByLine.get(line.poLineId) : undefined
    return !!billed && billed.billIds.size === 1
      && addMoney(input.coveredUnits!.get(line.poLineId!) ?? 0, newUnits[line.poLineId!] ?? 0).gte(billed.qty)
  })
  // This return only, but an earlier return credit does not say which units it paid for: these units may be among them. Never take
  // the return credits of this bill above what they warrant together (per line, the larger of recorded credited and owed units).
  if (thisReturnOnly && !input.coveredUnits) {
    let warranted = toDecimal(0)
    for (const l of over) {
      const paid = toDecimal(input.knownCreditedUnits?.get(l.poLineId) ?? 0)
      const owed = owedUnits(l)
      const qty = paid.gt(owed) ? paid : owed
      if (qty.gt(0) && [...l.billed.billIds].every((id) => id === targetBill.invoiceId)) {
        warranted = addMoney(warranted, grossOf([{ line: l, qty }]))
      }
    }
    const room = subtractMoney(warranted, targetBill.alreadyReturnCreditedForeign)
    if (room.lt(incremental)) {
      incremental = room
      report.earlierCreditCounted = true
    }
  }
  // The same in the calculation in money: the earlier return credits come off the whole owed value, so one that paid too much for what it
  // was raised for (or for these very units) leaves less than this return alone.
  if (!moneyIsUnits && input.coveredUnits === null && input.currentReturnUnits) {
    let thisReturn = toDecimal(0)
    for (const l of chosen) {
      const returned = toDecimal(input.currentReturnUnits.get(l.poLineId) ?? 0)
      const owed = owedUnits(l)
      const units = returned.gt(owed) ? owed : returned
      if (units.gt(0)) thisReturn = addMoney(thisReturn, grossOf([{ line: l, qty: units }]))
    }
    if (subtractMoney(thisReturn, incremental).gte(0.01)) report.earlierCreditCounted = true
  }
  if (paysOffBill) {
    const rest = subtractMoney(grossTotal, targetBill.alreadyReturnCreditedForeign)
    // At each line's own VAT the rest may differ by more than rounding (an earlier draft at the bill average): it stays with its own line.
    const ownRates = chosen.some((l) => ownVat(l.poLineId))
    if (!ownRates || subtractMoney(rest, incremental).abs().lte(roundingSlack(currency, chosen.length))) incremental = rest
  }
  if (incremental.lte(EPSILON)) return { draft: null, suppressedForeign: 0, ...report }

  const roundedIncremental = roundQuantity(incremental, 4)

  // The bill can never be credited beyond its gross across ALL credit notes, so
  // the new draft is capped by the capacity left after EVERY existing credit
  // (manual + return). Any return credit that doesn't fit is reported as
  // suppressed so finance can raise it elsewhere rather than it vanishing.
  const capacity = subtractMoney(grossTotal, targetBill.alreadyCreditedForeign)
  if (capacity.lte(EPSILON)) {
    return { draft: null, suppressedForeign: roundedIncremental.toNumber(), ...report }
  }
  const roundedCapacity = roundQuantity(capacity, 4)
  const finalForeign = roundedIncremental.gt(roundedCapacity) ? roundedCapacity : roundedIncremental
  const suppressedForeign = roundQuantity(subtractMoney(roundedIncremental, finalForeign), 4).toNumber()
  if (finalForeign.lte(EPSILON)) return { draft: null, suppressedForeign, ...report }

  const amountForeign = finalForeign.toNumber()
  const fxRateToBase = toDecimal(targetBill.fxRateToBase).toNumber()
  // fxRateToBase is foreign units per ONE base unit: DIVIDE (same helper as a manual supplier credit note).
  const amountBase = supplierCreditNoteAmountBase(finalForeign.toString(), toDecimal(targetBill.fxRateToBase).toString()).toNumber()

  return {
    draft: {
      invoiceId: targetBill.invoiceId, amountForeign, amountBase, fxRateToBase,
      // Only a credit whose money is exactly its units may record them.
      ...(moneyIsUnits && input.coveredUnits && suppressedForeign === 0 ? { returnedUnits: newUnits } : {}),
    },
    suppressedForeign,
    ...report,
  }
}
