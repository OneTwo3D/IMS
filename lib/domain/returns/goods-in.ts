/**
 * BOOKING RETURNED GOODS IN ON A RETURN CASE. This is the only thing that brings the stock and cost of a case's units
 * back: in one transaction a RETURN_INBOUND movement into the chosen warehouse, cost layers at the cost at which those
 * units left, and one journal DR Inventory / CR Cost of goods sold dated the booking day. Scrapped goods are recorded
 * only. Requests, approvals, waiting and "never arrived" post nothing and move nothing, and no refund on the order
 * changes a booking's figures.
 *
 * Also here: taking a wrong booking back, "never arrived", proof of sending, and answering the case's question.
 *
 * Every change takes the order lock first and ends in `restageReturnCase` (stage.ts), which writes the event.
 *
 * PERMISSIONS: there are no server actions yet. Every function takes an actor that says which permission the CALLER has
 * checked for this user; the types list the permissions that are enough.
 */
import { createHash } from 'node:crypto'

import { Prisma } from '@/app/generated/prisma/client'
import { getAccountingSettings, type AccountingSettings } from '@/lib/accounting'
import { cogsEntryDataFromConsumed, getAverageUnitCost, getHistoricalAverageUnitCost, lockStockLevelRow } from '@/lib/cost-layers'
import { db } from '@/lib/db'
import { readCaseBatchCredit, readCaseUncostedValue } from '@/lib/domain/accounting/unjournaled-return-cogs'
import { isStockTrackedProductType } from '@/lib/domain/inventory/backorder-policy'
import { logStockSideEffectFailure } from '@/lib/domain/inventory/stock-adjustment-followups'
import { roundQuantity, toDecimal, type Decimal, type DecimalInput } from '@/lib/domain/math/decimal'
import { ReturnCaseError } from '@/lib/domain/returns/errors'
import { pickReturnUnits, readOrderUnits, type DispatchedUnits, type OrderUnits } from '@/lib/domain/returns/goods-in-units'
import { postGoodsInTx, postGoodsInUndoTx, RETURN_CASE_GOODS_IN_REFERENCE, RETURN_CASE_UNDO_REFERENCE, type GoodsInPosting } from '@/lib/domain/returns/goods-in-posting'
import { restageReturnCase, type DerivedStage } from '@/lib/domain/returns/stage'
import { readReturnCasesEnabled } from '@/lib/domain/returns/switch'
import { lockSalesOrder } from '@/lib/domain/sales/allocation-service'
import { applyReturnInboundStockTx } from '@/lib/domain/sales/refund-service'
import { allocateBackordersForProducts } from '@/lib/fulfillment/backorder-allocator'
import { releaseOverallocations } from '@/lib/fulfillment/overallocation-rebalancer'
import { enqueueStockSync } from '@/lib/shopping'

type Client = Pick<typeof db, '$transaction'>
type Tx = Prisma.TransactionClient

const TX_OPTIONS = { maxWait: 10_000, timeout: 30_000 } as const
const ZERO = toDecimal(0)
export const SCRAP = 'SCRAP'
/** The reference type of a booking's stock movement, and of the movement that takes it back. */
export const RETURN_CASE_MOVEMENT_REFERENCE = RETURN_CASE_GOODS_IN_REFERENCE

/** The user, and the permission the caller has checked that this user holds. */
export type CheckedActor<P extends string> = { userId: string | null; checkedPermission: P }
export type BookGoodsActor = CheckedActor<'purchasing.receive' | 'stock_control.adjust'>
export type StockAdjustActor = CheckedActor<'stock_control.adjust'>
export type ReturnSupportActor = CheckedActor<'sales.process'>

export type BookReturnGoodsInInput = {
  caseLineId: string
  /** The product that arrived: the line's product, or a component for a kit. */
  productId: string
  qty: DecimalInput
  /** A warehouse id (any active warehouse), or `SCRAP`. */
  destination: string
  /** The retry key: the same id with the same content gives the same answer, and books nothing twice. */
  requestId: string
  actor: BookGoodsActor
  /** Only for units whose dispatch cost is not on record: the unit cost to use instead of the average, in GBP. */
  unitCost?: { unitCostBase: DecimalInput; actor: StockAdjustActor; /** A cost of 0 was meant, not left out. */ confirmedZero?: boolean } | null
  /** Refuse (`over_approved`) a booking that takes this product of the line beyond what was approved. */
  refuseOverApproved?: boolean
}

/** Where the cost of the booked units came from. */
export type CostBasis = 'dispatch' | 'average_at_dispatch' | 'average_today' | 'operator' | 'not_stock_tracked' | 'scrap'
export type CaseQuestion = 'goods_after_not_arrived' | 'goods_after_closed'

export type BookingResult = {
  receiptId: string
  caseId: string
  replayed: boolean
  stage: DerivedStage['stage']
  /** Stock entered a warehouse. False for SCRAP and for a product without stock tracking. */
  stocked: boolean
  costBasis: CostBasis
  /** The cost value that entered stock, 6dp; "0" when nothing did. */
  value: string
  posting: GoodsInPosting['state']
  question: CaseQuestion | null
}

