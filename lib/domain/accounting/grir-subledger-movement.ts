import { Prisma } from '@/app/generated/prisma/client'
import { purchaseOrderLineAwaitingReplacementQty, purchaseOrderLineCreditableReturnedQty } from '@/lib/domain/inventory/po-line-landed-quantity'
import { db } from '@/lib/db'
import { goodsUnitCostAfterHeaderDiscount, headerDiscountFactorForPo } from '@/lib/domain/purchasing/landed-cost-allocation'
import { roundQuantity, toDecimal, type Decimal, type DecimalInput } from '@/lib/domain/math/decimal'

/**
 * GR/IR (goods received, not invoiced) accrual: the append-only sub-ledger, one signed row per source event.
 *
 * WHAT IT HOLDS. The value of goods a supplier order has RECEIVED that no supplier bill covers yet (and, for a prepaid supplier, the value
 * BILLED that has not arrived). Every figure is the GOODS value only, at the PO valuation: the line's `unitCostBase` after the order's header
 * discount, which is exactly the goods part of what the receipt puts on the cost layer (`goodsUnitCostAfterHeaderDiscount`, the one definition the
 * landed-cost allocation starts from). Freight and landed cost are NOT here: they follow the Stock in Transit path that already exists
 * (the freight bill debits it, the receipt's gross layer value credits it, a landed-cost reclass moves the difference), so recording them here too
 * would count them twice.
 *
 * SIGN: CREDIT-POSITIVE. `baseDelta` > 0 raises the GR/IR liability, < 0 lowers it.
 *
 *   RECEIPT               +  received qty x PO goods unit cost, 6dp.      Written with the stock, the layer and the receipt journal. With per-event
 *                            FX on (`purchase_event_fx_rates_enabled`), a foreign order's receipt is credited at the rate-locked goods unit cost its
 *                            layers carry instead (`goodsUnitCostByLine`).
 *   BILL                  -  billed qty x PO goods unit cost.             Written with the bill. Only goods lines (a freight cost line is not here).
 *                            A bill valued under the per-event FX switch is written instead by lib/domain/purchasing/purchase-bill-fx.ts (target
 *                            state, keys `grir:bill-fx:`): at the ACCRUED RECEIPT VALUE of the quantity it matches, its own stock value for the rest.
 *   BILL_UPDATE           -  the signed delta of an edited bill's goods quantity, valued the same way (and the per-event FX writer's own adjustments).
 *   SUPPLIER_RETURN       -  returned qty x PO goods unit cost: reverses the receipt portion. Written with the return. A line whose consumed layers were
 *                            valued under the switch is reversed at THOSE layers' goods cost (`goodsValueByLine`), what their receipt credited.
 *   SUPPLIER_CREDIT_NOTE  +  a return-generated credit note: the supplier crediting back goods that were billed and then returned, valued per line at
 *                            the PO goods unit cost (like the return), lifting the debit that return left. The difference to the credit's net goes to
 *                            BILL_PRICE_VARIANCE. Only return-generated notes (a freight credit note is the transit path's). A credit reversing a bill
 *                            valued under the switch clears at THAT bill's stock value per unit (`unitBaseByLine`), at the bill's own rate.
 *   OPENING_BALANCE       +/- the received-not-billed (or billed-not-received) quantity of a line that had no sub-ledger history, at the PO goods unit cost.
 *                         Written ONLY by the stage opening-balance script (scripts/grir-opening-balance.ts); production is reinstalled and has none.
 *   SHORT_WRITE_OFF       +  billed units closed as never arriving and written off: valued like the bill accrued them (the PO goods unit cost,
 *                            or a per-event FX bill's stock value). An undone closing writes the same row negated.
 *   SHORT_REFUND_CREDIT   +  the same units, settled by the supplier's credit note when that note is POSTED (not SUPPLIER_CREDIT_NOTE:
 *                            that type counts returned units as credited).
 *   BILL_PRICE_VARIANCE   billed value - PO value of the billed goods (positive = the bill is dearer than the order). THE PRICE DIFFERENCE. No
 *                         variance or landed-cost path exists for a bill whose price differs from the order, so it is kept as its own movement,
 *                         OUTSIDE the GR/IR balance and outside the Xero reclass: the difference stays on Stock in Transit as it always has (the bill
 *                         debits transit at the billed price, the receipt credits it at the PO valuation), now visible per order instead of buried.
 *   BILL_FX_VARIANCE      per-event FX (switch `purchase_event_fx_rates_enabled`): the base-currency difference between the rate the received
 *                         goods were valued at and the rate the bill is valued at (positive = the bill costs more in base currency). THE FX
 *                         DIFFERENCE. A variance like the price difference: OUTSIDE the balance and outside the reclass. Written, with the
 *                         BILL rows of a bill valued under the switch, by lib/domain/purchasing/purchase-bill-fx.ts (target state per bill).
 *
 * `baseDelta` is written at 6dp; the balance is the sum of the BALANCE source types. Idempotent on `idempotencyKey` (first write wins), so a
 * replayed source event records exactly once. Every writer calls this INSIDE the transaction of its source event, and records whether or not the
 * Xero posting is switched on: the sub-ledger always accrues.
 */
