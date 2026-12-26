import type { Prisma } from '@/app/generated/prisma/client'
import { isShadowedObligation, LEDGER_STANDING_SELECT, mayHaveReachedLedger } from '@/lib/domain/accounting/ledger-standing'
import { parseCostLayerSnapshot } from '@/lib/cost-layer-snapshots'
import { withHandPostSafety } from '@/lib/domain/accounting/hand-post-instruction'
import { clearAccountingPostingRefusal, restateOutstandingRefusalRemedy, type PostingRefusalClient } from '@/lib/domain/accounting/posting-refusal-inbox'
import { addMoney, multiplyMoney, roundQuantity, toDecimal, type Decimal } from '@/lib/domain/math/decimal'

/**
 * Stock that came back BEFORE its shipment was journaled (o3d-hqvrp.32).
 *
 * A refund that returns units of a shipment the daily batch has not journaled yet restocks them at the issued
 * cost, with a cost layer, but its accounting staging only reads JOURNALED shipments, so it records no COGS
 * reversal. Group B later journals the shipment's full COGS (DR COGS / CR Allocated Inventory) without knowing
 * the units came back, which would leave the returned layer with no Inventory debit and COGS overstated.
 *
 * So when Group B journals a shipment it also books, in the same journal, the reversal for the units of THAT
 * shipment that came back: DR Inventory / CR COGS. The refund records which shipments its returned units came
 * from and what they cost (`SalesOrderRefund.returnCostSplit`), so each shipment books only its own share, in
 * whichever batch run journals it, and the rest is booked by the runs that journal the other shipments. Net:
 * COGS = shipped - returned, and the Inventory debit equals the returned cost layers.
 *
 * A refund can span a journaled and an unjournaled shipment: staging then restocks the journaled units with their
 * COGS reversal, the fallback rows restock the rest, and `returnCostSplit` is rewritten to the fallback-restocked
 * shares only. Group B books each such share, less whatever a staged COGS reversal already covers for that shipment.
 *
 * Exactly once per (refund, shipment): the booking is recorded as a COGS sub-ledger row keyed
 * `unjournaledReturnKey`, in the same transaction as the journal. A share is capped by the shipment's own COGS,
 * so the reversal can never make a shipment's COGS negative.
 */
export function unjournaledReturnKey(refundId: string, shipmentId: string): string {
  return `refund-unjournaled-return:${refundId}:${shipmentId}`
}

/** `warrantyAmount`: the part of `amount` that returned warranty replacement lines (credited to the warranty account), from the refund's own per-line split. */
export type UnjournaledReturnCredit = { orderId: string; refundId?: string; caseReceiptId?: string; shipmentId: string; amount: Decimal; warrantyAmount: Decimal }

export const caseUnjournaledKey = (receiptId: string, shipmentId: string): string => `return-case-unjournaled:${receiptId}:${shipmentId}`
export const unjournaledCreditKey = (credit: UnjournaledReturnCredit): string =>
  credit.caseReceiptId ? caseUnjournaledKey(credit.caseReceiptId, credit.shipmentId) : unjournaledReturnKey(credit.refundId!, credit.shipmentId)

/**
 * The part of a booking no batch had costed is owed under its own key: a booking can also owe the part it posted at once
 * (refused by the queue), and the batch crediting the one must not clear the other.
 */
export const caseUncostedRefusalKey = (receiptId: string) =>
  ({ type: 'COGS_REVERSAL', referenceType: 'ReturnCaseReceipt', referenceId: receiptId, scope: 'not-yet-costed' })

/** The account a booking's cost side is in, as an operator reads it. */
export const caseCostSideName = (warranty: boolean): string => (warranty ? 'the warranty cost account' : 'Cost of goods sold')

/**
 * What the owed entry says once the daily batch has journaled a shipment of the booking without crediting it (it was
 * claimed at the time). No later run takes that shipment up again, so the whole entry stays with a person: the batch
 * credits no other shipment of the booking either, or part of it would be posted twice.
 */
export const caseBatchPassedRemedy = (warranty: boolean): string =>
  withHandPostSafety(`The nightly batch has journaled a shipment of these units without crediting them, so it will not credit this booking. Post DR Inventory / CR ${caseCostSideName(warranty)} by hand for the whole amount of this entry, then mark it handled. Releasing the claim does not hand it back to the batch.`)

