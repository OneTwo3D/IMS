import type { Prisma } from '@/app/generated/prisma/client'
import { toDecimal, type Decimal } from '@/lib/domain/math/decimal'

/**
 * STOCK ADJUSTMENTS: A REASON WITH AN ACCOUNT, AND A UNIT COST THAT IS NEVER AN AVERAGE (FRS 102 review, owner-approved 2026-11-22).
 *
 * BEHIND A SWITCH. The system setting `stock_adjustment_reason_cost_required` (absent / anything but 'true' = OFF) turns on new
 * refusals on a live operator flow, so it ships off and the owner turns it on at go-live. With it OFF every writer behaves exactly
 * as before: the switch is read and nothing else changes.
 *
 * With it ON, every stock adjustment (single, bulk line, CSV row, stock-count variance, the WMS align-down):
 *   1. must carry an adjustment reason that exists and is active;
 *   2. when the adjustment moves value and the accounting connector would post its journal (the same verdict that, with the
 *      switch off, raises the "post this journal by hand" exception), the reason must have an account and an inventory account
 *      must be mapped. Otherwise it is REFUSED, naming the reason to map, instead of committing a stock change the ledger never
 *      sees;
 *   3. an addition is valued at the unit cost the operator entered (0 only when entered, for genuinely free stock) or, when left
 *      blank, at the unit cost of the product's LATEST receipt or production cost layer with a non-zero cost in that warehouse, else in any
 *      warehouse; with no such layer, the latest opening-stock batch cost. Never at an average. With none of these it is refused.
 *
 * The in-place edit (updateAdjustmentMovement): whatever the switch says, only a plain stock adjustment (no reference) is editable at all
 * (adjustmentEditRefusal: a supplier return, stock-count variance or WMS align-down is refused). With the switch ON: an edit that changes the movement's value to the penny while accounting posting
 * applies is refused (reverse and re-enter instead), because an in-place edit cannot post or revise a journal; and a removal edited into an
 * addition is valued at the latest costed layer, never an average, and refused when there is none. Removals keep consuming FIFO layers exactly as before.
 */
export const STOCK_ADJUSTMENT_REASON_COST_REQUIRED_KEY = 'stock_adjustment_reason_cost_required'

/** The adjustment reason a stock count posts its variances under when the operator picks none (matched by name, case-insensitive). */
export const STOCK_COUNT_REASON_NAME = 'Stock count'

/**
 * THE ONE DEFINITION of "this adjustment would be posted to the ledger and so needs mapped accounts", shared by the write path
 * (stock-adjustment-apply.ts assertAdjustmentPostable), the switch's turn-on interlock and the 3PL write-off advice, so they cannot disagree.
 * An accounting connector must be active and its INVENTORY_ADJUSTMENT posting verdict must be 'post' or 'chart-retired'
 * (accountingPostingVerdictForChart); any other verdict (sync type off, sync disabled) means the journal is never raised and nothing is needed. Pure.
 */
export function adjustmentVerdictRequiresAccounts(connectorPresent: boolean, verdict: string | null | undefined): boolean {
  return connectorPresent && (verdict === 'post' || verdict === 'chart-retired')
}

/**
 * Whether an account code counts as mapped. Exactly the policy's own test (a non-empty string; the inventory account is trimmed when it is read from
 * the settings, a reason's code is stored as typed), so the turn-on interlock accepts and refuses the same values the write path does. Pure.
 */
export function accountCodeIsMapped(code: string | null | undefined): boolean {
  return Boolean(code)
}

/**
 * With the reason-cost rule on, does a valued adjustment hit the inventory-account refusal? True when the rule is on, a connector is present, the
 * verdict posts and no inventory account is mapped (the 3PL write-off advice and the align-down hold use it). Pure.
 */
export function inventoryAccountRefusal(params: { reasonCostRequired: boolean; connectorPresent: boolean; verdict: string | null | undefined; inventoryAccount: string | null | undefined }): boolean {
  return params.reasonCostRequired && adjustmentVerdictRequiresAccounts(params.connectorPresent, params.verdict) && !accountCodeIsMapped(params.inventoryAccount)
}

type SettingReadClient = Pick<Prisma.TransactionClient, 'setting'>

/** Read through the caller's transaction so the switch and the writes it governs are one unit of work. */
export async function readStockAdjustmentReasonCostRequired(client: SettingReadClient): Promise<boolean> {
  const row = await client.setting.findUnique({ where: { key: STOCK_ADJUSTMENT_REASON_COST_REQUIRED_KEY }, select: { value: true } })
  return row?.value === 'true'
}

export type LatestLayerUnitCost = {
  unitCostBase: Decimal
  source: 'warehouse' | 'any_warehouse'
  /** Which kind of layer the cost came from: a receipt/production layer, or (owner ruling 2026-11-26, only when there is none) the latest opening-stock batch. */
  basis?: 'receipt_or_production' | 'opening_stock'
}