type ReceiptRecord = {
  basis: CostBasis
  units: Array<{ shipmentLineId: string | null; costLayerId: string | null; qty: string; unitCostBase: string | null }>
  value: string
  notArrivedTaken: string
  question: CaseQuestion | null
  posting: GoodsInPosting
}

const fail = (code: ReturnCaseError['code'], message: string): never => {
  throw new ReturnCaseError(code, message)
}

function parseQty(value: DecimalInput, label: string): Decimal {
  let figure: Decimal
  try {
    figure = toDecimal(value)
  } catch {
    return fail('invalid_input', `${label} is not a number`)
  }
  if (value === null || value === undefined || value === '' || !figure.isFinite() || figure.decimalPlaces() > 4 || !figure.gt(0) || figure.gte(100_000_000)) {
    return fail('invalid_input', `${label} must be above zero, with at most 4 decimals`)
  }
  return figure
}

async function requireSwitch(tx: Tx): Promise<void> {
  if (!(await readReturnCasesEnabled(tx))) fail('switched_off', 'Return cases are switched off.')
}

const receiptRecord = (value: Prisma.JsonValue): ReceiptRecord => value as unknown as ReceiptRecord

/** A lost race on a unique key (the same request id twice at once) is run again, and then answers from what is stored. */
async function retryOnUnique<T>(run: () => Promise<T>): Promise<T> {
  try {
    return await run()
  } catch (error) {
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') return run()
    throw error
  }
}

async function lockCaseOfOrder(tx: Tx, caseId: string) {
  const found = await tx.returnCase.findUnique({ where: { id: caseId }, select: { orderId: true } })
  if (!found) return fail('case_not_found', 'There is no such return case.')
  await lockSalesOrder(tx, found.orderId)
  return tx.returnCase.findUniqueOrThrow({
    where: { id: caseId },
    select: {
      id: true, number: true, orderId: true, kind: true, stage: true, decidedAt: true, rejectedAt: true, withdrawnAt: true,
      closedAt: true, openQuestion: true, receivedAt: true, refundDueAt: true, order: { select: { erasedAt: true } },
    },
  })
}

async function caseLineIds(tx: Tx, caseLineId: string): Promise<{ caseId: string }> {
  const line = await tx.returnCaseLine.findUnique({ where: { id: caseLineId }, select: { caseId: true } })
  return line ?? fail('case_not_found', 'There is no such return case line.')
}

/** What a case line has had back, worked out from its live receipts: line units, or units of its single component. */
async function lineArrivals(tx: Tx, caseLineId: string, units: OrderUnits, line: { salesOrderLineId: string; componentProductId: string | null }) {
  const receipts = await tx.returnCaseReceipt.findMany({ where: { caseLineId, reversedAt: null }, select: { productId: true, qty: true, destination: true } })
  const sum = (rows: typeof receipts) => rows.reduce((total, row) => total.add(row.qty), ZERO)
  const orderLine = units.lines.get(line.salesOrderLineId)
  const requirements = orderLine?.requirements ?? []
  const isKit = line.componentProductId === null && (requirements.length > 1 || requirements.some((requirement) => !requirement.factor.eq(1)))
  if (!isKit) {
    return { received: sum(receipts.filter((row) => row.destination !== SCRAP)), scrapped: sum(receipts.filter((row) => row.destination === SCRAP)) }
  }
  // A whole kit is back when every part of it is.
  const wholeKits = (rows: typeof receipts) => requirements.reduce<Decimal | null>((fewest, requirement) => {
    const kits = sum(rows.filter((row) => row.productId === requirement.productId)).div(requirement.factor).floor()
    return fewest === null || kits.lt(fewest) ? kits : fewest
  }, null) ?? ZERO
  const arrived = wholeKits(receipts)
  const intoStock = wholeKits(receipts.filter((row) => row.destination !== SCRAP))
  const received = intoStock.lt(arrived) ? intoStock : arrived
  return { received, scrapped: arrived.sub(received) }
}

async function averageAt(tx: Tx, productId: string, at: Date): Promise<Decimal> {
  const layers = await tx.costLayer.findMany({ where: { productId, receivedAt: { lte: at } }, select: { receivedQty: true, unitCostBase: true } })
  const qty = layers.reduce((total, layer) => total.add(layer.receivedQty), ZERO)
  if (!qty.gt(0)) return ZERO
  return roundQuantity(layers.reduce((total, layer) => total.add(toDecimal(layer.receivedQty).mul(layer.unitCostBase)), ZERO).div(qty), 6)
}