/** What an entry somebody holds, or held, says once its booking has been taken back. */
export const CASE_TAKEN_BACK_REMEDY =
  'This booking has been taken back: nothing is owed for this entry. Anything already entered by hand for it is undone through the reminder listed for taking the booking back. Close this entry by marking it handled.'

/** Restates the entries still open on bookings that were taken back, those an earlier version left behind included. */
export async function restateTakenBackCaseEntries(client: Prisma.TransactionClient): Promise<void> {
  const open = await client.accountingPostingRefusal.findMany({
    where: { referenceType: 'ReturnCaseReceipt', resolvedAt: null },
    select: { type: true, referenceType: true, referenceId: true, scope: true },
  })
  if (open.length === 0) return
  const taken = await client.returnCaseReceipt.findMany({ where: { id: { in: open.map((row) => row.referenceId) }, reversedAt: { not: null } }, select: { id: true } })
  const ids = new Set(taken.map((row) => row.id))
  for (const key of open.filter((row) => ids.has(row.referenceId))) {
    await restateOutstandingRefusalRemedy(client as unknown as PostingRefusalClient, key, CASE_TAKEN_BACK_REMEDY)
  }
}

/** A unit of a case booking as its receipt records it; `costed: false` = not in COGS when it was booked. */
type CaseUnit = { shipmentLineId: string | null; qty: string; unitCostBase: string | null; costed?: boolean }

/** The value of a booking's not-yet-costed units, per source shipment. */
async function uncostedByShipment(tx: Prisma.TransactionClient, units: ReadonlyArray<CaseUnit>): Promise<Map<string, Decimal>> {
  const open = units.filter((unit) => unit.costed === false && unit.shipmentLineId && unit.unitCostBase)
  const values = new Map<string, Decimal>()
  if (open.length === 0) return values
  const lines = await tx.shipmentLine.findMany({ where: { id: { in: open.map((unit) => unit.shipmentLineId!) } }, select: { id: true, shipmentId: true } })
  const shipmentOf = new Map(lines.map((line) => [line.id, line.shipmentId]))
  for (const unit of open) {
    const shipmentId = shipmentOf.get(unit.shipmentLineId!)
    if (shipmentId) values.set(shipmentId, addMoney(values.get(shipmentId) ?? toDecimal(0), multiplyMoney(unit.qty, unit.unitCostBase!)))
  }
  return values
}

/**
 * What the batch has credited for a booking, per shipment; kept on the booking's receipt (6dp). `batchCreditNotMirrored`:
 * the shipments whose credit never reached the accounts when the booking was taken back, so a rebuilt journal leaves it out.
 */
type CaseReceiptCosts = { units?: CaseUnit[]; batchCredit?: Record<string, string>; batchCreditNotMirrored?: string[] }
const costsOf = (value: unknown): CaseReceiptCosts => (value ?? {}) as CaseReceiptCosts

/** Records on the booking that the batch has credited it, in the transaction of the batch's journal. */
export async function recordCaseBatchCredit(tx: Prisma.TransactionClient, credit: { caseReceiptId: string; shipmentId: string; amount: Decimal }): Promise<void> {
  const receipt = await tx.returnCaseReceipt.findUniqueOrThrow({ where: { id: credit.caseReceiptId }, select: { unitCosts: true } })
  const costs = costsOf(receipt.unitCosts)
  await tx.returnCaseReceipt.update({
    where: { id: credit.caseReceiptId },
    data: { unitCosts: { ...costs, batchCredit: { ...costs.batchCredit, [credit.shipmentId]: credit.amount.toFixed(6) } } as unknown as Prisma.InputJsonValue },
  })
}

/** What the daily batch has credited for one booking, per shipment. */
export function readCaseBatchCredit(unitCosts: unknown): Record<string, string> {
  return costsOf(unitCosts).batchCredit ?? {}
}

/** The value of the units of a booking that were left to the batch. */
export function readCaseUncostedValue(unitCosts: unknown): Decimal {
  return (costsOf(unitCosts).units ?? [])
    .filter((unit) => unit.costed === false && unit.unitCostBase)
    .reduce((sum, unit) => addMoney(sum, multiplyMoney(unit.qty, unit.unitCostBase!)), toDecimal(0))
}

