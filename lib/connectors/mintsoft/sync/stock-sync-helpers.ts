import { createHash } from 'node:crypto'
import { Prisma } from '@/app/generated/prisma/client'
import { roundQuantity, type Decimal } from '@/lib/domain/math/decimal'
import type { WmsStockLine } from '@/lib/connectors/wms/types'
import {
  requireTransferLineResidualQty,
  type TransferLineResidualQty,
  type WmsAsnLineResidualQty,
} from '@/lib/domain/inventory/transfer-landed-quantity'
import {
  requirePurchaseOrderLineResidualQty,
  type PurchaseOrderLineResidualQty,
} from '@/lib/domain/inventory/po-line-landed-quantity'

/**
 * Idempotency token for one align-down write-off: stable per (sync job, product), so a retry of the same job
 * re-derives the same key and cannot book the unit off twice. `manualStockAdjustmentMovementKey` only accepts
 * `[A-Za-z0-9._-]`, so the parts are joined with '.', and an id holding anything else is replaced by a hash of
 * itself (never stripped: stripping could make two different ids collide).
 */
export function mintsoftAlignDownIdempotencyToken(jobId: string, productId: string): string {
  const part = (value: string) => (/^[A-Za-z0-9_-]+$/.test(value) ? value : `h-${createHash('sha256').update(value).digest('hex').slice(0, 32)}`)
  return `mintsoft-align-down.${part(jobId)}.${part(productId)}`
}

type ThresholdConfig = {
  absoluteDelta: number | null
  percentDelta: number | null
}

export type MintsoftMissingInWmsCandidate = {
  productId: string
  sku: string
  imsQty: number
  lastExternalQty: number | null
}

export type MintsoftAlignmentCandidate = {
  asnLineMapId: string
  /**
   * ASN SCOPE (6oyu.19, Codex round-7 HIGH-2): how much room THIS `wms_asn_line_maps`
   * row itself still has — `expectedQty` less its own credit. Built only by
   * `resolveWmsAsnLineResidualQty`, so the line-wide landed figure cannot be passed
   * here: that is precisely the substitution round 6 made, and it under-allocated
   * every ASN after the first on a multi-ASN transfer line.
   */
  asnResidualQty: WmsAsnLineResidualQty
  /**
   * The transfer line this ASN row draws from, or null for a PURCHASE_ORDER_LINE
   * candidate. When non-null the planner ALSO applies that line's own residue, so
   * an already-received transfer line offers no capacity however open its ASN rows
   * look (the round-6 finding). See `transferLineResiduals` below.
   */
  transferLineId: string | null
  /**
   * The purchase-order line this ASN row draws from, or null for a STOCK_TRANSFER_LINE
   * candidate (o3d-papk). The planner applies that line's own residue as a second cap,
   * exactly as for a transfer line: an already-landed PO line offers no capacity however
   * open its ASN rows look. See `purchaseLineResiduals` below.
   */
  purchaseLineId: string | null
  sortAt: Date | string
  sortId: string
}

export type MintsoftAlignmentAllocation = {
  asnLineMapId: string
  qty: number
}

function asRecord(value: Prisma.JsonValue | null | undefined): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null
}

function parseNumber(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) return value
  if (typeof value === 'string' && value.trim()) {
    const parsed = Number(value)
    if (Number.isFinite(parsed)) return parsed
  }
  return null
}

export function parseMintsoftThresholds(value: Prisma.JsonValue | null | undefined): ThresholdConfig {
  const record = asRecord(value)
  return {
    absoluteDelta: parseNumber(record?.absoluteDelta) ?? null,
    percentDelta: parseNumber(record?.percentDelta) ?? null,
  }
}

export function sanitizeMintsoftThresholds(input: {
  absoluteDelta?: number | null
  percentDelta?: number | null
} | null | undefined): Prisma.InputJsonValue | null {
  if (!input) return null
  const absoluteDelta = input.absoluteDelta != null && Number.isFinite(input.absoluteDelta)
    ? Math.max(0, input.absoluteDelta)
    : null
  const percentDelta = input.percentDelta != null && Number.isFinite(input.percentDelta)
    ? Math.max(0, input.percentDelta)
    : null

  if (absoluteDelta == null && percentDelta == null) return null

  return {
    absoluteDelta,
    percentDelta,
  } satisfies Prisma.InputJsonObject
}

