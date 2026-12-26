import { Prisma } from '@/app/generated/prisma/client'
import type { AccountingSettings } from '@/lib/accounting'
import { accountingPayloadKey } from '@/lib/accounting/payload-key'
import { businessDateYmd } from '@/lib/business-date'
import { recordCogsSubledgerMovement } from '@/lib/domain/accounting/cogs-subledger-movement'
import { isShadowedOutcome, postingIsOwed, type EnqueueOutcomeLike } from '@/lib/domain/accounting/enqueue-outcome'
import { recordTransitSubledgerMovement } from '@/lib/domain/accounting/transit-subledger-movement'
import { purchaseOrderLineExpectedQty } from '@/lib/domain/inventory/po-line-landed-quantity'
import { roundQuantity, toDecimal, type Decimal } from '@/lib/domain/math/decimal'
import {
  allocateLandedCost,
  grossUnitCostForGoods,
  headerDiscountFactorForPo,
  landedAllocationBasis,
  unabsorbedBaseForQty,
} from '@/lib/domain/purchasing/landed-cost-allocation'

/**
 * A SUPPLIER CREDIT THE STOCK CANNOT CARRY GOES TO COST OF SALES (FRS 102 s13.6). Switch `landed_cost_floor_cogs_enabled`, ADMIN, off by default.
 *
 * WHERE THE AMOUNT SITS TODAY. A negative landed cost line (a supplier credit or rebate on the order or on a linked freight order) lowers the landed
 * unit cost, floored at 0.00 per PO line (landed-cost-allocation.ts, rule 4). The order's bills debit Stock in Transit with the goods and every cost
 * line, the credit line included (so the credit is a CREDIT on transit), and each receipt credits transit with the value it lays into Inventory,
 * which is the FLOORED value. So the part of the credit the floor did not absorb is left as a credit balance on Stock in Transit, with nothing to
 * clear it: the transit account under-states what is owed by exactly that amount, for ever.
 *
 * WHAT THIS DOES. It clears that credit to cost of sales: DR Stock in Transit / CR COGS (a COGS_JOURNAL), at the point the floor applies (a receipt
 * of the order, a recalculation of its landed cost). It is TARGET-STATE and idempotent, like the per-event FX variance journals: the target is
 * what the floor leaves unabsorbed on the order's receipt layers now; what was already journalled is the sum of this writer's own transit rows
 * (plus its shadows, below); only the difference is queued. A later freight change moves the target and the next event posts the adjustment; a cancelled freight order
 * takes its credit out of the allocation, the target falls to zero and the journal is reversed (DR COGS / CR Stock in Transit).
 *
 * THE SUB-LEDGERS. The journal moves both COGS and transit, so it records a COGS row (LANDED_COST_ADJUSTMENT, the landed-cost COGS_JOURNAL's own
 * source) and a transit row (LANDED_COST_CONSUMED_OFFSET, its transit leg), both keyed by the journal's own key (prefix `landed-floor-cogs:`), so
 * the COGS cross-check and the transit reconciliation (R11) tie by construction. The landed-cost revaluation journals of the ABSORBED part are
 * untouched (they carry only the floored delta), and the per-event FX variance journals ignore non-positive cost lines, so nothing is counted twice.
 *
 * WHICH LAYERS COUNT. The journal is the missing half of the RECEIPT's own transit drain: the receipt credits transit with the floored value, and
 * the floor stopped it crediting the unabsorbed part as well. It is therefore owed exactly where that receipt journal actually reached the ledger,
 * and nowhere else. A layer counts only when BOTH hold:
 *  - the producer seam would have produced the receipt's own journal live: `xeroProducerSeamVerdict` for STOCK_RECEIPT on the layer's receipt
 *    business date is not `shadow` (a receipt shadowed by the outbound write hold, phase P1, sent nothing, so there is no floored drain to
 *    complete; counting it would post a COGS credit against a transit debit that Xero never saw);
 *  - there is DURABLE evidence the receipt journal was queued: a STOCK_RECEIPT row of this order in the transit sub-ledger on that business date.
 *    The row is written only when the queue accepted the journal, so a receipt made with accounting sync off, or shadowed, or declined, has
 *    none, and turning sync on later does not make its layers count.
 * THE LIMITS, accepted and conservative (they leave the credit on transit, never post one that is not owed): a receipt of floored units only is
 * worth 0.00, writes no receipt journal and so no row, and IMS records no receipt-time sync state, so its layers do not count; the evidence is
 * matched by order and business date, not per receipt, so on a day with two receipts of the same order of which only one was journalled, both
 * count. The layers considered are the order's own receipt layers, the WMS alignment's included (not refund returns, opening stock or production
 * outputs).
 *
 * THE QUANTITY BASIS. Normally the allocation divides the cost lines over the ordered quantities. An order CLOSED SHORT spreads its freight over the
 * units that landed (po-close-short.ts, recalculateDirectLandedCosts with `landedQtyBasis`), and the close-short passes that basis in, before its
 * status write, whenever it revalues. AN ORDER ALREADY CLOSED IS OUT OF SCOPE: nothing reconciles it afterwards (a recalculation refuses a CLOSED
 * order and a CLOSED order takes no receipt), so an order closed before the switch was turned on keeps any floored credit on transit.
 *
 * THE PRODUCER HOLD'S SHADOW IS SETTLED. A journal the outbound write hold records as a SHADOW (nothing sent) writes no transit row, but it is not owed
 * either: IMS never sent that amount, so a live journal for it once the hold lifts would put a movement in the ledger that nothing on the other side of it ever reached. It is
 * recorded in `landed_floor_cogs_shadows` (the same rule as `purchase_fx_variance_shadows`), and the target-state sum counts those rows as POSTED beside
 * the transit rows: the next event of the order works out target less (live rows plus shadows) and posts only a real change. A change that takes an
 * amount back (the credit shrinks, the freight order is cancelled) first takes back the shadowed amount as a shadow row of the opposite sign (never a
 * live reversal of something Xero was never sent), and only the rest is journalled live. A journal the queue DECLINES is a different thing: it is owed,
 * nothing is recorded, and the next event queues it. (In practice the layer rule above makes a shadow rare: a layer counts only where the receipt's own
 * date was live, and the journal is dated on the event, which is never earlier.)
 *
 * COST. With the switch off: one read of the switch and one indexed lookup of this order's own rows (source_ref, source_type); nothing else. Once
 * this writer has journalled an order, the order keeps being reconciled even if the switch is turned off later, so a cancellation still reverses
 * what was posted. A supplier return of floored units is not netted (the credit was earned on the purchase).
 */