type LayerReadClient = Pick<Prisma.TransactionClient, 'costLayer'>

/**
 * The unit cost of the product's most recently received RECEIPT or PRODUCTION cost layer with a non-zero cost, in this warehouse, else in any
 * warehouse. A consumed layer counts (it is still the latest price paid). Zero-cost layers (samples, free stock) are skipped: a zero is only
 * ever booked when an operator enters it. Exact: the stored 6dp Decimal, never a blend.
 *
 * Only a layer that records what was PAID or what making it COST qualifies (o3d-jwa8m): a purchase receipt (poLineId set, which includes a
 * WMS align-up receipt-reconciliation layer: it carries the PO line AND an adjustment movement) or a production OUTPUT (productionOrderId set
 * and the product is the order's output product, so a disassembly's component layers do not count). Excluded, because each carries a figure that is
 * not a fresh price: a transfer's recreated layers (the source layers' old cost, stamped received now), a refund restock (returnMovementId), and a
 * plain adjustment layer (an earlier default would perpetuate itself). A refund restock, a transfer layer and a plain adjustment carry neither id.
 * "Latest" is by receivedAt, ties by the creation sequence (createdSeq), never by the cuid.
 *
 * FALLBACK (owner ruling 2026-11-26): when the product has NO such receipt/production layer in any warehouse, the latest opening-stock
 * batch layer with a non-zero cost is used (this warehouse first, else any), so a first-loaded product can still take a blank addition or a
 * stock-count surplus. Never the average (an opening layer is the cost the first load stated for that batch).
 */
export async function getLatestLayerUnitCost(client: LayerReadClient, productId: string, warehouseId: string): Promise<LatestLayerUnitCost | null> {
  const orderBy: Prisma.CostLayerOrderByWithRelationInput[] = [{ receivedAt: 'desc' }, { createdSeq: 'desc' }]
  const qualifying: Prisma.CostLayerWhereInput = {
    unitCostBase: { gt: 0 },
    returnMovementId: null,
    isOpeningStock: false,
    OR: [{ poLineId: { not: null } }, { productionOrderId: { not: null }, productionOrder: { outputProductId: productId } }],
  }
  const opening: Prisma.CostLayerWhereInput = {
    unitCostBase: { gt: 0 },
    returnMovementId: null,
    isOpeningStock: true,
  }
  const find = (where: Prisma.CostLayerWhereInput) => client.costLayer.findFirst({ where, orderBy, select: { unitCostBase: true } })
  const inWarehouse = await find({ productId, warehouseId, ...qualifying })
  if (inWarehouse) return { unitCostBase: toDecimal(inWarehouse.unitCostBase), source: 'warehouse', basis: 'receipt_or_production' }
  const anywhere = await find({ productId, ...qualifying })
  if (anywhere) return { unitCostBase: toDecimal(anywhere.unitCostBase), source: 'any_warehouse', basis: 'receipt_or_production' }
  const openingHere = await find({ productId, warehouseId, ...opening })
  if (openingHere) return { unitCostBase: toDecimal(openingHere.unitCostBase), source: 'warehouse', basis: 'opening_stock' }
  const openingAnywhere = await find({ productId, ...opening })
  return openingAnywhere ? { unitCostBase: toDecimal(openingAnywhere.unitCostBase), source: 'any_warehouse', basis: 'opening_stock' } : null
}

/** An explicit cost wins (0 included); a blank defaults to the latest layer cost; neither refuses. Pure. */
export function resolveRequiredAdditionUnitCost(params: {
  explicitUnitCostBase: number | null | undefined
  latest: LatestLayerUnitCost | null
  productLabel: string
}): Decimal {
  const { explicitUnitCostBase, latest, productLabel } = params
  if (explicitUnitCostBase != null) {
    if (!Number.isFinite(explicitUnitCostBase) || explicitUnitCostBase < 0) {
      throw new Error(`Unit cost for ${productLabel} must be zero or greater.`)
    }
    return toDecimal(explicitUnitCostBase)
  }
  if (latest) return latest.unitCostBase
  throw new Error(
    `Enter a unit cost for this addition of ${productLabel}: it has no cost layer with a cost to default to. `
    + 'Use 0 only for genuinely free stock such as samples.',
  )
}

/** Most (product, warehouse) pairs one getAdjustmentDefaultUnitCosts call answers; the bulk dialog asks in chunks of this size. */
export const MAX_DEFAULT_COST_PAIRS = 200

export function defaultCostCapMessage(max: number): string {
  return `Default unit costs can be looked up for at most ${max} product and warehouse pairs at a time. Ask in batches of ${max} or fewer.`
}