/** Whether a shipment of the booking's uncosted units has been journaled without its credit. `inRun`: being journaled now. */
export async function caseBatchPassed(tx: Prisma.TransactionClient, unitCosts: unknown, inRun: ReadonlySet<string> = new Set()): Promise<boolean> {
  const costs = costsOf(unitCosts)
  const uncredited = [...await uncostedByShipment(tx, costs.units ?? [])]
    .filter(([shipmentId, value]) => value.gt(0.005) && !inRun.has(shipmentId) && costs.batchCredit?.[shipmentId] === undefined)
    .map(([shipmentId]) => shipmentId)
  return uncredited.length > 0 && await tx.shipment.count({ where: { id: { in: uncredited }, shipmentJournalDate: { not: null } } }) > 0
}

/** Records on a booking that is being taken back which batch credits never reached the accounts. */
export async function recordCaseCreditNotMirrored(tx: Prisma.TransactionClient, caseReceiptId: string, shipmentIds: readonly string[]): Promise<void> {
  if (shipmentIds.length === 0) return
  const receipt = await tx.returnCaseReceipt.findUniqueOrThrow({ where: { id: caseReceiptId }, select: { unitCosts: true } })
  await tx.returnCaseReceipt.update({
    where: { id: caseReceiptId },
    data: { unitCosts: { ...costsOf(receipt.unitCosts), batchCreditNotMirrored: [...shipmentIds] } as unknown as Prisma.InputJsonValue },
  })
}

const caseReceiptsOfShipments = (shipmentIds: readonly string[]) =>
  ({ movementId: { not: null }, caseLine: { returnCase: { order: { shipments: { some: { id: { in: [...shipmentIds] } } } } } } })

/** The orders whose shipments have goods booked in on a return case: to be locked before their credits are read. */
export async function readCaseCreditOrderIds(tx: Prisma.TransactionClient, shipmentIds: readonly string[]): Promise<string[]> {
  const rows = await tx.returnCaseReceipt.findMany({ where: caseReceiptsOfShipments(shipmentIds), select: { caseLine: { select: { returnCase: { select: { orderId: true } } } } } })
  return [...new Set(rows.map((row) => row.caseLine.returnCase.orderId))].sort()
}

/**
 * The journal that mirrors a booking taken back was cancelled before it was sent, and nobody has it to post by hand: the
 * credit it was to take back must not come back with a rebuilt journal. A shadowed mirror counts as not posted: it only
 * takes back a credit inside an IMS journal for an IMS booking, which no other writer has a record of.
 */
async function caseMirrorCancelled(tx: Prisma.TransactionClient, receiptId: string): Promise<boolean> {
  const key = { type: 'COGS_REVERSAL' as const, referenceType: 'ReturnCaseReceiptReversal', referenceId: receiptId }
  const rows = await tx.accountingSyncLog.findMany({ where: key, select: LEDGER_STANDING_SELECT })
  if (rows.length === 0 || rows.some((row) => mayHaveReachedLedger(row) && !isShadowedObligation(row))) return false
  const owed = await tx.accountingPostingRefusal.findUnique({
    where: { type_referenceType_referenceId_scope: { ...key, scope: '' } },
    select: { resolvedAt: true, resolution: true },
  })
  return !owed || (owed.resolvedAt !== null && owed.resolution === 'queued')
}

async function caseCreditsToRebuild(tx: Prisma.TransactionClient, shipmentIds: readonly string[]): Promise<{ amount: Decimal; warrantyAmount: Decimal }> {
  const receipts = await tx.returnCaseReceipt.findMany({
    where: caseReceiptsOfShipments(shipmentIds),
    select: { id: true, reversedAt: true, unitCosts: true, caseLine: { select: { salesOrderLineId: true } } },
  })
  let amount = toDecimal(0)
  let warrantyAmount = toDecimal(0)
  for (const receipt of receipts) {
    const costs = costsOf(receipt.unitCosts)
    const credited = Object.entries(costs.batchCredit ?? {})
      .filter(([shipmentId]) => shipmentIds.includes(shipmentId) && !costs.batchCreditNotMirrored?.includes(shipmentId))
      .reduce((sum, [, value]) => addMoney(sum, toDecimal(value)), toDecimal(0))
    if (!credited.gt(0)) continue
    if (receipt.reversedAt && await caseMirrorCancelled(tx, receipt.id)) continue
    amount = addMoney(amount, credited)
    const line = await tx.salesOrderLine.findUnique({ where: { id: receipt.caseLine.salesOrderLineId }, select: { warrantyReplacement: true } })
    if (line?.warrantyReplacement) warrantyAmount = addMoney(warrantyAmount, credited)
  }
  return { amount, warrantyAmount }
}