export function isMintsoftBindingDue(
  lastStockSyncAt: Date | null,
  syncFrequencyMinutes: number,
  now: Date = new Date(),
): boolean {
  if (!lastStockSyncAt) return true
  const dueAt = lastStockSyncAt.getTime() + (Math.max(1, syncFrequencyMinutes) * 60_000)
  return now.getTime() >= dueAt
}

/**
 * Sort stock lines by SKU. It no longer MERGES duplicates: summing two rows for one SKU
 * silently invents a quantity, so a duplicate fails closed here (the connector already rejects
 * it at the response level; this is the second wall for any other producer of lines).
 */
export function consolidateMintsoftStockLines(lines: WmsStockLine[]): WmsStockLine[] {
  const bySku = new Map<string, WmsStockLine>()

  for (const line of lines) {
    if (bySku.has(line.sku)) {
      throw new Error(`Mintsoft stock lines: SKU "${line.sku}" appears more than once; refusing to merge duplicate rows.`)
    }
    bySku.set(line.sku, { ...line })
  }

  return Array.from(bySku.values()).sort((left, right) => left.sku.localeCompare(right.sku))
}

export function hasMintsoftThresholdBreach(
  imsQty: number,
  wmsQty: number,
  thresholds: ThresholdConfig,
): boolean {
  const absoluteDelta = Math.abs(wmsQty - imsQty)
  const maxQty = Math.max(Math.abs(imsQty), Math.abs(wmsQty))
  const percentDelta = maxQty > 0 ? (absoluteDelta / maxQty) * 100 : 0

  if (thresholds.absoluteDelta != null && absoluteDelta >= thresholds.absoluteDelta) return true
  if (thresholds.percentDelta != null && percentDelta >= thresholds.percentDelta) return true
  return false
}

export function collectMissingInWmsCandidates(input: {
  returnedSkus: Iterable<string>
  snapshots: Array<{
    productId: string
    sku: string
    externalQty: number
  }>
  stockLevels: Array<{
    productId: string
    sku: string
    quantity: number
  }>
}): MintsoftMissingInWmsCandidate[] {
  const returnedSkus = new Set(Array.from(input.returnedSkus))
  const byProductId = new Map<string, MintsoftMissingInWmsCandidate>()

  for (const snapshot of input.snapshots) {
    if (returnedSkus.has(snapshot.sku)) continue

    byProductId.set(snapshot.productId, {
      productId: snapshot.productId,
      sku: snapshot.sku,
      imsQty: 0,
      lastExternalQty: snapshot.externalQty,
    })
  }

  for (const stockLevel of input.stockLevels) {
    if (returnedSkus.has(stockLevel.sku)) continue

    const existing = byProductId.get(stockLevel.productId)
    if (existing) {
      existing.imsQty = stockLevel.quantity
      existing.sku = stockLevel.sku
      continue
    }

    byProductId.set(stockLevel.productId, {
      productId: stockLevel.productId,
      sku: stockLevel.sku,
      imsQty: stockLevel.quantity,
      lastExternalQty: null,
    })
  }

  return Array.from(byProductId.values())
    .filter((candidate) => (
      candidate.imsQty !== 0
      || (candidate.lastExternalQty != null && candidate.lastExternalQty !== 0)
    ))
    .sort((left, right) => left.sku.localeCompare(right.sku))
}

/**
 * Spread a positive Mintsoft delta across the open ASN lines that can explain it.
 *
 * TWO CAPS, TWO SCOPES (6oyu.19, Codex rounds 6 and 7). An allocation is bounded by
 * BOTH:
 *
 *   1. its own ASN row's residue  — `expectedQty` less that row's own credit; and
 *   2. its transfer line's residue — `line.qty` less everything that has landed on
 *      the line by ANY route, shared across every open ASN row of that line and
 *      depleted as this plan allocates.
 *
 * A PURCHASE-ORDER line is capped the same way (o3d-papk): its residue is `line.qty`
 * less its LANDED quantity (`qtyReceived` plus the unabsorbed alignment credit over every
 * ASN row, closed ones included), through `purchaseLineResiduals`.
 *
 * Applying only (1) is the round-6 finding: a line received manually moves
 * `stock_transfer_lines.qtyReceived` and neither ASN column, so a fully received
 * line still looked like open capacity. Applying only (2) — round 6's fix, which
 * subtracted the line-wide landed figure from each ASN row individually — is the
 * round-7 finding: units absorbed on an earlier, now-closed ASN were charged a
 * second time against the follow-up ASN raised for the remainder, so a legitimate
 * delta was rejected with units unallocated and IMS stock left short.
 *
 * The two figures are separately branded types, so neither can be supplied where
 * the other is meant.
 */