/**
 * Why a stock adjustment movement cannot be edited in place, or null when it can. A movement with a reference belongs to another
 * document (a supplier return, a stock count, a warehouse sync align-down): an edit would change stock without that document, its
 * credit or its accounting. A plain adjustment (the form, the bulk dialog, the scanner, a CSV import) has no reference. This does
 * not depend on any setting. Used by the server action and by the history list that hides the pencil. Pure.
 */
export function adjustmentEditRefusal(movement: { referenceType: string | null; referenceId: string | null }): string | null {
  const { referenceType, referenceId } = movement
  if (referenceType === null && referenceId === null) return null
  const [kind, remedy] = referenceType === 'PurchaseReturn'
    ? ['a supplier return', 'It cannot be reversed either. To correct the stock on hand, enter a new stock adjustment.']
    : referenceType === 'StockCount'
    ? ['a stock-count variance', 'Correct it with a new count under Stock Control > Stock Counts, or enter a compensating stock adjustment.']
    : referenceType === 'PrestartRefund'
    ? ['a return booked from a shop refund task', 'To correct the stock on hand, enter a new stock adjustment.']
    : referenceType === 'WmsSyncJob'
    ? ['a warehouse sync align-down', 'Check the figure at the warehouse system, then enter a compensating stock adjustment.']
    : ['a movement booked by another process', 'Correct it from where it came from, or enter a compensating stock adjustment.']
  return `This movement is ${kind}, not a plain stock adjustment, so it cannot be edited here. ${remedy}`
}

/** The in-place edit refused because it would change a value the ledger should see (switch on, accounting posting applies). */
export function editChangesValueRefusedMessage(): string {
  return 'This edit would change the value of the adjustment, and an in-place edit cannot post or revise its accounting journal. '
    + 'Reverse this adjustment with a new one of the opposite sign, then enter the correct adjustment with a reason and unit cost.'
}

export function missingReasonMessage(productLabel: string): string {
  return `Choose an adjustment reason for ${productLabel}. Every stock adjustment needs a reason.`
}

export function unmappedReasonMessage(params: { reasonName: string | null; inventoryAccountMapped: boolean; chartRetired?: boolean }): string {
  if (params.chartRetired) {
    // Mapping an account to the reason does not help here: the accounts on file belong to a connector that is no longer active.
    return 'The accounting connector these accounts were set up for is no longer the active one, so this adjustment could not be posted to the ledger. '
      + 'Reconnect it or re-map the reason account and the inventory account for the active connector in the accounting settings first. Nothing was saved.'
  }
  if (!params.inventoryAccountMapped) {
    return 'No inventory account is mapped in the accounting settings, so this adjustment could not be posted to the ledger. '
      + 'Map the inventory account first. Nothing was saved.'
  }
  return `The adjustment reason "${params.reasonName ?? ''}" has no account, so this adjustment could not be posted to the ledger. `
    + `Map an account to "${params.reasonName ?? ''}" in Settings > Adjustment reasons first. Nothing was saved.`
}

/**
 * A movement stores its reason as the note's prefix: "<reason name>" or "<reason name>: <note>". Split it back into the two cells the
 * adjustments CSV import reads (the longest matching reason name wins). A note with no known reason prefix keeps all of it as the note. Pure.
 */
export function splitReasonFromNote(note: string | null | undefined, reasonNames: string[]): { reason: string; note: string } {
  const text = note ?? ''
  let best: string | null = null
  for (const name of reasonNames) {
    if (!name) continue
    if ((text === name || text.startsWith(`${name}: `)) && (best === null || name.length > best.length)) best = name
  }
  if (best === null) return { reason: '', note: text }
  return { reason: best, note: text === best ? '' : text.slice(best.length + 2) }
}

export type ReasonMatchCandidate = { id: string; name: string }

/**
 * Match a CSV `reason` cell to an ACTIVE reason: by name (trimmed, case-insensitive), or by the reason's id. Two active reasons
 * with the same name are ambiguous and refused rather than guessed. Pure.
 */
export function matchAdjustmentReason(
  cell: string | null | undefined,
  reasons: ReasonMatchCandidate[],
): { ok: true; reasonId: string } | { ok: false; message: string } {
  const value = (cell ?? '').trim()
  if (!value) return { ok: false, message: 'missing reason' }
  const byId = reasons.find((r) => r.id === value)
  if (byId) return { ok: true, reasonId: byId.id }
  const needle = value.toLocaleLowerCase('en-GB')
  const byName = reasons.filter((r) => r.name.trim().toLocaleLowerCase('en-GB') === needle)
  if (byName.length === 1) return { ok: true, reasonId: byName[0]!.id }
  if (byName.length > 1) return { ok: false, message: `reason "${value}" matches ${byName.length} active reasons; rename one so each name is unique` }
  return { ok: false, message: `reason "${value}" is not an active adjustment reason` }
}