export const GRIR_BALANCE_SOURCE_TYPES = ['RECEIPT', 'BILL', 'BILL_UPDATE', 'SUPPLIER_RETURN', 'SUPPLIER_CREDIT_NOTE', 'OPENING_BALANCE', 'SHORT_WRITE_OFF', 'SHORT_REFUND_CREDIT'] as const
/** The types that settle billed units closed as never arriving (their `qtyDelta` adds up to the units settled, less those undone). */
export const GRIR_SHORT_SOURCE_TYPES = ['SHORT_WRITE_OFF', 'SHORT_REFUND_CREDIT'] as const
export const GRIR_PRICE_VARIANCE_SOURCE_TYPE = 'BILL_PRICE_VARIANCE' as const
export const GRIR_FX_VARIANCE_SOURCE_TYPE = 'BILL_FX_VARIANCE' as const
/** The movements kept OUTSIDE the balance and the reclass: the price difference and the FX difference. */
export const GRIR_VARIANCE_SOURCE_TYPES = [GRIR_PRICE_VARIANCE_SOURCE_TYPE, GRIR_FX_VARIANCE_SOURCE_TYPE] as const
export type GrirBalanceSourceType = (typeof GRIR_BALANCE_SOURCE_TYPES)[number]
export type GrirVarianceSourceType = (typeof GRIR_VARIANCE_SOURCE_TYPES)[number]
export type GrirSourceType = GrirBalanceSourceType | GrirVarianceSourceType
/** Every source type the sub-ledger records; a reader that meets any other value must treat it as unreadable. */
export const GRIR_SOURCE_TYPES: readonly GrirSourceType[] = [...GRIR_BALANCE_SOURCE_TYPES, ...GRIR_VARIANCE_SOURCE_TYPES]

export type GrirClient = Pick<Prisma.TransactionClient, 'grirSubledgerMovement' | 'purchaseOrder' | 'purchaseOrderLine' | 'purchaseInvoiceLine'>

/** UTC date-only midnight, as the transit sub-ledger normalises its journal date (the reclass window is a date window). */
export function grirJournalDate(value: Date | string): Date {
  const isoDay = (typeof value === 'string' ? value : value.toISOString()).slice(0, 10)
  return new Date(`${isoDay}T00:00:00.000Z`)
}

export type GrirPoValuation = {
  supplierId: string
  /** The PO goods unit cost per order line (6dp): `unitCostBase` after the header discount, no freight. */
  goodsUnitCostByLine: Map<string, Decimal>
}

/** Read the valuation of one order's goods lines. Callers hold the order's row lock, so this read cannot move under them. */
export async function loadGrirPoValuation(client: Pick<Prisma.TransactionClient, 'purchaseOrder'>, poId: string): Promise<GrirPoValuation> {
  const po = await client.purchaseOrder.findUnique({
    where: { id: poId },
    select: { supplierId: true, subtotalBase: true, lines: { select: { id: true, unitCostBase: true, totalBase: true } } },
  })
  if (!po) throw new Error(`GR/IR accrual: purchase order ${poId} not found`)
  const factor = headerDiscountFactorForPo(po)
  const goodsUnitCostByLine = new Map<string, Decimal>()
  for (const line of po.lines) goodsUnitCostByLine.set(line.id, roundQuantity(goodsUnitCostAfterHeaderDiscount(line.unitCostBase, factor), 6))
  return { supplierId: po.supplierId, goodsUnitCostByLine }
}

function unitCostFor(valuation: GrirPoValuation, poLineId: string): Decimal {
  const unit = valuation.goodsUnitCostByLine.get(poLineId)
  if (!unit) throw new Error(`GR/IR accrual: purchase order line ${poLineId} is not on the order`)
  return unit
}

export type GrirMovementInput = {
  sourceType: GrirSourceType
  sourceRef: string
  idempotencyKey: string
  poId: string
  poLineId: string | null
  supplierId: string
  qtyDelta: DecimalInput | null
  baseDelta: DecimalInput
  journalDate: Date | string
  occurredAt: Date
}