export function planMintsoftAlignmentAllocations(input: {
  delta: number
  candidates: MintsoftAlignmentCandidate[]
  /**
   * LINE SCOPE: the residue of every transfer line any candidate draws from, keyed
   * by transfer-line id. Required (pass an empty map when every candidate is a PO
   * line); a candidate naming a transfer line that is absent from this map throws,
   * because "no entry" and "no cap" must not look alike.
   */
  transferLineResiduals: ReadonlyMap<string, TransferLineResidualQty>
  /**
   * LINE SCOPE for purchase orders (o3d-papk): the residue of every PO line any candidate
   * draws from, keyed by PO-line id. Required (pass an empty map when every candidate is a
   * transfer line); a candidate naming a PO line that is absent throws, for the same
   * reason as above.
   */
  purchaseLineResiduals: ReadonlyMap<string, PurchaseOrderLineResidualQty>
}): {
  allocations: MintsoftAlignmentAllocation[]
  unallocatedQty: number
} {
  let remaining = Math.max(0, input.delta)
  if (remaining <= 0) {
    return {
      allocations: [],
      unallocatedQty: 0,
    }
  }

  const allocations: MintsoftAlignmentAllocation[] = []
  const candidates = [...input.candidates].sort((left, right) => {
    const leftTime = new Date(left.sortAt).getTime()
    const rightTime = new Date(right.sortAt).getTime()
    if (leftTime !== rightTime) return leftTime - rightTime
    return left.sortId.localeCompare(right.sortId)
  })

  // Remaining LINE-scope capacity, depleted as this plan allocates, so several open
  // ASN rows on one transfer line share the line's residue instead of each getting
  // the whole of it.
  const lineCapacityRemaining = new Map<string, number>()
  // The same, for PO lines. A separate map: a transfer-line id and a PO-line id are different
  // namespaces and must never share a capacity entry.
  const purchaseLineCapacityRemaining = new Map<string, number>()

  for (const candidate of candidates) {
    if (remaining <= 0) break

    const transferLineId = candidate.transferLineId
    let availableQty = Math.max(0, candidate.asnResidualQty.qtyNumber)

    if (transferLineId != null) {
      let lineCapacity = lineCapacityRemaining.get(transferLineId)
      if (lineCapacity === undefined) {
        lineCapacity = Math.max(0, requireTransferLineResidualQty(input.transferLineResiduals, transferLineId).qtyNumber)
        lineCapacityRemaining.set(transferLineId, lineCapacity)
      }
      availableQty = Math.min(availableQty, lineCapacity)
    }

    const purchaseLineId = candidate.purchaseLineId
    if (purchaseLineId != null) {
      let lineCapacity = purchaseLineCapacityRemaining.get(purchaseLineId)
      if (lineCapacity === undefined) {
        lineCapacity = Math.max(0, requirePurchaseOrderLineResidualQty(input.purchaseLineResiduals, purchaseLineId).qtyNumber)
        purchaseLineCapacityRemaining.set(purchaseLineId, lineCapacity)
      }
      availableQty = Math.min(availableQty, lineCapacity)
    }

    if (availableQty <= 0) continue

    const qty = Math.min(remaining, availableQty)
    allocations.push({
      asnLineMapId: candidate.asnLineMapId,
      qty,
    })
    remaining -= qty
    if (transferLineId != null) {
      lineCapacityRemaining.set(transferLineId, (lineCapacityRemaining.get(transferLineId) ?? 0) - qty)
    }
    if (purchaseLineId != null) {
      purchaseLineCapacityRemaining.set(purchaseLineId, (purchaseLineCapacityRemaining.get(purchaseLineId) ?? 0) - qty)
    }
  }

  return {
    allocations,
    unallocatedQty: remaining,
  }
}

// ---------------------------------------------------------------------------
// Align-down (6oyu.1)
// ---------------------------------------------------------------------------

export type MintsoftAlignDownPriorDiscrepancy = {
  delta: number | null
  lastSeenAt: Date | string
}