export const LANDED_FLOOR_COGS_SWITCH_KEY = 'landed_cost_floor_cogs_enabled'
export const LANDED_FLOOR_COGS_KEY_PREFIX = 'landed-floor-cogs:'

/** Same predicate as landed-cost-service.ts CONTRIBUTING_LANDED_COST_LINK_WHERE (a literal here to keep this module out of that one's import graph). */
const CONTRIBUTING_LINK_WHERE = { freightPO: { status: { not: 'CANCELLED' as const } } }

export class LandedFloorCogsRefusal extends Error {}

type Client = Prisma.TransactionClient

export async function readLandedFloorCogsEnabled(client: Pick<Client, 'setting'>): Promise<boolean> {
  // A narrow test double without settings reads the switch as off.
  if (typeof (client as Partial<Pick<Client, 'setting'>>).setting?.findUnique !== 'function') return false
  const row = await client.setting.findUnique({ where: { key: LANDED_FLOOR_COGS_SWITCH_KEY }, select: { value: true } })
  return row?.value === 'true'
}

/** The landed quantity per PO line, for a close-short basis (quantity divided over, value pro rata). */
export type LandedQtyBasis = ReadonlyMap<string, Prisma.Decimal | number | string>

/**
 * What the zero floor leaves unabsorbed on the order's own receipt layers NOW, exact Decimal (never negative), counting only the layers whose
 * receipt journal reached the ledger (see WHICH LAYERS COUNT in the header). `connector` is the chart's connector (the seam question);
 * `landedQtyBasis` is the close-short basis.
 */