export async function writeGrirMovement(client: GrirClient, input: GrirMovementInput): Promise<void> {
  const baseDelta = roundQuantity(input.baseDelta, 6)
  const qtyDelta = input.qtyDelta === null ? null : roundQuantity(input.qtyDelta, 6)
  // A zero movement changes nothing; storing it would be noise.
  if (baseDelta.isZero() && (qtyDelta === null || qtyDelta.isZero())) return
  await client.grirSubledgerMovement.upsert({
    where: { idempotencyKey: input.idempotencyKey },
    create: {
      sourceType: input.sourceType,
      sourceRef: input.sourceRef,
      idempotencyKey: input.idempotencyKey,
      poId: input.poId,
      poLineId: input.poLineId,
      supplierId: input.supplierId,
      qtyDelta,
      baseDelta,
      journalDate: grirJournalDate(input.journalDate),
      occurredAt: input.occurredAt,
    },
    // Idempotent: the key identifies one source event, so a replay must not count it twice.
    update: {},
  })
}

/** Sum a quantity per order line, so a line received into two warehouses in one receipt is one movement. */
function sumByLine(lines: ReadonlyArray<{ poLineId: string; qty: DecimalInput }>): Map<string, Decimal> {
  const out = new Map<string, Decimal>()
  for (const line of lines) out.set(line.poLineId, (out.get(line.poLineId) ?? new Prisma.Decimal(0)).add(toDecimal(line.qty)))
  return out
}

/**
 * GOODS RECEIVED: credit GR/IR with the received quantity at the PO goods unit cost. `keyBase` names the source event (a receipt id, a WMS book-in
 * movement key); the row key is `keyBase:poLineId`, so a replay of the same event is a no-op.
 */
export async function recordGrirReceipt(
  client: GrirClient,
  input: {
    poId: string; sourceRef: string; keyBase: string; at: Date; journalDate?: Date | string; lines: ReadonlyArray<{ poLineId: string; qty: DecimalInput }>
    /**
     * Per-event FX (switch `purchase_event_fx_rates_enabled`): the goods unit cost THIS receipt's layers carry (the rate-locked goods cost,
     * lib/domain/purchasing/purchase-receipt-fx.ts), per order line. A line in it is credited at that cost instead of the PO valuation, so the
     * accrual equals the goods value the receipt put into inventory. Absent = the PO valuation, exactly as before.
     */
    goodsUnitCostByLine?: ReadonlyMap<string, Decimal>
  },
): Promise<void> {
  const valuation = await loadGrirPoValuation(client, input.poId)
  for (const [poLineId, qty] of sumByLine(input.lines)) {
    if (qty.lte(0)) continue
    const lockedUnit = input.goodsUnitCostByLine?.get(poLineId)
    await writeGrirMovement(client, {
      sourceType: 'RECEIPT',
      sourceRef: input.sourceRef,
      idempotencyKey: `grir:receipt:${input.keyBase}:${poLineId}`,
      poId: input.poId,
      poLineId,
      supplierId: valuation.supplierId,
      qtyDelta: qty,
      baseDelta: qty.mul(lockedUnit ?? unitCostFor(valuation, poLineId)),
      journalDate: input.journalDate ?? input.at,
      occurredAt: input.at,
    })
  }
}

export type GrirBillLine = {
  poLineId: string
  qtyBilled: DecimalInput
  /** The line's billed value in base currency (`PurchaseInvoiceLine.totalBase`), net of tax. */
  billedBase: DecimalInput
}

/**
 * A SUPPLIER BILL: debit GR/IR by the billed quantity at the PO goods unit cost, and record the difference between what the bill charges and what
 * the order valued those goods at as its own BILL_PRICE_VARIANCE movement. Only goods lines (a freight cost line has no order line and is the
 * transit path's). `invoiceDate` is the GL date, as the bill's transit row is dated.
 */
export async function recordGrirBill(
  client: GrirClient,
  input: { poId: string; invoiceId: string; invoiceDate: Date | string; at: Date; lines: ReadonlyArray<GrirBillLine> },
): Promise<void> {
  const valuation = await loadGrirPoValuation(client, input.poId)
  const perLine = new Map<string, { qty: Decimal; billed: Decimal }>()
  for (const line of input.lines) {
    const entry = perLine.get(line.poLineId) ?? { qty: new Prisma.Decimal(0), billed: new Prisma.Decimal(0) }
    entry.qty = entry.qty.add(toDecimal(line.qtyBilled))
    entry.billed = entry.billed.add(toDecimal(line.billedBase))
    perLine.set(line.poLineId, entry)
  }
  for (const [poLineId, { qty, billed }] of perLine) {
    if (qty.lte(0)) continue
    const poValue = roundQuantity(qty.mul(unitCostFor(valuation, poLineId)), 6)
    const base = {
      sourceRef: input.invoiceId, poId: input.poId, poLineId, supplierId: valuation.supplierId,
      journalDate: input.invoiceDate, occurredAt: input.at,
    }
    await writeGrirMovement(client, { ...base, sourceType: 'BILL', idempotencyKey: `grir:bill:${input.invoiceId}:${poLineId}`, qtyDelta: qty.neg(), baseDelta: poValue.neg() })
    await writeGrirMovement(client, { ...base, sourceType: 'BILL_PRICE_VARIANCE', idempotencyKey: `grir:bill-ppv:${input.invoiceId}:${poLineId}`, qtyDelta: null, baseDelta: billed.sub(poValue) })
  }
}