export type MintsoftAlignDownInput = {
  /** wmsQty - imsQty; align-down only considers negative deltas. */
  delta: number
  imsQty: number
  wmsQty: number
  reservedQty: number
  /** Whether the binding has an align-down adjustment reason configured. */
  reasonConfigured: boolean
  thresholds: ThresholdConfig
  /**
   * Outstanding inbound quantity for this product on OPEN ASNs: max(expected -
   * processed-receipts, 0) plus unreconciled alignment snapshot credits. A
   * positive value means IMS stock may include receipts Mintsoft has not booked
   * in yet, so the negative delta could be receipt timing, not shrinkage.
   */
  openAsnPendingQty: number
  /**
   * Units the WMS has despatched (or may have: the despatch sweep gave up on the order, or the cached WMS
   * status is missing or stale) that IMS has not yet recorded as SHIPPED: they still sit in IMS on-hand and reservedQty, while Mintsoft has already taken
   * them off its balance. A positive value means a lower Mintsoft balance can be an unrecorded despatch, so
   * writing it off here would be undone-and-doubled when the despatch lands and decrements stock again
   * (o3d-hqvrp.118). The source is `loadInFlightDispatch` in in-flight-dispatch.ts.
   */
  inFlightDispatchQty: number
  /**
   * The OPEN QTY_MISMATCH discrepancy recorded by a PREVIOUS run, read BEFORE this
   * run upserts it. Null when this is the first run that sees the mismatch.
   */
  priorDiscrepancy: MintsoftAlignDownPriorDiscrepancy | null
  /** Start of the current sync run; the prior discrepancy must predate it. */
  runStartedAt: Date | string
  /**
   * o3d-jwa8m (switch `stock_adjustment_reason_cost_required` on): true when the reason is usable but no inventory account is mapped, so
   * the hold names that instead of the reason. Omitted/false everywhere else (the switch-off message is unchanged).
   */
  inventoryAccountMissing?: boolean
}

/**
 * o3d-jwa8m: whether the binding's align-down reason is usable. Always: active and carrying an account. With the switch
 * `stock_adjustment_reason_cost_required` ON, the plan also holds when applyStockAdjustment's own `assertAdjustmentPostable` would refuse the
 * write-off INSIDE the transaction (which the sweep would count as an error on every run). That refusal needs ALL of: a reason account
 * (checked above), no inventory account mapped, an accounting connector present, a posting verdict of 'post' or 'chart-retired', and a
 * write-off value that is not zero to the penny. `adjustmentWouldBeRefused` is that test, evaluated by the caller (stock-sync.ts) with the
 * same inputs; it is only read when the inventory account is missing. Anywhere else no hold is added: the adjustment goes ahead as it always did.
 */
export function mintsoftAlignDownReasonState(params: {
  reason: { active: boolean; accountCode: string | null } | null | undefined
  reasonCostRequired: boolean
  inventoryAccount: string | null | undefined
  /** True when assertAdjustmentPostable would throw for this write-off: connector present, verdict post/chart-retired, value non-zero. */
  adjustmentWouldBeRefused?: boolean
}): { reasonConfigured: boolean; inventoryAccountMissing: boolean } {
  const reasonUsable = Boolean(params.reason?.active && params.reason?.accountCode)
  if (!reasonUsable) return { reasonConfigured: false, inventoryAccountMissing: false }
  if (params.reasonCostRequired && !params.inventoryAccount && params.adjustmentWouldBeRefused) {
    return { reasonConfigured: false, inventoryAccountMissing: true }
  }
  return { reasonConfigured: true, inventoryAccountMissing: false }
}

/**
 * The refusal test shared with assertAdjustmentPostable (stock-adjustment-apply.ts), as a pure function of what it reads:
 * a connector is present, the posting verdict is 'post' or 'chart-retired', and the value is non-zero at 2dp. The caller has already
 * established that the reason has an account and the inventory account is unmapped.
 */
export function adjustmentPostingWouldBeRefused(params: {
  connectorPresent: boolean
  verdict: string | null | undefined
  valueBase: Decimal
}): boolean {
  if (!params.connectorPresent) return false
  if (params.verdict !== 'post' && params.verdict !== 'chart-retired') return false
  return !roundQuantity(params.valueBase.abs(), 2).isZero()
}

export type MintsoftAlignDownDecision =
  | { action: 'apply'; qty: number }
  | { action: 'hold'; reason: string }