/** Gives every picked unit a unit cost. A unit whose dispatch cost is not on record is never valued at 0 silently. */
async function priceUnits(
  tx: Tx,
  picked: readonly DispatchedUnits[],
  params: { productId: string; warehouseId: string; operatorCost: Decimal | null },
): Promise<{ units: Array<DispatchedUnits & { unitCostBase: Decimal }>; basis: CostBasis }> {
  if (params.operatorCost && picked.every((entry) => entry.unitCostBase !== null)) {
    return fail('cost_known', 'The cost at which these units left is on record, so no other cost can be given.')
  }
  let basis: CostBasis = 'dispatch'
  const units: Array<DispatchedUnits & { unitCostBase: Decimal }> = []
  for (const entry of picked) {
    if (entry.unitCostBase !== null) {
      units.push({ ...entry, unitCostBase: entry.unitCostBase })
      continue
    }
    if (params.operatorCost) {
      basis = 'operator'
      units.push({ ...entry, unitCostBase: params.operatorCost })
      continue
    }
    let cost = await averageAt(tx, params.productId, entry.sentAt)
    if (cost.gt(0)) {
      if (basis === 'dispatch') basis = 'average_at_dispatch'
    } else {
      cost = toDecimal(await getAverageUnitCost(tx, params.productId, params.warehouseId))
      if (!cost.gt(0)) cost = toDecimal(await getHistoricalAverageUnitCost(tx, params.productId))
      if (!cost.gt(0)) return fail('cost_unknown', 'No cost is on record for these units and IMS has no average cost for the product. Someone who may adjust stock has to give the unit cost.')
      basis = 'average_today'
    }
    units.push({ ...entry, unitCostBase: roundQuantity(cost, 6) })
  }
  return { units, basis }
}

/**
 * Books goods that arrived (or goods to be scrapped) on one line of a return case.
 *
 * Refused (`ReturnCaseError.code`): `case_rejected`, `case_withdrawn`, `case_undecided` (except a case of kind UNKNOWN, where goods are
 * booked first and decided later), `line_is_cancel`, `wrong_product`, `shipped_unreadable`, `more_than_dispatched`,
 * `warehouse_unavailable`, `cost_unknown`, `cost_known`, `over_approved` (only when asked to), `idempotency_conflict`.
 */
export async function bookReturnGoodsIn(input: BookReturnGoodsInInput, client: Client = db, now: Date = new Date()): Promise<BookingResult> {
  const qty = parseQty(input.qty, 'The quantity')
  if (!input.requestId?.trim()) fail('invalid_input', 'A booking needs a request id.')
  if (!input.destination) fail('invalid_input', 'A booking names a warehouse or SCRAP.')
  const operatorCost = input.unitCost ? toDecimal(input.unitCost.unitCostBase) : null
  if (operatorCost && (!operatorCost.isFinite() || operatorCost.lt(0) || operatorCost.decimalPlaces() > 6)) fail('invalid_input', 'The unit cost must not be negative and has at most 6 decimals.')
  if (operatorCost && input.destination === SCRAP) fail('invalid_input', 'Scrapped goods carry no cost.')
  if (operatorCost?.isZero() && !input.unitCost?.confirmedZero) fail('zero_cost_unconfirmed', 'A unit cost of 0 puts these goods into stock as worth nothing. Confirm that this is meant.')
  const fingerprint = createHash('sha256')
    .update(JSON.stringify([input.caseLineId, input.productId, qty.toFixed(4), input.destination, operatorCost?.toFixed(6) ?? null]))
    .digest('hex')
  const settings = await getAccountingSettings()
  const result = await retryOnUnique(() => client.$transaction(async (tx) => bookInTx(tx, input, { qty, operatorCost, fingerprint, settings, now }), TX_OPTIONS))
  // After the commit, also on a repeat: the first attempt may have stopped between its commit and here.
  if (result.booking.stocked) await afterStockArrived(input.productId, result.booking.caseId, result.caseNumber)
  return result.booking
}