export type GrirBillEditLine = { poLineId: string; qtyBilledDelta: DecimalInput; billedBaseDelta: DecimalInput }

/**
 * AN EDITED BILL: the signed delta of each goods line, valued the same way. The key carries `editId` (a fresh id per edit): the rows commit or
 * roll back with the edit's own transaction, so there is no retry of one edit to deduplicate, and two genuine edits must not collide.
 */
export async function recordGrirBillEdit(
  client: GrirClient,
  input: { poId: string; invoiceId: string; editId: string; at: Date; lines: ReadonlyArray<GrirBillEditLine> },
): Promise<void> {
  const valuation = await loadGrirPoValuation(client, input.poId)
  for (const line of input.lines) {
    const qty = toDecimal(line.qtyBilledDelta)
    const billed = toDecimal(line.billedBaseDelta)
    if (qty.isZero() && billed.isZero()) continue
    const poValue = roundQuantity(qty.mul(unitCostFor(valuation, line.poLineId)), 6)
    const base = {
      sourceRef: input.invoiceId, poId: input.poId, poLineId: line.poLineId, supplierId: valuation.supplierId,
      journalDate: input.at, occurredAt: input.at,
    }
    await writeGrirMovement(client, { ...base, sourceType: 'BILL_UPDATE', idempotencyKey: `grir:bill-update:${input.invoiceId}:${input.editId}:${line.poLineId}`, qtyDelta: qty.neg(), baseDelta: poValue.neg() })
    await writeGrirMovement(client, { ...base, sourceType: GRIR_PRICE_VARIANCE_SOURCE_TYPE, idempotencyKey: `grir:bill-update-ppv:${input.invoiceId}:${input.editId}:${line.poLineId}`, qtyDelta: null, baseDelta: billed.sub(poValue) })
  }
}

/**
 * A SUPPLIER RETURN: reverse the receipt portion, the returned quantity at the PO goods unit cost, or (per-event FX, step 3b) at the GOODS cost of the
 * layers the return consumed, for a line whose consumed layers carry one (`goodsValueByLine`: a layer valued under the switch holds its own goods unit
 * cost), so the return takes back exactly what those layers' receipt credited. A line absent from it is valued as before.
 *
 * Returns what was taken back per order line (positive, 6dp as written), so that a supplier replacement can bring exactly that back.
 */
export async function recordGrirSupplierReturn(
  client: GrirClient,
  input: {
    poId: string; returnId: string; at: Date; lines: ReadonlyArray<{ poLineId: string; qty: DecimalInput }>
    goodsValueByLine?: ReadonlyMap<string, Decimal>
  },
): Promise<Map<string, Decimal>> {
  const valuation = await loadGrirPoValuation(client, input.poId)
  const taken = new Map<string, Decimal>()
  for (const [poLineId, qty] of sumByLine(input.lines)) {
    if (qty.lte(0)) continue
    const consumedGoods = input.goodsValueByLine?.get(poLineId)
    const value = roundQuantity(consumedGoods ?? qty.mul(unitCostFor(valuation, poLineId)), 6)
    taken.set(poLineId, value)
    await writeGrirMovement(client, {
      sourceType: 'SUPPLIER_RETURN',
      sourceRef: input.returnId,
      idempotencyKey: `grir:return:${input.returnId}:${poLineId}`,
      poId: input.poId,
      poLineId,
      supplierId: valuation.supplierId,
      qtyDelta: qty.neg(),
      baseDelta: value.neg(),
      journalDate: input.at,
      occurredAt: input.at,
    })
  }
  return taken
}

/**
 * A SUPPLIER REPLACEMENT RECEIVED: credit GR/IR with exactly what the return took back for these units (`value`, the drawn share of the
 * return's own sub-ledger amount), not a fresh valuation. Keyed apart from the same receipt's ordinary units.
 */