export async function computeLandedFloorUnabsorbedTx(
  tx: Client,
  poId: string,
  options: { connector: string; landedQtyBasis?: LandedQtyBasis; env?: Record<string, string | undefined> },
): Promise<Decimal> {
  const po = await tx.purchaseOrder.findUnique({
    where: { id: poId },
    select: {
      subtotalBase: true,
      freightCostLines: { select: { id: true, amountBase: true, distributionMethod: true } },
      lines: {
        orderBy: [{ sortOrder: 'asc' }, { id: 'asc' }],
        select: {
          id: true,
          qty: true,
          qtyClosedShort: true,
          unitCostBase: true,
          totalBase: true,
          product: { select: { weight: true } },
          costLayers: {
            // The WMS alignment's layer carries its adjustment movement, so adjustmentMovementId is not a filter (no other writer sets it with a PO line).
            // Nor a supplier replacement's layer: it carries the value that left, which the recalculation never revalues.
            where: { returnMovementId: null, productionOrderId: null, isOpeningStock: false, replacementValueId: null },
            select: { goodsUnitCostBase: true, receivedQty: true, receivedAt: true },
          },
        },
      },
    },
  })
  const zero = new Prisma.Decimal(0)
  if (!po) return zero
  const links = await tx.landedCostLink.findMany({
    where: { primaryPoId: poId, ...CONTRIBUTING_LINK_WHERE },
    select: { freightPO: { select: { freightCostLines: { select: { id: true, amountBase: true, distributionMethod: true } } } } },
  })
  // The evidence: the business dates on which this order's receipt journal was queued (journal dates are stored as UTC midnight of the date).
  const receiptRows = await tx.transitSubledgerMovement.findMany({
    where: { sourceRef: poId, sourceType: 'STOCK_RECEIPT' },
    select: { journalDate: true },
  })
  const journalledDays = new Set(receiptRows.map((row) => row.journalDate.toISOString().slice(0, 10)))
  if (journalledDays.size === 0) return zero
  const { xeroProducerSeamVerdict } = await import('@/lib/domain/accounting/xero-producer-seam')
  const verdictByDay = new Map<string, boolean>()
  const counts = (receivedAt: Date): boolean => {
    const day = businessDateYmd(receivedAt)
    if (!journalledDays.has(day)) return false
    let live = verdictByDay.get(day)
    if (live === undefined) {
      live = xeroProducerSeamVerdict({
        connector: options.connector, type: 'STOCK_RECEIPT', payload: { date: day }, ...(options.env ? { env: options.env } : {}),
      }).kind !== 'shadow'
      verdictByDay.set(day, live)
    }
    return live
  }
  // The close-short basis, passed by the close-short itself (before its status write); see THE QUANTITY BASIS.
  const basis: LandedQtyBasis | undefined = options.landedQtyBasis
  const allocQty = (line: { id: string; qty: Prisma.Decimal; qtyClosedShort: Prisma.Decimal }): Decimal => (basis ? toDecimal(basis.get(line.id) ?? 0) : purchaseOrderLineExpectedQty(line))
  const headerDiscountFactor = headerDiscountFactorForPo(po)
  const allocation = allocateLandedCost(
    po.lines.map((line) => {
      const ordered = toDecimal(line.qty)
      const qty = allocQty(line)
      return {
        id: line.id,
        qty,
        unitCostBase: line.unitCostBase,
        // The value basis follows the quantity basis, exactly as recalculateDirectLandedCosts builds it, for a close-short or for closed units.
        totalBase: basis ? (ordered.gt(0) ? toDecimal(line.totalBase).mul(qty).div(ordered) : zero) : landedAllocationBasis(line).totalBase,
        weight: line.product?.weight ?? null,
        headerDiscountFactor,
      }
    }),
    [
      ...po.freightCostLines.map((costLine) => ({ ...costLine, sourceRank: 0 as const })),
      ...links.flatMap((link) => link.freightPO.freightCostLines.map((costLine) => ({ ...costLine, sourceRank: 1 as const }))),
    ],
  )
  const floorByLine = new Map(allocation.floors.map((floor) => [floor.lineId, floor]))
  let total = zero
  for (const line of po.lines) {
    const qty = allocQty(line)
    if (qty.lte(0)) continue
    const lineFloor = floorByLine.get(line.id)
    const landed = toDecimal(allocation.landedAmountByLine.get(line.id) ?? 0)
    for (const layer of line.costLayers) {
      if (!counts(layer.receivedAt)) continue
      // The same per-layer rule the recalculation applies (landed-cost-service.ts layerUnitCostAfterRecalc): a legacy layer takes the line's
      // floor, a layer laid at its own goods cost (per-event FX) takes the line's landed share on its own goods cost.
      const unfloored = layer.goodsUnitCostBase == null
        ? lineFloor?.unflooredGrossUnitCostBase
        : grossUnitCostForGoods(layer.goodsUnitCostBase, landed, qty).unfloored
      if (unfloored && unfloored.lt(0)) total = total.add(unabsorbedBaseForQty(unfloored, layer.receivedQty))
    }
  }
  return total
}