async function bookInTx(
  tx: Tx,
  input: BookReturnGoodsInInput,
  params: { qty: Decimal; operatorCost: Decimal | null; fingerprint: string; settings: AccountingSettings; now: Date },
): Promise<{ booking: BookingResult; caseNumber: string }> {
  const { qty, now } = params
  const { caseId } = await caseLineIds(tx, input.caseLineId)
  const returnCase = await lockCaseOfOrder(tx, caseId)

  const earlier = await tx.returnCaseReceipt.findUnique({ where: { requestId: input.requestId }, select: { id: true, requestFingerprint: true, unitCosts: true, destination: true, reversedAt: true, caseLine: { select: { caseId: true } } } })
  if (earlier) {
    if (earlier.requestFingerprint !== params.fingerprint) fail('idempotency_conflict', 'This request id was already used for a different booking.')
    if (earlier.reversedAt) fail('idempotency_conflict', 'This booking has been taken back, so its request id cannot be used again.')
    const record = receiptRecord(earlier.unitCosts)
    return { caseNumber: returnCase.number, booking: resultOf(earlier.id, caseId, returnCase.stage, record, earlier.destination, true) }
  }
  await requireSwitch(tx)

  const line = await tx.returnCaseLine.findUniqueOrThrow({
    where: { id: input.caseLineId },
    select: { salesOrderLineId: true, componentProductId: true, route: true, approvedQty: true, notArrivedQty: true },
  })
  if (returnCase.rejectedAt) fail('case_rejected', 'This case was rejected. Nothing can be booked on it.')
  // A withdrawn case holds none of the order's units, so goods that come anyway are another case's.
  if (returnCase.withdrawnAt) fail('case_withdrawn', 'The customer withdrew this case, so nothing is booked on it. Open a new case for the order and book the goods there.')
  if (!returnCase.decidedAt && returnCase.kind !== 'UNKNOWN') fail('case_undecided', 'Decide the case first, then book the goods.')
  if (line.route === 'CANCEL') fail('line_is_cancel', 'These units were to be cancelled, not sent back. Book the goods on the return line.')

  const units = await readOrderUnits(tx, returnCase.orderId)
  const orderLine = units.lines.get(line.salesOrderLineId)
  if (!orderLine) return fail('case_not_found', 'The order line of this case line is not on the order.')
  if (orderLine.unreadable) fail('shipped_unreadable', 'What was shipped on this order line cannot be counted. Book the goods as a stock adjustment.')
  const isPart = line.componentProductId ? line.componentProductId === input.productId : orderLine.requirements.some((requirement) => requirement.productId === input.productId)
  if (!isPart) fail('wrong_product', 'This product is not what the case line is about.')

  const choice = pickReturnUnits(units, line.salesOrderLineId, input.productId, qty)
  if ('available' in choice) {
    return fail('more_than_dispatched', `Only ${choice.available.toString()} of these units were sent and have not come back already.`)
  }

  const scrap = input.destination === SCRAP
  const warehouse = scrap ? null : await tx.warehouse.findUnique({ where: { id: input.destination }, select: { id: true, active: true, code: true } })
  if (!scrap && !warehouse?.active) fail('warehouse_unavailable', 'Choose an active warehouse.')
  const product = await tx.product.findUniqueOrThrow({ where: { id: input.productId }, select: { sku: true, type: true } })
  const stocked = !scrap && isStockTrackedProductType(product.type)

  let basis: CostBasis = scrap ? 'scrap' : 'not_stock_tracked'
  let recorded: ReceiptRecord['units'] = choice.picked.map((entry) => ({
    shipmentLineId: entry.shipmentLineId, costLayerId: entry.costLayerId, qty: entry.qty.toFixed(), unitCostBase: entry.unitCostBase?.toFixed(6) ?? null,
  }))
  let priced: Array<DispatchedUnits & { unitCostBase: Decimal }> = []
  if (stocked) {
    // Stock level first, then cost layers, as every stock writer does.
    await lockStockLevelRow(tx, input.productId, warehouse!.id)
    const result = await priceUnits(tx, choice.picked, { productId: input.productId, warehouseId: warehouse!.id, operatorCost: params.operatorCost })
    basis = result.basis
    priced = result.units
    recorded = priced.map((entry) => ({
      shipmentLineId: entry.shipmentLineId, costLayerId: entry.costLayerId, qty: entry.qty.toFixed(), unitCostBase: entry.unitCostBase.toFixed(6),
      // Not in COGS yet: the batch that costs the shipment credits these (lib/domain/accounting/unjournaled-return-cogs.ts).
      ...(entry.costed ? {} : { costed: false as const }),
    }))
  } else if (params.operatorCost) {
    fail('invalid_input', 'No stock is booked for this product, so it takes no cost.')
  }

  const receipt = await tx.returnCaseReceipt.create({
    data: {
      caseLineId: input.caseLineId, productId: input.productId, qty: qty.toFixed(4), destination: input.destination,
      requestId: input.requestId, requestFingerprint: params.fingerprint, bookedAt: now, bookedById: input.actor.userId,
    },
    select: { id: true },
  })

  let movementId: string | null = null
  let posting: GoodsInPosting = { state: 'none', amount: '0', warrantyAmount: '0', connector: null, cogsBase: '0' }
  let value = ZERO
  if (stocked) {
    await applyReturnInboundStockTx(tx, {
      referenceType: RETURN_CASE_MOVEMENT_REFERENCE,
      referenceId: receipt.id,
      warehouseId: warehouse!.id,
      note: `Goods returned on case ${returnCase.number}`,
      rows: priced.map((entry) => ({
        productId: input.productId, qty: entry.qty.toNumber(), unitCostBase: entry.unitCostBase.toNumber(),
        poLineId: entry.poLineId, sourceCostLayerId: entry.costLayerId ?? undefined,
      })),
    })
    movementId = (await tx.stockMovement.findFirstOrThrow({ where: { type: 'RETURN_INBOUND', referenceType: RETURN_CASE_MOVEMENT_REFERENCE, referenceId: receipt.id }, select: { id: true } })).id
    const worth = (rows: typeof priced) => rows.reduce((total, entry) => total.add(entry.qty.mul(entry.unitCostBase)), ZERO)
    value = worth(priced)
    posting = await postGoodsInTx(
      tx,
      { receiptId: receipt.id, caseId, caseNumber: returnCase.number, sku: product.sku, now },
      { cost: worth(priced.filter((entry) => entry.costed)), notCostedValue: worth(priced.filter((entry) => !entry.costed)), warranty: orderLine.warrantyReplacement, settings: params.settings },
    )
  }

  if (input.refuseOverApproved && line.approvedQty !== null) {
    // Counted per product, so one part of a kit cannot run ahead unseen.
    const factor = line.componentProductId ? toDecimal(1) : orderLine.requirements.find((requirement) => requirement.productId === input.productId)!.factor
    const approved = toDecimal(line.approvedQty).mul(factor)
    const live = await tx.returnCaseReceipt.findMany({ where: { caseLineId: input.caseLineId, productId: input.productId, reversedAt: null }, select: { qty: true } })
    const booked = live.reduce((total, row) => total.add(row.qty), ZERO)
    if (booked.gt(approved)) fail('over_approved', `This is more than was approved on this line (${approved.toString()}). Nothing was booked.`)
  }

  // The case line's figures, and what the arrival says about the case.
  const arrived = await lineArrivals(tx, input.caseLineId, units, line)
  let notArrived = toDecimal(line.notArrivedQty)
  let notArrivedTaken = ZERO
  if (line.approvedQty !== null && notArrived.gt(0)) {
    const over = arrived.received.add(arrived.scrapped).add(notArrived).sub(line.approvedQty)
    if (over.gt(0)) {
      notArrivedTaken = over.lt(notArrived) ? over : notArrived
      notArrived = notArrived.sub(notArrivedTaken)
    }
  }
  // A case already asking about late goods is not closed any more, and these are late as well.
  const question: CaseQuestion | null = notArrivedTaken.gt(0) ? 'goods_after_not_arrived'
    : returnCase.closedAt || returnCase.openQuestion === 'goods_after_closed' ? 'goods_after_closed' : null
  await tx.returnCaseLine.update({
    where: { id: input.caseLineId },
    data: { receivedQty: arrived.received.toFixed(4), scrappedQty: arrived.scrapped.toFixed(4), notArrivedQty: notArrived.toFixed(4) },
  })
  if (question !== null && returnCase.openQuestion === null) await tx.returnCase.update({ where: { id: caseId }, data: { openQuestion: question } })

  const record: ReceiptRecord = { basis, units: recorded, value: roundQuantity(value, 6).toFixed(6), notArrivedTaken: notArrivedTaken.toFixed(4), question, posting }
  await tx.returnCaseReceipt.update({ where: { id: receipt.id }, data: { movementId, unitCosts: record as unknown as Prisma.InputJsonValue } })
  const stage = await restageReturnCase(tx, caseId, {
    code: scrap ? 'goods_scrapped' : 'goods_booked_in',
    now,
    actorId: input.actor.userId,
    data: {
      receiptId: receipt.id, caseLineId: input.caseLineId, productId: input.productId, qty: qty.toFixed(4), destination: input.destination,
      costBasis: basis, value: record.value, posting: posting.state,
      ...(params.operatorCost ? { unitCostBase: params.operatorCost.toFixed(6) } : {}),
      ...(question ? { question } : {}),
    },
  })
  return { caseNumber: returnCase.number, booking: resultOf(receipt.id, caseId, stage.stage, record, input.destination, false) }
}