/** What a staged COGS reversal of a refund already covers, per source shipment. */
function stagedByShipmentOf(lines: ReadonlyArray<{ costLayerSnapshot: unknown }>, shipmentIdByLine: ReadonlyMap<string, string>): Map<string, Decimal> {
  const staged = new Map<string, Decimal>()
  for (const line of lines) {
    for (const entry of parseCostLayerSnapshot(line.costLayerSnapshot)) {
      const shipmentId = entry.source === 'shipment' && entry.shipmentLineId ? shipmentIdByLine.get(entry.shipmentLineId) : undefined
      if (shipmentId) staged.set(shipmentId, addMoney(staged.get(shipmentId) ?? toDecimal(0), multiplyMoney(entry.qty, entry.unitCostBase)))
    }
  }
  return staged
}

/**
 * What refunds that restocked before the journal ran were credited with. The batch recorded each credit in the COGS
 * sub-ledger, less its warranty share; a credit that was all warranty left no row there, and is known by the refund's
 * restock having been made before the shipment was journaled.
 */
async function refundCreditsToRebuild(tx: Prisma.TransactionClient, shipmentIds: readonly string[]): Promise<{ amount: Decimal; warrantyAmount: Decimal }> {
  let amount = toDecimal(0)
  let warrantyAmount = toDecimal(0)
  const shipments = await tx.shipment.findMany({
    where: { id: { in: [...shipmentIds] } },
    select: { id: true, orderId: true, cogsBatchAmount: true, shipmentJournalDate: true, lines: { select: { id: true } } },
  })
  if (shipments.length === 0) return { amount, warrantyAmount }
  const refunds = await tx.salesOrderRefund.findMany({
    where: { orderId: { in: [...new Set(shipments.map((shipment) => shipment.orderId))] }, returnCostSplit: { not: null as never } },
    orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    select: { id: true, returnCostSplit: true, lines: { select: { costLayerSnapshot: true } } },
  })
  if (refunds.length === 0) return { amount, warrantyAmount }
  const rows = await tx.cogsSubledgerMovement.findMany({
    where: { idempotencyKey: { startsWith: 'refund-unjournaled-return:' }, sourceRef: { in: refunds.map((refund) => refund.id) } },
    select: { idempotencyKey: true, baseDelta: true },
  })
  const recorded = new Map(rows.map((row) => [row.idempotencyKey, toDecimal(row.baseDelta).neg()]))
  const shipmentById = new Map(shipments.map((shipment) => [shipment.id, shipment]))
  const shipmentIdByLine = new Map(shipments.flatMap((shipment) => shipment.lines.map((line) => [line.id, shipment.id] as const)))
  for (const refund of refunds) {
    const staged = stagedByShipmentOf(refund.lines, shipmentIdByLine)
    const split = Array.isArray(refund.returnCostSplit) ? refund.returnCostSplit as Array<{ shipmentId?: string; valueBase?: string; warrantyValueBase?: string }> : []
    for (const part of split) {
      const shipment = part.shipmentId ? shipmentById.get(part.shipmentId) : undefined
      if (!shipment || !part.valueBase) continue
      const value = toDecimal(part.valueBase)
      const warranty = toDecimal(part.warrantyValueBase ?? 0)
      const booked = recorded.get(unjournaledReturnKey(refund.id, shipment.id))
      let credited = toDecimal(0)
      if (booked) {
        credited = warranty.gt(0) && value.gt(warranty) ? roundQuantity(booked.mul(value).div(value.sub(warranty)), 6) : booked
      } else if (warranty.gt(0) && warranty.gte(value) && shipment.shipmentJournalDate && await tx.stockMovement.count({
        where: { type: 'RETURN_INBOUND', referenceType: 'SalesOrderRefund', referenceId: refund.id, createdAt: { lt: shipment.shipmentJournalDate } },
      }) > 0) {
        credited = roundQuantity(Math.min(value.sub(staged.get(shipment.id) ?? 0).toNumber(), Number(shipment.cogsBatchAmount ?? 0)), 6)
      }
      if (credited.lte(0.005)) continue
      amount = addMoney(amount, credited)
      warrantyAmount = addMoney(warrantyAmount, prorateWarrantyShare(part.warrantyValueBase, part.valueBase, credited))
    }
  }
  return { amount, warrantyAmount }
}