export type LandedFloorCogsResult = {
  poId: string
  poReference: string
  /** The signed transit movement queued now (+ = DR Stock in Transit / CR COGS), as text, or null when nothing was queued. */
  transitDelta: string | null
  /** The queue declined a journal that is owed (the next receipt or recalculation of the order queues what is still owed). */
  notQueued?: EnqueueOutcomeLike
  /** The producer-side hold recorded the journal as a shadow; nothing was sent. */
  shadowed?: { transitDelta: string; /** The amount taken back was itself an earlier shadow, settled as a shadow (nothing reversed live for it). */ reversal?: boolean }
  /** A WMS path that must not refuse its book-in: the refusal it would have raised, reported after the commit. */
  refused?: string
  /** The connector whose chart the journal was built for (named on the posting refusal). */
  chartConnector?: string | null
}

/** The accounting chart the caller read BEFORE its transaction (`getAccountingSettings()`); `null` = it could not be read. Required: no pooled read here. */
type Chart = Pick<AccountingSettings, 'connector' | 'syncEnabled' | 'cogsAccount'> | null

/** The order's shadow rows (journals the hold recorded instead of sending). A narrow test double without the table has none. */
async function readShadowRows(tx: Client, poId: string): Promise<Array<{ baseDelta: Prisma.Decimal }>> {
  if (typeof (tx as Partial<Client>).landedFloorCogsShadow?.findMany !== 'function') return []
  return tx.landedFloorCogsShadow.findMany({ where: { poId }, select: { baseDelta: true } })
}

/**
 * Reconcile the floored-credit journal of one order to its target. Runs inside the caller's transaction (a receipt, a landed-cost recalculation),
 * after the layers are written. Pass `chart` read before the transaction (a pooled read inside it is the nested-pool shape); `null` = it could not
 * be read, and a journal owed then refuses. Throws LandedFloorCogsRefusal when a journal is owed and an account is not mapped (the caller's whole
 * event is refused and rolled back, with nothing written).
 */