function resultOf(receiptId: string, caseId: string, stage: DerivedStage['stage'], record: ReceiptRecord, destination: string, replayed: boolean): BookingResult {
  return {
    receiptId, caseId, replayed, stage,
    stocked: destination !== SCRAP && record.basis !== 'not_stock_tracked',
    costBasis: record.basis,
    value: record.value,
    posting: record.posting.state,
    question: record.question,
  }
}

/** The follow-ups every stock arrival gets. Never throws, and never silent: a failure is in the activity log. */
async function afterStockArrived(productId: string, caseId: string, caseNumber: string): Promise<void> {
  try {
    await allocateBackordersForProducts([productId], { source: 'customer_return', referenceId: caseId, referenceLabel: `return case ${caseNumber}` })
  } catch (error) {
    await logStockSideEffectFailure('backorder_allocation', error)
  }
  try {
    await enqueueStockSync([productId], 'IMS_CHANGE')
  } catch (error) {
    await logStockSideEffectFailure('stock_sync_enqueue', error)
  }
}

export type ReverseReturnReceiptResult = { receiptId: string; caseId: string; replayed: boolean; stage: DerivedStage['stage']; posting: GoodsInPosting['state'] }

/**
 * Takes a wrong booking back: the opposite stock movement, its cost layers removed, and the mirrored journal. Only while
 * the units are still there and untouched; refused with `units_used` otherwise.
 */