/**
 * What a shipment journal that is built again has to credit for stock that came back before it was first journaled:
 * refunds that restocked, and case bookings, except a booking taken back before its credit reached the accounts.
 */
export async function readReturnCreditsToRebuild(tx: Prisma.TransactionClient, shipmentIds: readonly string[]): Promise<{ amount: Decimal; warrantyAmount: Decimal }> {
  const [cases, refunds] = [await caseCreditsToRebuild(tx, shipmentIds), await refundCreditsToRebuild(tx, shipmentIds)]
  return { amount: addMoney(cases.amount, refunds.amount), warrantyAmount: addMoney(cases.warrantyAmount, refunds.warrantyAmount) }
}

/**
 * The same for goods booked in on a return case before their shipment was invoiced or deferred: nothing was posted for
 * them then, so the batch that costs the shipment books the reversal. A booking whose journal a person has taken to post
 * by hand, or marked handled, is left to that person; if the batch journals the shipment meanwhile, the entry says so.
 */
async function loadCaseCredits(
  tx: Prisma.TransactionClient,
  batch: ReadonlyMap<string, { shipmentId: string; orderId: string }>,
  remaining: Map<string, number>,
): Promise<UnjournaledReturnCredit[]> {
  const receipts = await tx.returnCaseReceipt.findMany({
    where: { reversedAt: null, movementId: { not: null }, caseLine: { returnCase: { orderId: { in: [...new Set([...batch.values()].map((s) => s.orderId))] } } } },
    orderBy: [{ bookedAt: 'asc' }, { id: 'asc' }],
    select: { id: true, unitCosts: true, caseLine: { select: { salesOrderLineId: true, returnCase: { select: { orderId: true } } } } },
  })
  const credits: UnjournaledReturnCredit[] = []
  for (const receipt of receipts) {
    const costs = costsOf(receipt.unitCosts)
    const values = await uncostedByShipment(tx, costs.units ?? [])
    if (![...values.keys()].some((shipmentId) => batch.has(shipmentId))) continue
    const key = caseUncostedRefusalKey(receipt.id)
    const owed = await tx.accountingPostingRefusal.findUnique({
      where: { type_referenceType_referenceId_scope: key },
      select: { resolvedAt: true, resolution: true, handPostClaimedAt: true },
    })
    if (owed?.resolvedAt && owed.resolution !== 'queued') continue
    const line = await tx.salesOrderLine.findUnique({ where: { id: receipt.caseLine.salesOrderLineId }, select: { warrantyReplacement: true } })
    if (owed && !owed.resolvedAt && (owed.handPostClaimedAt !== null || await caseBatchPassed(tx, receipt.unitCosts, new Set(batch.keys())))) {
      await restateOutstandingRefusalRemedy(tx as unknown as PostingRefusalClient, key, caseBatchPassedRemedy(line?.warrantyReplacement === true))
      continue
    }
    const mine: UnjournaledReturnCredit[] = []
    for (const [shipmentId, value] of values) {
      if (costs.batchCredit?.[shipmentId] !== undefined || !batch.has(shipmentId)) continue
      const cap = remaining.get(shipmentId) ?? 0
      const amount = roundQuantity(Math.min(value.toNumber(), cap), 6)
      if (amount.lte(0.005)) continue
      remaining.set(shipmentId, cap - amount.toNumber())
      mine.push({ orderId: receipt.caseLine.returnCase.orderId, caseReceiptId: receipt.id, shipmentId, amount, warrantyAmount: line?.warrantyReplacement ? amount : toDecimal(0) })
    }
    if (mine.length === 0) continue
    // The batch posts it now, so nobody is to post it by hand. Declined: a person has just taken it, and it stays theirs.
    if (owed && !owed.resolvedAt && (await clearAccountingPostingRefusal(tx as unknown as PostingRefusalClient, key)).outcome !== 'cleared') continue
    credits.push(...mine)
  }
  return credits
}