/**
 * Decide whether a NEGATIVE Mintsoft delta (IMS holds more than the WMS — the
 * shrinkage / already-shipped / oversell case) is safe to auto-correct by posting
 * a downward stock adjustment, or must stay a manual discrepancy.
 *
 * Gates, in order:
 *  1. reason configured    — align-down books a write-off; without an adjustment
 *                            reason (and its GL account) it never runs.
 *  2. thresholds configured — the discrepancy thresholds double as the auto-fix
 *                            ceiling. Unconfigured thresholds would make align-down
 *                            unbounded (a WMS API glitch returning zeros could
 *                            write off a warehouse), so both-null holds.
 *  3. within thresholds    — a breach means the delta is large enough to alert on;
 *                            large deltas stay manual.
 *  4. receipt timing       — open-ASN pending receipts can explain IMS holding
 *                            more than Mintsoft (booked-in not yet processed);
 *                            never write those off.
 *  4b. in-flight despatch  — units the WMS has despatched and IMS has not yet
 *                            recorded as shipped: the dispatch will decrement stock
 *                            itself, so aligning down now counts those units twice.
 *                            Unlike the persistence gate (5) this does not expire
 *                            after one cycle: it holds for as long as the despatch
 *                            is unrecorded.
 *  5. persistence          — the SAME delta must have been recorded by a previous
 *                            run (dispatch webhooks/sweeps get a full cycle to
 *                            land before we treat the delta as real shrinkage).
 *  6. reservations         — never drive on-hand below reservedQty; the operator
 *                            must resolve the reserving orders first (this IS the
 *                            oversell aftermath).
 */
export function planMintsoftAlignDown(input: MintsoftAlignDownInput): MintsoftAlignDownDecision {
  if (input.delta >= 0) {
    return { action: 'hold', reason: 'Align-down only handles negative deltas.' }
  }

  if (!input.reasonConfigured && input.inventoryAccountMissing) {
    return {
      action: 'hold',
      reason: 'Align To WMS holds this delta because no inventory account is mapped in the accounting settings and this write-off carries a ledger value for the connected accounting system, so the adjustment would be refused. The delta stays a manual discrepancy.',
    }
  }

  if (!input.reasonConfigured) {
    return {
      action: 'hold',
      reason: 'Align To WMS auto-corrects downward deltas only when the binding has an align-down adjustment reason configured; set one in the Mintsoft binding settings.',
    }
  }

  if (input.thresholds.absoluteDelta == null && input.thresholds.percentDelta == null) {
    return {
      action: 'hold',
      reason: 'Align-down needs discrepancy thresholds configured — they cap how large a delta may be auto-corrected.',
    }
  }

  if (hasMintsoftThresholdBreach(input.imsQty, input.wmsQty, input.thresholds)) {
    return {
      action: 'hold',
      reason: 'Delta breaches the discrepancy thresholds; deltas this large stay manual.',
    }
  }

  if (input.openAsnPendingQty > 0) {
    return {
      action: 'hold',
      reason: `Open ASN lines still expect ${input.openAsnPendingQty} inbound for this product — the lower Mintsoft balance may be receipt timing, not shrinkage.`,
    }
  }

  if (input.inFlightDispatchQty > 0) {
    return {
      action: 'hold',
      reason: `${input.inFlightDispatchQty} unit(s) of this product are despatched at the WMS but not yet recorded as shipped in IMS — the lower Mintsoft balance is that despatch, not shrinkage. Align-down resumes once the despatch is recorded.`,
    }
  }

  const prior = input.priorDiscrepancy
  const priorSeenAt = prior ? new Date(prior.lastSeenAt).getTime() : null
  const runStart = new Date(input.runStartedAt).getTime()
  const priorMatchesCurrentDelta = prior?.delta != null && Math.abs(prior.delta - input.delta) < 0.0001
  if (!prior || priorSeenAt == null || priorSeenAt >= runStart || !priorMatchesCurrentDelta) {
    return {
      action: 'hold',
      reason: 'Armed: will auto-correct on the next sync run if the same delta persists (in-flight dispatches get one cycle to land).',
    }
  }

  if (input.wmsQty < input.reservedQty) {
    return {
      action: 'hold',
      reason: `Aligning down to ${input.wmsQty} would drive on-hand below the ${input.reservedQty} reserved for open orders; resolve the reserving orders first.`,
    }
  }

  return { action: 'apply', qty: input.delta }
}