export async function reverseReturnReceipt(
  input: { receiptId: string; requestId: string; actor: StockAdjustActor },
  client: Client = db,
  now: Date = new Date(),
): Promise<ReverseReturnReceiptResult> {
  if (!input.requestId?.trim()) fail('invalid_input', 'Taking a booking back needs a request id.')
  const settings = await getAccountingSettings()
  const outcome = await retryOnUnique(() => client.$transaction(async (tx) => {
    const found = await tx.returnCaseReceipt.findUnique({ where: { id: input.receiptId }, select: { caseLine: { select: { caseId: true } } } })
    if (!found) return fail('case_not_found', 'There is no such booking.')
    const caseId = found.caseLine.caseId
    const returnCase = await lockCaseOfOrder(tx, caseId)
    const receipt = await tx.returnCaseReceipt.findUniqueOrThrow({
      where: { id: input.receiptId },
      select: {
        id: true, caseLineId: true, productId: true, qty: true, destination: true, movementId: true, unitCosts: true, reversedAt: true, reversalRequestId: true,
        caseLine: { select: { salesOrderLineId: true, componentProductId: true, approvedQty: true, receivedQty: true, scrappedQty: true, notArrivedQty: true } },
      },
    })
    const record = receiptRecord(receipt.unitCosts)
    if (receipt.reversedAt) {
      if (receipt.reversalRequestId !== input.requestId) fail('already_reversed', 'This booking has already been taken back.')
      return { replayed: true, caseId, caseNumber: returnCase.number, stage: returnCase.stage, posting: record.posting.state, productId: receipt.productId, warehouseId: receipt.destination, qty: toDecimal(receipt.qty), moved: receipt.movementId !== null }
    }
    await requireSwitch(tx)
    if (await tx.returnCaseReceipt.count({ where: { reversalRequestId: input.requestId } }) > 0) {
      fail('idempotency_conflict', 'This request id was already used for something else.')
    }
    const product = await tx.product.findUniqueOrThrow({ where: { id: receipt.productId }, select: { sku: true } })
    if (receipt.movementId) await takeStockBackTx(tx, { receiptId: receipt.id, movementId: receipt.movementId, productId: receipt.productId, warehouseId: receipt.destination, caseNumber: returnCase.number, now })
    const orderLine = await tx.salesOrderLine.findUnique({ where: { id: receipt.caseLine.salesOrderLineId }, select: { warrantyReplacement: true } })
    const warranty = orderLine?.warrantyReplacement === true
    const posting = await postGoodsInUndoTx(tx, { receiptId: receipt.id, caseId, caseNumber: returnCase.number, sku: product.sku, now }, record.posting, {
      // What the daily batch has since credited for units it had not costed when they were booked.
      batchCredit: readCaseBatchCredit(receipt.unitCosts),
      uncostedValue: readCaseUncostedValue(receipt.unitCosts),
      warranty,
      settings,
    })
    await tx.returnCaseReceipt.update({ where: { id: receipt.id }, data: { reversedAt: now, reversedById: input.actor.userId, reversalRequestId: input.requestId } })

    const units = await readOrderUnits(tx, returnCase.orderId)
    const arrived = await lineArrivals(tx, receipt.caseLineId, units, receipt.caseLine)
    let notArrived = toDecimal(receipt.caseLine.notArrivedQty).add(record.notArrivedTaken)
    if (receipt.caseLine.approvedQty !== null) {
      const room = toDecimal(receipt.caseLine.approvedQty).sub(arrived.received).sub(arrived.scrapped)
      if (notArrived.gt(room)) notArrived = room.gt(0) ? room : ZERO
    }
    await tx.returnCaseLine.update({
      where: { id: receipt.caseLineId },
      data: { receivedQty: arrived.received.toFixed(4), scrappedQty: arrived.scrapped.toFixed(4), notArrivedQty: notArrived.toFixed(4) },
    })
    // The case asks as long as a standing booking, made since it was last settled, gives it reason to.
    if (returnCase.openQuestion !== null && record.question) {
      const settled = await tx.returnCaseEvent.findFirst({ where: { caseId, code: 'question_answered' }, orderBy: { at: 'desc' }, select: { at: true } })
      const others = await tx.returnCaseReceipt.findMany({
        where: { reversedAt: null, caseLine: { caseId }, ...(settled ? { bookedAt: { gt: settled.at } } : {}) },
        orderBy: [{ bookedAt: 'asc' }, { id: 'asc' }],
        select: { unitCosts: true },
      })
      const reasons = others.flatMap((other) => receiptRecord(other.unitCosts).question ?? [])
      const openQuestion = reasons.includes(returnCase.openQuestion as CaseQuestion) ? returnCase.openQuestion : reasons[0] ?? null
      await tx.returnCase.update({ where: { id: caseId }, data: { openQuestion } })
    }
    const stage = await restageReturnCase(tx, caseId, {
      code: 'goods_booking_taken_back',
      now,
      actorId: input.actor.userId,
      data: { receiptId: receipt.id, caseLineId: receipt.caseLineId, productId: receipt.productId, qty: toDecimal(receipt.qty).toFixed(4), destination: receipt.destination, posting: posting.state },
    })
    return { replayed: false, caseId, caseNumber: returnCase.number, stage: stage.stage, posting: posting.state, productId: receipt.productId, warehouseId: receipt.destination, qty: toDecimal(receipt.qty), moved: receipt.movementId !== null }
  }, TX_OPTIONS))

  if (outcome.moved) {
    try {
      await releaseOverallocations(
        [{ productId: outcome.productId, warehouseId: outcome.warehouseId }],
        { source: 'stock_adjustment', referenceId: outcome.caseId, referenceLabel: `booking taken back on return case ${outcome.caseNumber}` },
      )
    } catch (error) {
      await logStockSideEffectFailure('overallocation_release', error)
    }
    try {
      await enqueueStockSync([outcome.productId], 'IMS_CHANGE')
    } catch (error) {
      await logStockSideEffectFailure('stock_sync_enqueue', error)
    }
  }
  return { receiptId: input.receiptId, caseId: outcome.caseId, replayed: outcome.replayed, stage: outcome.stage, posting: outcome.posting }
}