export async function reconcileLandedFloorCogsTx(
  tx: Client,
  params: { poId: string; poReference: string; at: Date; chart: Chart; landedQtyBasis?: LandedQtyBasis },
): Promise<LandedFloorCogsResult> {
  const none: LandedFloorCogsResult = { poId: params.poId, poReference: params.poReference, transitDelta: null }
  const enabled = await readLandedFloorCogsEnabled(tx)
  // A narrow test double without the transit sub-ledger has no history either.
  if (!enabled && typeof (tx as Partial<Client>).transitSubledgerMovement?.findMany !== 'function') return none
  // Equality on (source_ref, source_type): the indexed lookup; the key prefix only filters the order's own few rows.
  const rows = await tx.transitSubledgerMovement.findMany({
    where: { sourceRef: params.poId, sourceType: 'LANDED_COST_CONSUMED_OFFSET', idempotencyKey: { startsWith: LANDED_FLOOR_COGS_KEY_PREFIX } },
    select: { baseDelta: true },
  })
  if (!enabled && rows.length === 0 && (await readShadowRows(tx, params.poId)).length === 0) return none

  const chart = params.chart
  if (chart && (!chart.syncEnabled || !chart.connector)) return none
  const live = rows.reduce((sum, row) => sum.add(toDecimal(row.baseDelta)), new Prisma.Decimal(0))
  // A journal the producer hold shadowed is SETTLED (see THE PRODUCER HOLD'S SHADOW IS SETTLED): counted as posted, though it was never sent.
  const shadowRows = await readShadowRows(tx, params.poId)
  const shadowed = shadowRows.reduce((sum, row) => sum.add(toDecimal(row.baseDelta)), new Prisma.Decimal(0))
  const posted = live.add(shadowed)
  if (!chart || !chart.connector) {
    // Unreadable chart: the seam question needs the connector, so the exact target is unknown. Refuse only when something may be owed: rows to
    // reconcile, or an unabsorbed amount on journalled layers before the seam is asked (a non-Xero connector name never shadows).
    const owed = enabled ? await computeLandedFloorUnabsorbedTx(tx, params.poId, { connector: 'unreadable-chart', landedQtyBasis: params.landedQtyBasis }) : null
    if (posted.isZero() && (!owed || roundQuantity(owed, 2).isZero())) return none
    throw new LandedFloorCogsRefusal(
      `The accounting settings could not be read, so the supplier credit on ${params.poReference} that the stock cannot carry `
      + 'was not reconciled and nothing was changed. Try again; if it persists check the database connection.',
    )
  }
  const target = roundQuantity(
    await computeLandedFloorUnabsorbedTx(tx, params.poId, { connector: chart.connector, landedQtyBasis: params.landedQtyBasis }), 2,
  )
  let delta = roundQuantity(target.sub(posted), 2)
  if (delta.isZero()) return none
  const connector = chart.connector
  // A change that takes back an amount settled as a SHADOW is settled as a shadow too: Xero never received that amount from IMS, so a live journal
  // reversing it would post a movement it never saw the other half of. Only the rest of the change is journalled live.
  let takenBack: Decimal | null = null
  if (!shadowed.isZero() && delta.isNegative() !== shadowed.isNegative()) {
    const back = Prisma.Decimal.min(delta.abs(), shadowed.abs()).mul(delta.isNegative() ? -1 : 1)
    await tx.landedFloorCogsShadow.upsert({
      where: { idempotencyKey: `${LANDED_FLOOR_COGS_KEY_PREFIX}${params.poId}:shadow-reversal:${shadowRows.length}` },
      create: {
        poId: params.poId, idempotencyKey: `${LANDED_FLOOR_COGS_KEY_PREFIX}${params.poId}:shadow-reversal:${shadowRows.length}`, baseDelta: back, journalDate: businessDateYmd(params.at),
      },
      update: {},
    })
    delta = roundQuantity(delta.sub(back), 2)
    takenBack = back
    if (delta.isZero()) return { ...none, chartConnector: connector, shadowed: { transitDelta: back.toFixed(2), reversal: true } }
  }

  const { queueAccountingSyncTx, readStockReceiptAccountsTx } = await import('@/lib/accounting')
  const { lockAccountingMappingSelection } = await import('@/lib/integration-plugin-selection-lock')
  await lockAccountingMappingSelection(tx, connector)
  const transitAccount = (await readStockReceiptAccountsTx(tx, connector)).transitAccount
  const cogsAccount = chart.cogsAccount?.trim() ?? ''
  if (!transitAccount || !cogsAccount) {
    throw new LandedFloorCogsRefusal(
      `The supplier credit on ${params.poReference} that the stock cannot carry (${delta.abs().toFixed(2)}) cannot be posted to cost of sales: `
      + `${!cogsAccount ? 'the COGS account' : 'the Stock in Transit account'} is not mapped. Nothing was changed. Map it under Sync > Accounting settings, then retry. `
      + '(Switching landed_cost_floor_cogs_enabled off does not stop this for an order that already has such a journal: it keeps being reconciled.)',
    )
  }
  const backReport = (): Partial<LandedFloorCogsResult> => (takenBack
    ? { chartConnector: connector, shadowed: { transitDelta: takenBack.toFixed(2), reversal: true } } : {})
  const amount = delta.abs().toNumber()
  const description = `Supplier credit not absorbed by stock: ${params.poReference}`
  const transitLine = { accountCode: transitAccount, description, ...(delta.gt(0) ? { debit: amount } : { credit: amount }) }
  const cogsLine = { accountCode: cogsAccount, description, ...(delta.gt(0) ? { credit: amount } : { debit: amount }) }
  const payload = {
    date: businessDateYmd(params.at),
    reference: `Landed credit to COGS: ${params.poReference}`,
    narration: delta.gt(0)
      ? `Supplier credit on ${params.poReference} that the stock cannot carry (units floored at 0.00), cleared from Stock in Transit to cost of sales`
      : `Reversal of a supplier credit on ${params.poReference} previously cleared to cost of sales (the floored amount fell)`,
    lines: delta.gt(0) ? [transitLine, cogsLine] : [cogsLine, transitLine],
  }
  const idempotencyKey = accountingPayloadKey(`${LANDED_FLOOR_COGS_KEY_PREFIX}${params.poId}`, { ...payload, revision: rows.length + shadowRows.length })
  const answered: { outcome?: EnqueueOutcomeLike } = {}
  const queued = await queueAccountingSyncTx(tx, {
    type: 'COGS_JOURNAL',
    referenceType: 'PurchaseOrder',
    referenceId: params.poId,
    payload,
    idempotencyKey,
    chartConnector: connector,
    reportOutcome: (outcome) => { answered.outcome = outcome },
  })
  if (queued) {
    // + = transit DEBITED; the COGS leg is the opposite sign (CR COGS on a positive delta).
    await recordTransitSubledgerMovement(tx, {
      sourceType: 'LANDED_COST_CONSUMED_OFFSET', sourceRef: params.poId, idempotencyKey, baseDelta: delta, journalDate: payload.date,
    })
    await recordCogsSubledgerMovement(tx, {
      sourceType: 'LANDED_COST_ADJUSTMENT', sourceRef: params.poId, idempotencyKey, baseDelta: delta.neg(), journalDate: payload.date,
    })
    return { ...none, transitDelta: delta.toFixed(2), ...backReport() }
  }
  // A shadow is SETTLED, not owed: nothing was sent and nothing mirrors a ledger posting (no transit or COGS row), so the amount is recorded in its own
  // table, which the target-state sum counts as posted. It is never caught up by a live journal later.
  if (answered.outcome && isShadowedOutcome(answered.outcome)) {
    await tx.landedFloorCogsShadow.upsert({
      where: { idempotencyKey },
      create: { poId: params.poId, idempotencyKey, baseDelta: delta, journalDate: payload.date },
      update: {},
    })
    return { ...none, chartConnector: connector, shadowed: { transitDelta: delta.toFixed(2) } }
  }
  if (answered.outcome && postingIsOwed(answered.outcome)) return { ...none, chartConnector: connector, notQueued: answered.outcome, ...backReport() }
  return none
}