/** Pure: the warranty part of a (possibly trimmed) credit: warrantyValueBase x amount / valueBase at 6dp, never above the amount. */
export function prorateWarrantyShare(warrantyValueBase: string | undefined, valueBase: string | undefined, amount: Decimal): Decimal {
  if (!warrantyValueBase || !valueBase) return toDecimal(0)
  const value = toDecimal(valueBase)
  if (!value.gt(0)) return toDecimal(0)
  const share = roundQuantity(toDecimal(warrantyValueBase).mul(amount).div(value), 6)
  return share.gt(amount) ? amount : share
}

export async function loadUnjournaledReturnCredits(
  tx: Prisma.TransactionClient,
  batchShipments: ReadonlyArray<{ shipmentId: string; orderId: string; cogs: number }>,
): Promise<UnjournaledReturnCredit[]> {
  if (batchShipments.length === 0) return []
  const shipmentById = new Map(batchShipments.map((s) => [s.shipmentId, s]))
  const orderIds = [...new Set(batchShipments.map((s) => s.orderId))]
  const refunds = await tx.salesOrderRefund.findMany({
    where: { orderId: { in: orderIds }, deletedAt: null, returnWarehouseId: { not: null }, chargeback: false, returnInTransit: false, returnCostSplit: { not: null as never } },
    orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    select: { id: true, orderId: true, returnCostSplit: true, lines: { select: { costLayerSnapshot: true } } },
  })
  const remaining = new Map(batchShipments.map((s) => [s.shipmentId, s.cogs]))
  if (refunds.length === 0) return loadCaseCredits(tx, shipmentById, remaining)
  const refundIds = refunds.map((refund) => refund.id)
  const [movements, recorded] = await Promise.all([
    tx.stockMovement.findMany({
      where: { type: 'RETURN_INBOUND', referenceType: 'SalesOrderRefund', referenceId: { in: refundIds } },
      select: { referenceId: true },
    }),
    tx.cogsSubledgerMovement.findMany({
      where: { idempotencyKey: { startsWith: 'refund-unjournaled-return:' }, sourceRef: { in: refundIds } },
      select: { idempotencyKey: true },
    }),
  ])
  const shipmentLines = await tx.shipmentLine.findMany({ where: { shipmentId: { in: batchShipments.map((s) => s.shipmentId) } }, select: { id: true, shipmentId: true } })
  const shipmentIdByLine = new Map(shipmentLines.map((line) => [line.id, line.shipmentId]))
  const done = new Set(recorded.map((row) => row.idempotencyKey))
  const returned = new Set(movements.map((movement) => movement.referenceId))

  const credits: UnjournaledReturnCredit[] = []
  for (const refund of refunds) {
    // Only a return that was actually applied from the fallback rows (no staged shipment-source snapshot).
    if (!returned.has(refund.id)) continue
    // Only the part of a share that no staged COGS reversal covers is booked.
    const stagedByShipment = stagedByShipmentOf(refund.lines, shipmentIdByLine)
    const split = Array.isArray(refund.returnCostSplit) ? refund.returnCostSplit as Array<{ shipmentId?: string; valueBase?: string; warrantyValueBase?: string }> : []
    for (const part of split) {
      const shipment = part.shipmentId ? shipmentById.get(part.shipmentId) : undefined
      if (!shipment || shipment.orderId !== refund.orderId || !part.valueBase) continue
      if (done.has(unjournaledReturnKey(refund.id, shipment.shipmentId))) continue
      const cap = remaining.get(shipment.shipmentId) ?? 0
      const uncovered = toDecimal(part.valueBase).sub(stagedByShipment.get(shipment.shipmentId) ?? 0).toNumber()
      const amount = roundQuantity(Math.min(uncovered, cap), 6)
      if (amount.lte(0.005)) continue
      remaining.set(shipment.shipmentId, cap - amount.toNumber())
      credits.push({ orderId: refund.orderId, refundId: refund.id, shipmentId: shipment.shipmentId, amount, warrantyAmount: prorateWarrantyShare(part.warrantyValueBase, part.valueBase, amount) })
    }
  }
  return [...credits, ...await loadCaseCredits(tx, shipmentById, remaining)]
}