/** The units of one booking leave again, exactly: refused unless every one of them is still there and nothing was built on it. */
async function takeStockBackTx(
  tx: Tx,
  params: { receiptId: string; movementId: string; productId: string; warehouseId: string; caseNumber: string; now: Date },
): Promise<void> {
  const refuse = (why: string) => fail('units_used', `These units cannot be taken back out: ${why}. Correct the stock with a stock adjustment instead, and leave this booking as it is.`)
  const movement = await tx.stockMovement.findUnique({ where: { id: params.movementId }, select: { qty: true, unitCostBase: true, totalValueBase: true } })
  if (!movement) return refuse('their stock movement is no longer on record')
  const level = await lockStockLevelRow(tx, params.productId, params.warehouseId)
  const layers = await tx.costLayer.findMany({ where: { returnMovementId: params.movementId }, select: { id: true, receivedQty: true, remainingQty: true } })
  const ids = layers.map((layer) => layer.id)
  if (ids.length > 0) await tx.$queryRaw`SELECT id FROM cost_layers WHERE id IN (${Prisma.join(ids)}) ORDER BY id FOR UPDATE`
  const locked = await tx.costLayer.findMany({ where: { id: { in: ids } }, select: { id: true, receivedQty: true, remainingQty: true, unitCostBase: true } })
  if (!locked.reduce((total, layer) => total.add(layer.receivedQty), ZERO).eq(movement.qty)) refuse('their cost layers are no longer complete')
  if (locked.some((layer) => !toDecimal(layer.remainingQty).eq(layer.receivedQty))) refuse('some of them have been used or sent out since')
  if (await tx.costLayerRevaluation.count({ where: { costLayerId: { in: ids } } }) > 0) refuse('their cost has been revalued since')
  if (await tx.cogsEntry.count({ where: { costLayerId: { in: ids } } }) > 0) refuse('a sale has drawn on them')
  const naming = ids.map((costLayerId) => ({ costLayerSnapshot: { array_contains: [{ costLayerId }] } }))
  const [allocations, shipmentLines, derived] = await Promise.all([
    // Only the rows that name one of these layers: a product's whole history is not read under the lock.
    tx.orderAllocation.findMany({ where: { productId: params.productId, OR: naming }, select: { costLayerSnapshot: true } }),
    tx.shipmentLine.findMany({ where: { productId: params.productId, OR: naming }, select: { costLayerSnapshot: true } }),
    tx.costLayerSourceLine.count({ where: { sourceCostLayerId: { in: ids } } }),
  ])
  if (derived > 0 || (ids.length > 0 && allocations.length + shipmentLines.length > 0)) {
    refuse('an order or another cost layer is costed against them')
  }
  if (level.quantity.sub(level.reservedQty).lt(movement.qty)) refuse('they are no longer free in the warehouse (reserved for an order, or counted out)')

  await tx.stockLevel.update({ where: { productId_warehouseId: { productId: params.productId, warehouseId: params.warehouseId } }, data: { quantity: { decrement: movement.qty } } })
  const out = await tx.stockMovement.create({
    select: { id: true },
    data: {
      type: 'ADJUSTMENT',
      createdAt: params.now,
      productId: params.productId,
      fromWarehouseId: params.warehouseId,
      qty: movement.qty,
      unitCostBase: movement.unitCostBase,
      totalValueBase: movement.totalValueBase,
      note: `Booking of returned goods taken back (case ${params.caseNumber})`,
      referenceType: RETURN_CASE_UNDO_REFERENCE,
      referenceId: params.receiptId,
    },
  })
  // The booking's own layers are used up by the movement that takes it back (every outbound movement names the layers it
  // drew on). Their source links go: a later landed-cost correction must not reach these units a second time.
  const consumed = locked.map((layer) => ({ costLayerId: layer.id, qty: toDecimal(layer.receivedQty), unitCostBase: toDecimal(layer.unitCostBase) }))
  await tx.cogsEntry.createMany({ data: consumed.map((entry) => cogsEntryDataFromConsumed(out.id, entry)) })
  await tx.costLayer.updateMany({ where: { id: { in: ids } }, data: { remainingQty: 0, poLineId: null } })
  await tx.costLayerSourceLine.deleteMany({ where: { costLayerId: { in: ids } } })
}