export async function recordGrirReplacementReceipt(
  client: GrirClient,
  input: { poId: string; receiptId: string; at: Date; lines: ReadonlyArray<{ poLineId: string; qty: DecimalInput; value: DecimalInput }> },
): Promise<void> {
  const po = await client.purchaseOrder.findUnique({ where: { id: input.poId }, select: { supplierId: true } })
  if (!po) throw new Error(`GR/IR accrual: purchase order ${input.poId} not found`)
  const perLine = new Map<string, { qty: Decimal; value: Decimal }>()
  for (const line of input.lines) {
    const entry = perLine.get(line.poLineId) ?? { qty: new Prisma.Decimal(0), value: new Prisma.Decimal(0) }
    perLine.set(line.poLineId, { qty: entry.qty.add(toDecimal(line.qty)), value: entry.value.add(toDecimal(line.value)) })
  }
  for (const [poLineId, { qty, value }] of perLine) {
    await writeGrirMovement(client, {
      sourceType: 'RECEIPT',
      sourceRef: input.receiptId,
      idempotencyKey: `grir:receipt:${input.receiptId}:${poLineId}:replacement`,
      poId: input.poId,
      poLineId,
      supplierId: po.supplierId,
      qtyDelta: qty,
      baseDelta: value,
      journalDate: input.at,
      occurredAt: input.at,
    })
  }
}

/**
 * Per-event FX (step 3b): the goods value of the layers a return consumed, per order line, for the lines where at least one consumed layer carries its
 * own goods unit cost (`cost_layers.goods_unit_cost_base`, written only under the switch). A layer without one is valued at the PO goods unit cost, as
 * the return always was. Lines whose layers carry none are left out, so the return is valued exactly as before.
 */
export async function returnGoodsValueByLine(
  client: Pick<Prisma.TransactionClient, 'costLayer' | 'purchaseOrder'>,
  poId: string,
  consumed: ReadonlyArray<{ poLineId: string; costLayerId: string; qty: DecimalInput }>,
): Promise<Map<string, Decimal>> {
  const out = new Map<string, Decimal>()
  if (consumed.length === 0) return out
  const layers = await client.costLayer.findMany({ where: { id: { in: [...new Set(consumed.map((c) => c.costLayerId))] } }, select: { id: true, goodsUnitCostBase: true } })
  const goodsById = new Map(layers.map((layer) => [layer.id, layer.goodsUnitCostBase]))
  if (![...goodsById.values()].some((goods) => goods !== null)) return out
  const valuation = await loadGrirPoValuation(client, poId)
  const touched = new Set<string>()
  const sums = new Map<string, Decimal>()
  for (const entry of consumed) {
    const goods = goodsById.get(entry.costLayerId) ?? null
    if (goods !== null) touched.add(entry.poLineId)
    const unit = goods !== null ? toDecimal(goods) : unitCostFor(valuation, entry.poLineId)
    sums.set(entry.poLineId, (sums.get(entry.poLineId) ?? new Prisma.Decimal(0)).add(toDecimal(entry.qty).mul(unit)))
  }
  for (const lineId of touched) out.set(lineId, roundQuantity(sums.get(lineId)!, 6))
  return out
}

export type GrirCreditAllocationLine = {
  id: string
  /** Quantity still billed and not received on the line (never negative). */
  billedNotReceived: Decimal
  /** Quantity returned and not yet credited. */
  returnedNotCredited: Decimal
  /** The bill's unit price in base currency (billed total / billed quantity); 0 = unknown, which applies no money cap. */
  billedUnitBase: Decimal
}

/**
 * THE ONE ALLOCATION of a return credit note to order lines, used by the live writer and by the stage opening balance so the two cannot disagree: per
 * line (by id), the quantity cleared is the smallest of billed-not-received, returned-not-credited and what the credit's NET still pays for at the bill's
 * unit price (`remaining net / billed unit price`). A credit that covers only part of the returned quantity (a capacity-limited credit) therefore clears
 * only that part; the rest stays for a later note.
 */
export function allocateReturnCredit(lines: ReadonlyArray<GrirCreditAllocationLine>, netBase: DecimalInput): Map<string, Decimal> {
  const out = new Map<string, Decimal>()
  let budget = toDecimal(netBase)
  for (const line of [...lines].sort((a, b) => (a.id < b.id ? -1 : 1))) {
    let qty = Prisma.Decimal.min(line.billedNotReceived, line.returnedNotCredited)
    if (qty.lte(0)) continue
    if (line.billedUnitBase.gt(0)) {
      if (budget.lte(0)) continue
      qty = Prisma.Decimal.min(qty, roundQuantity(budget.div(line.billedUnitBase), 6))
      if (qty.lte(0)) continue
      budget = budget.sub(qty.mul(line.billedUnitBase))
    }
    out.set(line.id, qty)
  }
  return out
}

