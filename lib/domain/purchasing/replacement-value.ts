/**
 * SUPPLIER REPLACEMENTS: the arithmetic of the value that left. A return the supplier is to replace records, per return line and consumed
 * cost layer, what was posted for those units; the replacement comes back at exactly that value. Pure: no database, no settings.
 *
 * Shares are cut on the RUNNING TOTAL (round of the units so far, less round of the units before), and the last unit takes the remainder, so
 * the parts add up to exactly what was posted however the quantity is divided, over any number of receipts.
 */
import type { Decimal } from '@/lib/domain/math/decimal'
import { multiplyMoney, roundQuantity, toDecimal } from '@/lib/domain/math/decimal'

/**
 * `raw` are the unrounded values of the rows in order; `total` is what was posted for all of them (their sum at `dp` places). Returns one share
 * per row at `dp` places; the shares add up to `total`.
 */
export function splitPostedAcrossRows(raw: ReadonlyArray<Decimal>, total: Decimal, dp: number): Decimal[] {
  let cumulative = toDecimal(0)
  let given = toDecimal(0)
  return raw.map((value, index) => {
    cumulative = cumulative.add(value)
    const upTo = index === raw.length - 1 ? total : roundQuantity(cumulative, dp)
    const share = upTo.sub(given)
    given = upTo
    return share
  })
}

export type ReplacementConsumedLayer = {
  costLayerId: string
  qty: Decimal
  unitCostBase: Decimal
  goodsUnitCostBase: Decimal | null
  fxRateToBase: Decimal | null
  fxRateSource: string | null
}

export type ReplacementReturnLine = {
  returnLineId: string
  poLineId: string
  qtyReturned: Decimal
  /** In the order the FIFO consumed them. */
  consumed: ReadonlyArray<ReplacementConsumedLayer>
}

export type ReplacementValueRow = {
  returnLineId: string
  poLineId: string
  seq: number
  sourceCostLayerId: string
  qty: Decimal
  unitCostBase: Decimal
  goodsUnitCostBase: Decimal | null
  fxRateToBase: Decimal | null
  fxRateSource: string | null
  postedBase: Decimal
  grirBase: Decimal
}

/** The rows of one return: `lines` in the order they were booked. */
export function buildReplacementValueRows(input: {
  lines: ReadonlyArray<ReplacementReturnLine>
  /** The return's journal amount (2dp): one journal for the whole return. */
  journalAmount: Decimal
  /** The SUPPLIER_RETURN sub-ledger amount (6dp) per order line, as it was written. */
  grirByLine: ReadonlyMap<string, Decimal>
  /** The PO goods unit cost per line: what the sub-ledger values a consumed layer without its own goods cost at. */
  poUnitCostByLine: ReadonlyMap<string, Decimal>
}): ReplacementValueRow[] {
  const rows = input.lines.flatMap((line) => {
    let given = toDecimal(0)
    return line.consumed.map((layer, seq) => {
      // The quantity the line says went back, to the last digit: any sub-tolerance gap the FIFO absorbed goes on the last row.
      const qty = seq === line.consumed.length - 1 ? line.qtyReturned.sub(given) : layer.qty
      given = given.add(qty)
      return { line, layer, seq, qty }
    })
  })
  const posted = splitPostedAcrossRows(rows.map((row) => multiplyMoney(row.layer.qty, row.layer.unitCostBase)), input.journalAmount, 2)

  const grir = new Array<Decimal>(rows.length)
  for (const poLineId of new Set(rows.map((row) => row.line.poLineId))) {
    const written = input.grirByLine.get(poLineId)
    const poUnit = input.poUnitCostByLine.get(poLineId)
    if (!written || !poUnit) throw new Error(`Supplier replacement: no sub-ledger value for purchase-order line ${poLineId}`)
    const indexes = rows.flatMap((row, index) => (row.line.poLineId === poLineId ? [index] : []))
    const shares = splitPostedAcrossRows(
      indexes.map((index) => multiplyMoney(rows[index]!.layer.qty, rows[index]!.layer.goodsUnitCostBase ?? poUnit)), written, 6,
    )
    indexes.forEach((index, position) => { grir[index] = shares[position]! })
  }

  return rows.map((row, index) => ({
    returnLineId: row.line.returnLineId,
    poLineId: row.line.poLineId,
    seq: row.seq,
    sourceCostLayerId: row.layer.costLayerId,
    qty: row.qty,
    unitCostBase: row.layer.unitCostBase,
    goodsUnitCostBase: row.layer.goodsUnitCostBase,
    fxRateToBase: row.layer.fxRateToBase,
    fxRateSource: row.layer.fxRateSource,
    postedBase: posted[index]!,
    grirBase: grir[index]!,
  }))
}

export type ReplacementRowState = {
  id: string
  qty: Decimal
  qtyReplaced: Decimal
  /** Units the supplier will credit instead: they will not arrive. */
  qtyCancelled: Decimal
  unitCostBase: Decimal
  goodsUnitCostBase: Decimal | null
  fxRateToBase: Decimal | null
  fxRateSource: string | null
  postedBase: Decimal
  grirBase: Decimal
}

/** The units of a row still expected to arrive. */
export function openReplacementQty(row: { qty: Decimal; qtyReplaced: Decimal; qtyCancelled: Decimal }): Decimal {
  return row.qty.sub(row.qtyReplaced).sub(row.qtyCancelled)
}

export type ReplacementDraw = {
  rowId: string
  qty: Decimal
  unitCostBase: Decimal
  goodsUnitCostBase: Decimal | null
  fxRateToBase: Decimal | null
  fxRateSource: string | null
  /** This draw's part of the journal amount, 2dp. */
  postedAmount: Decimal
  /** This draw's part of the sub-ledger amount, 6dp. */
  grirAmount: Decimal
}

/** Take `qty` units from the rows, which must be in the order they are to arrive (oldest return first). Writes nothing. */
export function drawFromReplacementRows(rows: ReadonlyArray<ReplacementRowState>, qty: Decimal): ReplacementDraw[] {
  const draws: ReplacementDraw[] = []
  let need = qty
  for (const row of rows) {
    if (need.lte(0)) break
    const open = openReplacementQty(row)
    if (open.lte(0)) continue
    const take = open.lt(need) ? open : need
    const after = row.qtyReplaced.add(take)
    const part = (total: Decimal, dp: number) =>
      roundQuantity(total.mul(after).div(row.qty), dp).sub(roundQuantity(total.mul(row.qtyReplaced).div(row.qty), dp))
    draws.push({
      rowId: row.id,
      qty: take,
      unitCostBase: row.unitCostBase,
      goodsUnitCostBase: row.goodsUnitCostBase,
      fxRateToBase: row.fxRateToBase,
      fxRateSource: row.fxRateSource,
      postedAmount: part(row.postedBase, 2),
      grirAmount: part(row.grirBase, 6),
    })
    need = need.sub(take)
  }
  if (need.gt(0)) throw new Error(`Supplier replacement: no replacement value is recorded for ${need.toString()} of the units being received`)
  return draws
}

/** Which units arrive: the ordered ones first, then the replacements. */
export function splitReceiptQuantity(
  outstanding: { ordinary: Decimal; awaiting: Decimal },
  qty: Decimal,
): { ordinary: Decimal; replacement: Decimal } {
  const ordinary = qty.lt(outstanding.ordinary) ? qty : outstanding.ordinary
  const replacement = qty.sub(ordinary)
  if (replacement.gt(outstanding.awaiting)) throw new Error('Cannot receive more than outstanding qty')
  return { ordinary, replacement }
}