/** For a WMS path that must not refuse its book-in: the refusal becomes a result, reported after the commit (never swallowed). */
export async function reconcileLandedFloorCogsForWmsTx(
  tx: Client,
  params: Parameters<typeof reconcileLandedFloorCogsTx>[1],
): Promise<LandedFloorCogsResult> {
  try {
    return await reconcileLandedFloorCogsTx(tx, params)
  } catch (error) {
    if (!(error instanceof LandedFloorCogsRefusal)) throw error
    return { poId: params.poId, poReference: params.poReference, transitDelta: null, refused: error.message }
  }
}

/** AFTER the commit: report a declined, shadowed or refused floored-credit journal (an activity write uses its own connection). */
export async function reportLandedFloorCogsResults(results: ReadonlyArray<LandedFloorCogsResult | null | undefined>): Promise<void> {
  const { logActivity } = await import('@/lib/activity-log')
  const { reportPostingNotQueued } = await import('@/lib/domain/accounting/enqueue-outcome')
  for (const result of results) {
    if (!result) continue
    if (result.notQueued) {
      await reportPostingNotQueued({
        entityType: 'PURCHASE_ORDER',
        entityId: result.poId,
        action: 'landed_floor_cogs_not_queued',
        kind: 'landed_cost_cogs_journal',
        posting: `the journal posting the supplier credit on ${result.poReference} that the stock cannot carry to cost of sales`,
        committed: 'the receipt or landed-cost change is recorded in IMS',
        remedy: 'Stock in Transit still holds that credit. Leave the ledger as it is (a copy keyed in by hand would be booked twice): the next receipt or '
          + 'landed-cost recalculation of the order queues only what is still owed, then mark this row handled.',
        outcome: result.notQueued,
        metadata: { reference: result.poReference, chartConnector: result.chartConnector ?? null },
      })
    }
    if (result.shadowed) {
      await logActivity({
        entityType: 'PURCHASE_ORDER',
        entityId: result.poId,
        action: 'landed_floor_cogs_shadowed',
        tag: 'accounting',
        level: 'WARNING',
        description: result.shadowed.reversal
          ? `A change to the supplier credit on ${result.poReference} took back ${result.shadowed.transitDelta} of an amount that was earlier held by the outbound write hold: settled as a shadow too, nothing was sent and no reversal is posted for it.`
          : `The journal posting ${result.shadowed.transitDelta} of the supplier credit on ${result.poReference} that the stock cannot carry to cost of sales was held by the outbound write hold: recorded as settled: nothing was sent and none will be sent later.`,
        metadata: { reference: result.poReference, transitDelta: result.shadowed.transitDelta, reversal: result.shadowed.reversal ?? false },
        resolveUser: false,
      })
    }
    if (result.refused) {
      await logActivity({
        entityType: 'PURCHASE_ORDER',
        entityId: result.poId,
        action: 'landed_floor_cogs_refused',
        tag: 'accounting',
        level: 'WARNING',
        description: `${result.refused} The warehouse receipt itself was recorded.`,
        metadata: { reference: result.poReference },
        resolveUser: false,
      })
    }
  }
}