/** Each order line's billed unit price in base currency (billed total / billed quantity), from the bills' goods lines. */
export async function loadBilledUnitBaseByLine(client: Pick<Prisma.TransactionClient, 'purchaseInvoiceLine'>, poLineIds: string[]): Promise<Map<string, Decimal>> {
  const out = new Map<string, Decimal>()
  if (poLineIds.length === 0) return out
  const rows = await client.purchaseInvoiceLine.groupBy({ by: ['poLineId'], where: { poLineId: { in: poLineIds } }, _sum: { qtyBilled: true, totalBase: true } })
  for (const row of rows) {
    const qty = toDecimal(row._sum.qtyBilled)
    if (row.poLineId && qty.gt(0)) out.set(row.poLineId, toDecimal(row._sum.totalBase).div(qty))
  }
  return out
}

/**
 * A RETURN-GENERATED SUPPLIER CREDIT NOTE: the supplier crediting back goods that were billed and then returned. Valued like the return it answers:
 * the credited quantity at the PO goods unit cost, per line, so a line that was received, billed, returned and credited nets to exactly zero
 * whatever price the bill carried. The credited quantity of a line is what is still BILLED NOT RECEIVED on it (a negative net quantity), capped by the
 * quantity returned and not yet credited AND by what this credit's net pays for at the bill's unit price (`allocateReturnCredit`) (so a prepaid bill ahead of receipt is never cleared by a credit). The difference between the credit's NET
 * (`netBase`, the figure its transit row carries, which carries the bill's price and any FX difference) and the PO-valued credit is a
 * BILL_PRICE_VARIANCE reversal (negative = the credit gives back price difference), so it never reaches the balance. A credit with nothing to clear
 * writes only the variance.
 */
export async function recordGrirReturnCreditNote(
  client: GrirClient,
  input: {
    poId: string; supplierId: string; creditNoteId: string; netBase: DecimalInput; journalDate: Date | string; at: Date
    /**
     * Per-event FX (step 3b): the unit value to clear a line at, for a credit reversing a bill valued under the switch (that bill's stock value per
     * unit, at its own rate: what it accrued its unreceived quantity at). A line absent from it is cleared at the PO goods unit cost, as before.
     */
    unitBaseByLine?: ReadonlyMap<string, Decimal>
    /** Per-event FX (o3d-ygc2x): the lines (and at most what quantity) this credit may clear (`returnCreditScope`). Absent = every line, as before. */
    scope?: ReadonlyMap<string, Decimal>
    /** The units the credit was drafted for (`SupplierCreditNote.returnedUnits`); see `returnCreditAllocation`. */
    units?: ReadonlyMap<string, number>
  },
): Promise<void> {
  const valuation = await loadGrirPoValuation(client, input.poId)
  const allocation = await returnCreditAllocation(client, input.poId, input.netBase, input.scope, input.units)
  let poValued = new Prisma.Decimal(0)
  for (const [lineId, qty] of allocation) {
    const value = roundQuantity(qty.mul(input.unitBaseByLine?.get(lineId) ?? unitCostFor(valuation, lineId)), 6)
    poValued = poValued.add(value)
    await writeGrirMovement(client, {
      sourceType: 'SUPPLIER_CREDIT_NOTE',
      sourceRef: input.creditNoteId,
      idempotencyKey: `grir:credit-note:${input.creditNoteId}:${lineId}`,
      poId: input.poId,
      poLineId: lineId,
      supplierId: input.supplierId,
      qtyDelta: qty,
      baseDelta: value,
      journalDate: input.journalDate,
      occurredAt: input.at,
    })
  }
  await writeGrirMovement(client, {
    sourceType: GRIR_PRICE_VARIANCE_SOURCE_TYPE,
    sourceRef: input.creditNoteId,
    idempotencyKey: `grir:credit-note-ppv:${input.creditNoteId}`,
    poId: input.poId,
    poLineId: null,
    supplierId: input.supplierId,
    qtyDelta: null,
    baseDelta: poValued.sub(toDecimal(input.netBase)),
    journalDate: input.journalDate,
    occurredAt: input.at,
  })
}

/** One billed piece of a closing, as its GR/IR rows are written. */
export type GrirShortPiece = {
  pieceId: string
  poLineId: string
  qty: DecimalInput
  /** What the bill accrued these units at (the closing stored it). */
  grirBase: DecimalInput
}