/** Records that units awaited back never arrived. Posts nothing and moves nothing. */
export async function markNotArrived(
  input: { caseLineId: string; qty: DecimalInput; reason: string; requestId: string; actor: ReturnSupportActor },
  client: Client = db,
  now: Date = new Date(),
): Promise<{ caseId: string; replayed: boolean; stage: DerivedStage['stage'] }> {
  const qty = parseQty(input.qty, 'The quantity')
  const reason = input.reason?.trim()
  if (!reason) fail('invalid_input', 'Say why these units will not arrive.')
  if (!input.requestId?.trim()) fail('invalid_input', 'A request id is needed.')
  return client.$transaction(async (tx) => {
    const { caseId } = await caseLineIds(tx, input.caseLineId)
    const returnCase = await lockCaseOfOrder(tx, caseId)
    const earlier = await tx.returnCaseEvent.findFirst({ where: { caseId, code: 'never_arrived', data: { path: ['requestId'], equals: input.requestId } }, select: { data: true } })
    if (earlier) {
      const data = earlier.data as { caseLineId?: string; qty?: string }
      if (data.caseLineId !== input.caseLineId || data.qty !== qty.toFixed(4)) fail('idempotency_conflict', 'This request id was already used for something else.')
      return { caseId, replayed: true, stage: returnCase.stage }
    }
    await requireSwitch(tx)
    const line = await tx.returnCaseLine.findUniqueOrThrow({ where: { id: input.caseLineId }, select: { route: true, approvedQty: true, receivedQty: true, scrappedQty: true, notArrivedQty: true } })
    if (!returnCase.decidedAt || returnCase.rejectedAt || returnCase.withdrawnAt || line.route !== 'RETURN') fail('not_awaited', 'No goods are awaited on this line.')
    const awaited = toDecimal(line.approvedQty ?? 0).sub(line.receivedQty).sub(line.scrappedQty).sub(line.notArrivedQty)
    if (qty.gt(awaited)) fail('not_awaited', `Only ${(awaited.gt(0) ? awaited : ZERO).toString()} units are still awaited on this line.`)
    await tx.returnCaseLine.update({ where: { id: input.caseLineId }, data: { notArrivedQty: toDecimal(line.notArrivedQty).add(qty).toFixed(4), notArrivedReason: returnCase.order.erasedAt ? null : reason } })
    const stage = await restageReturnCase(tx, caseId, { code: 'never_arrived', now, actorId: input.actor.userId, data: { requestId: input.requestId, caseLineId: input.caseLineId, qty: qty.toFixed(4) } })
    return { caseId, replayed: false, stage: stage.stage }
  }, TX_OPTIONS)
}

const DAY_MS = 24 * 60 * 60 * 1000
const WITHDRAWAL_REFUND_DAYS = 14

/** Records when the customer showed they had sent the goods. For a withdrawal the refund is then due no earlier than that. */
export async function recordProofOfSending(
  input: { caseId: string; sentOn: Date; actor: ReturnSupportActor },
  client: Client = db,
  now: Date = new Date(),
): Promise<{ refundDueAt: Date | null; stage: DerivedStage['stage'] }> {
  if (!(input.sentOn instanceof Date) || Number.isNaN(input.sentOn.getTime()) || input.sentOn.getTime() > now.getTime() + DAY_MS) {
    fail('invalid_input', 'The day of sending must be a date that has passed.')
  }
  return client.$transaction(async (tx) => {
    const returnCase = await lockCaseOfOrder(tx, input.caseId)
    await requireSwitch(tx)
    if (returnCase.rejectedAt || returnCase.withdrawnAt) fail('not_awaited', 'No goods are awaited on this case.')
    const dueFromReceipt = returnCase.receivedAt.getTime() + WITHDRAWAL_REFUND_DAYS * DAY_MS
    const refundDueAt = returnCase.kind === 'WITHDRAWAL' ? new Date(Math.max(dueFromReceipt, input.sentOn.getTime())) : returnCase.refundDueAt
    await tx.returnCase.update({ where: { id: input.caseId }, data: { proofOfSendingAt: input.sentOn, refundDueAt } })
    const stage = await restageReturnCase(tx, input.caseId, { code: 'proof_of_sending', now, actorId: input.actor.userId, data: { sentOn: input.sentOn.toISOString() } })
    return { refundDueAt, stage: stage.stage }
  }, TX_OPTIONS)
}

/** Staff have looked at what the case was asking about. */
export async function resolveReturnCaseQuestion(
  input: { caseId: string; actor: ReturnSupportActor },
  client: Client = db,
  now: Date = new Date(),
): Promise<{ stage: DerivedStage['stage'] }> {
  return client.$transaction(async (tx) => {
    const returnCase = await lockCaseOfOrder(tx, input.caseId)
    await requireSwitch(tx)
    if (returnCase.openQuestion === null) return { stage: returnCase.stage }
    await tx.returnCase.update({ where: { id: input.caseId }, data: { openQuestion: null } })
    const stage = await restageReturnCase(tx, input.caseId, { code: 'question_answered', now, actorId: input.actor.userId, data: { question: returnCase.openQuestion } })
    return { stage: stage.stage }
  }, TX_OPTIONS)
}