async function writeShortPiece(
  client: GrirClient,
  input: {
    sourceType: (typeof GRIR_SHORT_SOURCE_TYPES)[number]; keyBase: string; sourceRef: string; poId: string; supplierId: string
    piece: GrirShortPiece; sign: 1 | -1; varianceBase: DecimalInput; journalDate: Date | string; at: Date
  },
): Promise<void> {
  const { piece, sign } = input
  const common = { sourceRef: input.sourceRef, poId: input.poId, supplierId: input.supplierId, journalDate: input.journalDate, occurredAt: input.at }
  await writeGrirMovement(client, {
    ...common, sourceType: input.sourceType, poLineId: piece.poLineId, idempotencyKey: `${input.keyBase}:${piece.pieceId}`,
    qtyDelta: toDecimal(piece.qty).mul(sign), baseDelta: toDecimal(piece.grirBase).mul(sign),
  })
  await writeGrirMovement(client, {
    ...common, sourceType: GRIR_PRICE_VARIANCE_SOURCE_TYPE, poLineId: null, idempotencyKey: `${input.keyBase}-ppv:${piece.pieceId}`,
    qtyDelta: null, baseDelta: toDecimal(input.varianceBase).mul(sign),
  })
}

/**
 * Billed units written off, or (`undo`) taken back. The difference between what the bill accrued and the transit value written off
 * (`transitBase`: the bill's price) is a price variance. Written whether or not the Xero posting is on.
 */
export async function recordGrirShortWriteOff(
  client: GrirClient,
  input: { closingId: string; poId: string; supplierId: string; pieces: ReadonlyArray<GrirShortPiece & { transitBase: DecimalInput }>; undo?: boolean; journalDate: Date | string; at: Date },
): Promise<void> {
  for (const piece of input.pieces) {
    await writeShortPiece(client, {
      sourceType: 'SHORT_WRITE_OFF', keyBase: input.undo ? 'grir:short-write-off-undo' : 'grir:short-write-off', sourceRef: input.closingId,
      poId: input.poId, supplierId: input.supplierId, piece, sign: input.undo ? -1 : 1,
      varianceBase: toDecimal(piece.grirBase).sub(toDecimal(piece.transitBase)), journalDate: input.journalDate, at: input.at,
    })
  }
}

/** The supplier's credit for closed units is posted. `netBase` is the credit's net attributed to each piece; the rest is a price variance. */
export async function recordGrirShortRefundCredit(
  client: GrirClient,
  input: { creditNoteId: string; poId: string; supplierId: string; pieces: ReadonlyArray<GrirShortPiece & { netBase: DecimalInput }>; journalDate: Date | string; at: Date },
): Promise<void> {
  for (const piece of input.pieces) {
    await writeShortPiece(client, {
      sourceType: 'SHORT_REFUND_CREDIT', keyBase: 'grir:short-refund', sourceRef: input.creditNoteId, poId: input.poId, supplierId: input.supplierId,
      piece, sign: 1, varianceBase: toDecimal(piece.grirBase).sub(toDecimal(piece.netBase)), journalDate: input.journalDate, at: input.at,
    })
  }
}

/**
 * The quantity a return credit of `netBase` clears per order line (`allocateReturnCredit` over the order's GR/IR history): what the GR/IR row above
 * writes, and (step 3b) what the credit's price-variance split is worked out from, so the two cannot disagree. Read-only.
 */
export async function returnCreditAllocation(
  client: Pick<Prisma.TransactionClient, 'grirSubledgerMovement' | 'purchaseOrderLine' | 'purchaseInvoiceLine'>,
  poId: string,
  netBase: DecimalInput,
  /**
   * Per-event FX (o3d-ygc2x): only these lines, each at most this quantity (the return that raised the credit, on its bill's lines). Without it the
   * credit is spent over every line of the order in id order, which lets one return's credit clear another return's line.
   */
  scope?: ReadonlyMap<string, Decimal>,
  /**
   * The units the credit records it was drafted for. With them a line is cleared by exactly those units (at most what is returned for
   * credit and not yet cleared): neither what has arrived since the draft nor the credit's money can take them away. Absent (no record)
   * = the quantity is worked out from the GR/IR history and the credit's net, as before.
   */
  units?: ReadonlyMap<string, number>,
): Promise<Map<string, Decimal>> {
  const input = { poId, netBase }
  const allLines = await client.purchaseOrderLine.findMany({ where: { poId: input.poId }, select: { id: true, qtyReturned: true, qtyReopened: true, qtyReplaced: true, qtyClosedShort: true, qtyClosedBilled: true } })
  const lines = scope ? allLines.filter((line) => scope.has(line.id)) : allLines
  const history = await client.grirSubledgerMovement.groupBy({
    by: ['poLineId', 'sourceType'],
    where: { poId: input.poId, poLineId: { not: null }, sourceType: { in: [...GRIR_BALANCE_SOURCE_TYPES] } },
    _sum: { qtyDelta: true },
  })
  const netQty = new Map<string, Decimal>()
  const creditedQty = new Map<string, Decimal>()
  const settledShortQty = new Map<string, Decimal>()
  for (const row of history) {
    if (!row.poLineId) continue
    const qty = toDecimal(row._sum.qtyDelta)
    netQty.set(row.poLineId, (netQty.get(row.poLineId) ?? new Prisma.Decimal(0)).add(qty))
    if ((GRIR_SHORT_SOURCE_TYPES as readonly string[]).includes(row.sourceType)) settledShortQty.set(row.poLineId, (settledShortQty.get(row.poLineId) ?? new Prisma.Decimal(0)).add(qty))
    if (row.sourceType === 'SUPPLIER_CREDIT_NOTE') creditedQty.set(row.poLineId, (creditedQty.get(row.poLineId) ?? new Prisma.Decimal(0)).add(qty))
  }
  if (units) {
    return new Map(allLines.flatMap((line) => {
      const uncredited = purchaseOrderLineCreditableReturnedQty({ qtyReturned: toDecimal(line.qtyReturned), qtyReopened: line.qtyReopened })
        .sub(creditedQty.get(line.id) ?? 0)
      const qty = Prisma.Decimal.min(toDecimal(units.get(line.id) ?? 0), uncredited)
      return qty.gt(0) ? [[line.id, qty] as const] : []
    }))
  }
  const billedUnit = await loadBilledUnitBaseByLine(client, lines.map((line) => line.id))
  return allocateReturnCredit(lines.map((line) => {
    // Units the supplier is to send again are neither awaiting a credit nor billed-and-missing for one to clear.
    const uncredited = purchaseOrderLineCreditableReturnedQty({ qtyReturned: toDecimal(line.qtyReturned), qtyReopened: line.qtyReopened })
      .sub(creditedQty.get(line.id) ?? 0)
    return {
      id: line.id,
      // Units closed as missing whose refund credit is not posted yet are that credit's to clear, not a return's.
      billedNotReceived: Prisma.Decimal.max(0, (netQty.get(line.id) ?? new Prisma.Decimal(0)).neg().sub(purchaseOrderLineAwaitingReplacementQty(line))
        .sub(Prisma.Decimal.max(0, toDecimal(line.qtyClosedBilled).sub(settledShortQty.get(line.id) ?? 0)))),
      returnedNotCredited: scope ? Prisma.Decimal.min(scope.get(line.id)!, uncredited) : uncredited,
      billedUnitBase: billedUnit.get(line.id) ?? new Prisma.Decimal(0),
    }
  }), input.netBase)
}

/**
 * Per-event FX (o3d-ygc2x): THE LINES A RETURN CREDIT MAY CLEAR. A return-generated credit carries its return's reference; it clears only that return's
 * lines, at most the quantity that return took back (for a return to be replaced, the quantity changed to a credit), and only lines its own bill billed. A credit whose return cannot be found (recorded before the
 * reference was relied on) is limited to its bill's lines. Read-only.
 */
export async function returnCreditScope(
  client: Pick<Prisma.TransactionClient, 'purchaseReturn'>,
  params: { poId: string; creditReference: string | null; billLineIds: ReadonlyArray<string> },
): Promise<Map<string, Decimal>> {
  const billLines = new Set(params.billLineIds)
  const out = new Map<string, Decimal>()
  const purchaseReturn = params.creditReference
    ? await client.purchaseReturn.findFirst({
        where: { poId: params.poId, reference: params.creditReference },
        select: { outcome: true, lines: { select: { poLineId: true, qtyReturned: true, replacementValues: { select: { qtyCancelled: true } } } } },
      })
    : null
  if (!purchaseReturn) {
    for (const lineId of billLines) out.set(lineId, new Prisma.Decimal('1e12'))
    return out
  }
  for (const line of purchaseReturn.lines) {
    if (!billLines.has(line.poLineId)) continue
    // A return to be replaced took money back only for the units the supplier is to credit instead.
    const qty = purchaseReturn.outcome === 'REPLACEMENT'
      ? line.replacementValues.reduce((sum, row) => sum.add(row.qtyCancelled), new Prisma.Decimal(0))
      : toDecimal(line.qtyReturned)
    out.set(line.poLineId, (out.get(line.poLineId) ?? new Prisma.Decimal(0)).add(qty))
  }
  return out
}

/** The open GR/IR balance (credit-positive) up to and including `asOf`, optionally for one order. */
export async function sumGrirBalance(asOf: Date | string, options: { poId?: string; client?: Pick<typeof db, 'grirSubledgerMovement'> } = {}): Promise<Decimal> {
  const aggregate = await (options.client ?? db).grirSubledgerMovement.aggregate({
    where: {
      sourceType: { in: [...GRIR_BALANCE_SOURCE_TYPES] },
      journalDate: { lte: grirJournalDate(asOf) },
      ...(options.poId ? { poId: options.poId } : {}),
    },
    _sum: { baseDelta: true },
  })
  return toDecimal(aggregate._sum.baseDelta)
}
