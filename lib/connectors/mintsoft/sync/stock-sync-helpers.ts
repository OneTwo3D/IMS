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
  requirePurchaseOrderLineRemainder,
  type PurchaseOrderLineRemainder,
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
  /** Per-run align-down circuit breaker limits (stored beside the thresholds). Null/absent = the default. */
  alignDownMaxSkus?: number | null
  alignDownMaxPercent?: number | null
  alignDownMaxValue?: number | null
  /** Rolling-24-hour write-off cap per warehouse, base currency. Null/absent = the default. */
  alignDownDailyCap?: number | null
}

/**
 * PER-RUN ALIGN-DOWN CIRCUIT BREAKER. The per-SKU thresholds bound ONE write-off; nothing bounded the RUN, so a bad Mintsoft
 * read (a whole warehouse at TotalStockLevel 0 seen on two runs) wrote off every SKU under the thresholds. These three limits
 * cap what a single run may write off; one breach holds EVERY align-down of that run and notifies the report recipients.
 * Defaults are deliberately conservative (a real shrinkage sweep is a handful of SKUs worth a few hundred pounds; anything
 * larger deserves a human look first) and are overridable per binding.
 *  - maxSkus:    more than this many SKUs written off in one run trips it.
 *  - maxPercent: more than this percentage of the SKUs the run CHECKED trips it (small warehouses should raise it:
 *                one write-off out of five SKUs is 20%).
 *  - maxValue:   a total write-off value (FIFO, base currency) above this trips it.
 */
export const ALIGN_DOWN_BREAKER_DEFAULTS = { maxSkus: 10, maxPercent: 10, maxValue: 500 } as const

export type AlignDownBreakerLimits = { maxSkus: number; maxPercent: number; maxValue: number }

export function resolveAlignDownBreakerLimits(thresholds: ThresholdConfig): AlignDownBreakerLimits {
  const positive = (value: number | null | undefined, fallback: number) => (value != null && Number.isFinite(value) && value > 0 ? value : fallback)
  return {
    maxSkus: positive(thresholds.alignDownMaxSkus, ALIGN_DOWN_BREAKER_DEFAULTS.maxSkus),
    maxPercent: positive(thresholds.alignDownMaxPercent, ALIGN_DOWN_BREAKER_DEFAULTS.maxPercent),
    maxValue: positive(thresholds.alignDownMaxValue, ALIGN_DOWN_BREAKER_DEFAULTS.maxValue),
  }
}

/**
 * DAILY WRITE-OFF CAP (owner ruling 2026-12-03). The run breaker bounds ONE run; a slow bleed of runs each under it could still write off a
 * warehouse over a day. This bounds the ROLLING 24 HOURS per warehouse: the FIFO value of the align-down write-offs already APPLIED in the last
 * 24 hours (live runs only: a dry run writes nothing, so it adds nothing) plus the value this run would write off may not exceed the cap.
 * When it would, the WHOLE run is held (the simpler fail-safe: a partial fill would pick winners among SKUs by iteration order, and the run
 * that is over the cap is by definition one a person should look at) through the same hold, notification and open-discrepancy mechanism as the
 * run breaker. Base currency; the default is 1000.
 */
export const ALIGN_DOWN_DAILY_CAP_DEFAULT = 1000
export const ALIGN_DOWN_DAILY_CAP_WINDOW_MS = 24 * 60 * 60_000

export function resolveAlignDownDailyCap(thresholds: ThresholdConfig): number {
  const value = thresholds.alignDownDailyCap
  return value != null && Number.isFinite(value) && value > 0 ? value : ALIGN_DOWN_DAILY_CAP_DEFAULT
}

/** Pure: would this run's would-apply value, on top of what was already applied in the last 24 hours, pass the cap? */
export function evaluateAlignDownDailyCap(input: {
  candidateCount: number
  totalValue: number
  appliedValue: number
  cap: number
}): AlignDownBreakerVerdict {
  if (input.candidateCount === 0) return { tripped: false }
  // Cents, so an exact fit is not tripped by floating-point noise.
  const projected = Math.round((input.appliedValue + input.totalValue) * 100)
  if (projected <= Math.round(input.cap * 100)) return { tripped: false }
  return {
    tripped: true,
    reason: `Daily write-off cap: ${input.appliedValue.toFixed(2)} was already written off in this warehouse in the last 24 hours and this run would write off ${input.totalValue.toFixed(2)} more, over the cap of ${input.cap.toFixed(2)} (base currency). Every align-down in this run is held for review; raise the binding's daily write-off cap once a person has approved the correction.`,
  }
}

export type AlignDownBreakerVerdict = { tripped: false } | { tripped: true; reason: string }

/** Pure: would this run's set of would-apply align-downs (count, total FIFO value) trip the breaker? */
export function evaluateAlignDownBreaker(input: {
  candidateCount: number
  totalValue: number
  skusChecked: number
  limits: AlignDownBreakerLimits
}): AlignDownBreakerVerdict {
  if (input.candidateCount === 0) return { tripped: false }
  const { limits } = input
  const percent = input.skusChecked > 0 ? (input.candidateCount / input.skusChecked) * 100 : 100
  const breaches: string[] = []
  if (input.candidateCount > limits.maxSkus) breaches.push(`${input.candidateCount} SKUs would be written off (limit ${limits.maxSkus})`)
  if (percent > limits.maxPercent) breaches.push(`${input.candidateCount} of ${input.skusChecked} SKUs checked (${percent.toFixed(1)}%) would be written off (limit ${limits.maxPercent}%)`)
  if (input.totalValue > limits.maxValue) breaches.push(`the write-off value would be ${input.totalValue.toFixed(2)} (limit ${limits.maxValue})`)
  if (breaches.length === 0) return { tripped: false }
  return {
    tripped: true,
    reason: `Align-down circuit breaker: ${breaches.join('; ')}. Every align-down in this run is held for review (a bad Mintsoft read looks like this); raise the binding's align-down run limits if the correction is genuine.`,
  }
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
    // Present only when set: an unset limit is the default, and the shape of an old binding's thresholds is unchanged.
    ...(parseNumber(record?.alignDownMaxSkus) != null ? { alignDownMaxSkus: parseNumber(record?.alignDownMaxSkus) } : {}),
    ...(parseNumber(record?.alignDownMaxPercent) != null ? { alignDownMaxPercent: parseNumber(record?.alignDownMaxPercent) } : {}),
    ...(parseNumber(record?.alignDownMaxValue) != null ? { alignDownMaxValue: parseNumber(record?.alignDownMaxValue) } : {}),
    ...(parseNumber(record?.alignDownDailyCap) != null ? { alignDownDailyCap: parseNumber(record?.alignDownDailyCap) } : {}),
  }
}

export function sanitizeMintsoftThresholds(input: {
  absoluteDelta?: number | null
  percentDelta?: number | null
  alignDownMaxSkus?: number | null
  alignDownMaxPercent?: number | null
  alignDownMaxValue?: number | null
  alignDownDailyCap?: number | null
} | null | undefined): Prisma.InputJsonValue | null {
  if (!input) return null
  const absoluteDelta = input.absoluteDelta != null && Number.isFinite(input.absoluteDelta)
    ? Math.max(0, input.absoluteDelta)
    : null
  const percentDelta = input.percentDelta != null && Number.isFinite(input.percentDelta)
    ? Math.max(0, input.percentDelta)
    : null

  const positive = (value: number | null | undefined) => (value != null && Number.isFinite(value) && value > 0 ? value : null)
  const alignDownMaxSkus = positive(input.alignDownMaxSkus != null ? Math.trunc(input.alignDownMaxSkus) : null)
  const alignDownMaxPercent = positive(input.alignDownMaxPercent)
  const alignDownMaxValue = positive(input.alignDownMaxValue)
  const alignDownDailyCap = positive(input.alignDownDailyCap)

  if (absoluteDelta == null && percentDelta == null && alignDownMaxSkus == null && alignDownMaxPercent == null && alignDownMaxValue == null && alignDownDailyCap == null) return null

  return {
    absoluteDelta,
    percentDelta,
    ...(alignDownMaxSkus != null ? { alignDownMaxSkus } : {}),
    ...(alignDownMaxPercent != null ? { alignDownMaxPercent } : {}),
    ...(alignDownMaxValue != null ? { alignDownMaxValue } : {}),
    ...(alignDownDailyCap != null ? { alignDownDailyCap } : {}),
  } satisfies Prisma.InputJsonObject
}

/**
 * HOW OLD THE PREVIOUS RUN MAY BE and still count as "the run before" for align-down's persistence evidence (minutes).
 * Three sync intervals plus the LONGEST gap the cron schedule leaves between two firings: a binding is only due once its frequency has
 * passed AND the cron has fired, so with a 2-hourly cron and a 15-minute frequency consecutive runs are ~120 minutes apart, which a
 * fixed 60-minute allowance (the hourly default) would call "too old" on every run, so align-down would re-arm forever and never write off.
 * Null when the cron schedule is unknown: the caller must NOT fire align-down on evidence whose age it cannot judge.
 */
export const ALIGN_DOWN_EVIDENCE_GAP_CAP_MINUTES = 26 * 60
export const ALIGN_DOWN_EVIDENCE_WINDOW_CAP_MINUTES = 48 * 60
export function alignDownEvidenceWindowMinutes(syncFrequencyMinutes: number, cronMaxGapMs: number | null): number | null {
  if (cronMaxGapMs == null || !Number.isFinite(cronMaxGapMs) || cronMaxGapMs <= 0) return null
  // The gap term is capped at 26h (a daily cron plus DST and jitter) and the whole window at 48h: a weekly or yearly schedule must not make
  // week-old or year-old evidence "the run before"; beyond the caps the run re-arms ("Previous run too old").
  // A daily-or-sparser schedule gets the full 26h: a daily firing in the host's time zone is 25h apart across a DST change.
  const rawGapMinutes = Math.ceil(cronMaxGapMs / 60_000)
  const gapMinutes = rawGapMinutes >= 24 * 60 ? ALIGN_DOWN_EVIDENCE_GAP_CAP_MINUTES : rawGapMinutes
  return Math.min(3 * Math.max(1, syncFrequencyMinutes) + gapMinutes, ALIGN_DOWN_EVIDENCE_WINDOW_CAP_MINUTES)
}

/**
 * How early a run may count as due: a cron firing is never exactly on the second, so an hourly cron can arrive 3,597 s after the previous one.
 * Always under one minute (the finest cron step) and at most a tenth of the frequency, so a short frequency cannot run in an extra cron slot.
 */
export const STOCK_SYNC_DUE_TOLERANCE_MS = 45_000

/** `lastStockSyncAt` is when the last run STARTED (the cron firing for a scheduled run), so a run's own duration does not push the next one back. */
export function isMintsoftBindingDue(
  lastStockSyncAt: Date | null,
  syncFrequencyMinutes: number,
  now: Date = new Date(),
): boolean {
  if (!lastStockSyncAt) return true
  const intervalMs = Math.max(1, syncFrequencyMinutes) * 60_000
  const toleranceMs = Math.min(STOCK_SYNC_DUE_TOLERANCE_MS, intervalMs / 10)
  return now.getTime() >= lastStockSyncAt.getTime() + intervalMs - toleranceMs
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
  purchaseLineResiduals: ReadonlyMap<string, PurchaseOrderLineRemainder>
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
        lineCapacity = Math.max(0, requirePurchaseOrderLineRemainder(input.purchaseLineResiduals, purchaseLineId).ordinarySigned.toNumber())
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
   * Set (the operator sentence) only for a product with an open or recently received IMS-side purchase-order / transfer receipt into this warehouse
   * WHILE ASN creation from IMS is shadowed by the producer-side hold. ASNs are then made by hand and IMS holds no map of them, so
   * `openAsnPendingQty` reads zero whether or not stock is inbound; for such a product that is not evidence of none, and the plan holds (after the
   * in-flight and unlinked gates, so their records are still written). Every other product aligns as without the hold. Absent / null = no hold.
   */
  asnCreateShadowNotice?: string | null
  /**
   * Units the WMS has despatched (or may have: the despatch sweep gave up on the order, or the cached WMS
   * status is missing or stale) that IMS has not yet recorded as SHIPPED: they still sit in IMS on-hand and reservedQty, while Mintsoft has already taken
   * them off its balance. A positive value means a lower Mintsoft balance can be an unrecorded despatch, so
   * writing it off here would be undone-and-doubled when the despatch lands and decrements stock again
   * (o3d-hqvrp.118). The source is `loadInFlightDispatch` in in-flight-dispatch.ts.
   */
  inFlightDispatchQty: number
  /**
   * Units on open allocated orders for this product in this warehouse that carry NO IMS push link to Mintsoft
   * (`loadInFlightDispatch().unlinkedQty`). Such an order may have been sent to Mintsoft by the woo-mintsoft bridge: Mintsoft
   * despatches it before IMS records the shipment, so a write-off now and the later shipment would deduct the same units twice.
   */
  unlinkedOrderQty?: number
  /** An IGNORED QTY_MISMATCH discrepancy exists for this product in this warehouse: an operator excluded it, so align-down leaves it alone. */
  ignoredDiscrepancy?: boolean
  /**
   * When the IMMEDIATELY PREVIOUS COMPLETED run of this binding started (read once per run). The persistence evidence must come from that run:
   * the prior discrepancy's `lastSeenAt` must be at or after it. `null` = there is no previous completed run (the last one failed, or this is the
   * first), so the sighting cannot be "the same delta on the run before" and the run re-arms. `undefined` = not supplied (the check is skipped).
   * A wall-clock window (the old 2x sync frequency) was wrong both ways: a cron whose gap is the interval plus run time (about 2x at freq 60) sat on
   * its edge, and a frequency below the cron interval never fired.
   */
  previousRunStartedAt?: Date | string | null
  /** Set when the run cannot judge the previous run's age (the cron schedule is unreadable): every would-be action holds with this reason. */
  scheduleHoldReason?: string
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
  | { action: 'hold'; reason: string; /** The gate that decided, for the gates whose hold rows are logged separately. */ gate?: 'in_flight' | 'unlinked' | 'asn_shadow' }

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
      reason: 'Align To WMS holds this delta because an accounting system is connected but no inventory account is mapped in the accounting settings, so the write-off could not post to the ledger. Map the inventory account; the delta stays a manual discrepancy until then.',
    }
  }

  if (!input.reasonConfigured) {
    return {
      action: 'hold',
      reason: 'Align To WMS auto-corrects downward deltas only when the binding has an align-down adjustment reason configured; set one in the Mintsoft binding settings.',
    }
  }

  if (input.thresholds.absoluteDelta == null || input.thresholds.percentDelta == null) {
    const missing = [input.thresholds.absoluteDelta == null ? 'Absolute Delta Threshold' : null, input.thresholds.percentDelta == null ? 'Percent Delta Threshold' : null].filter(Boolean).join(' and ')
    return {
      action: 'hold',
      reason: `Align-down needs BOTH discrepancy thresholds set (they cap how large a delta may be auto-corrected); the ${missing} ${missing.includes(' and ') ? 'are' : 'is'} not set on the binding.`,
    }
  }

  if (input.ignoredDiscrepancy) {
    return {
      action: 'hold',
      reason: 'An operator marked a discrepancy for this product as ignored, so align-down leaves it alone. Resolve the ignored discrepancy to let align-down act on this product again.',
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
      gate: 'in_flight',
    }
  }

  if ((input.unlinkedOrderQty ?? 0) > 0) {
    return {
      action: 'hold',
      reason: `${input.unlinkedOrderQty} unit(s) of this product are allocated to open orders with no IMS push link to Mintsoft (an order the woo-mintsoft bridge sent may already be despatched at the WMS but not yet recorded as shipped in IMS). Align-down resumes once those orders are shipped, cancelled or linked.`,
      gate: 'unlinked',
    }
  }

  if (input.asnCreateShadowNotice) {
    return {
      action: 'hold',
      reason: `This product has an IMS purchase-order or transfer receipt into this warehouse that is part received or was received recently, and ASN creation is held (${input.asnCreateShadowNotice}): the ASN for it may have been made by hand in the warehouse's system and is not in IMS, so the lower Mintsoft balance may be receipt timing, not shrinkage. Align-down resumes when IMS creates the ASNs itself.`,
      gate: 'asn_shadow',
    }
  }

  if (input.scheduleHoldReason) return { action: 'hold', reason: input.scheduleHoldReason }

  const prior = input.priorDiscrepancy
  const priorSeenAt = prior ? new Date(prior.lastSeenAt).getTime() : null
  const runStart = new Date(input.runStartedAt).getTime()
  const priorMatchesCurrentDelta = prior?.delta != null && Math.abs(prior.delta - input.delta) < 0.0001
  // The evidence must come from the IMMEDIATELY PREVIOUS COMPLETED run of this binding: the prior sighting's lastSeenAt is at or after that run's start.
  // An OPEN row older than that run (left from days ago, or from before a failed/skipped run that never refreshed it) is not "the same delta on two
  // runs in a row"; it re-arms. No previous completed run at all re-arms too.
  const hasRunBasis = input.previousRunStartedAt !== undefined
  const previousRunStart = input.previousRunStartedAt ? new Date(input.previousRunStartedAt).getTime() : null
  const priorIsStale = hasRunBasis && priorSeenAt != null && (previousRunStart == null || priorSeenAt < previousRunStart)
  if (!prior || priorSeenAt == null || priorSeenAt >= runStart || !priorMatchesCurrentDelta || priorIsStale) {
    return {
      action: 'hold',
      reason: priorIsStale
        ? 'Re-armed: the previous sighting of this delta did not come from the immediately preceding completed sync run, so it is not evidence; a later pass must see the same delta again on consecutive runs before align-down acts on it.'
        : 'Armed: will auto-correct on the next sync run if the same delta persists (in-flight dispatches get one cycle to land).',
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

/**
 * UNLINKED ORDERS THAT KEEP BLOCKING ALIGN-DOWN (owner ruling 2026-12-03). An open allocated order with no IMS push link keeps holding its SKU
 * however old it is (no age filter: it may well have been sent by another system and despatched). One that has stood for this long is not
 * "about to ship" any more, so it is surfaced to an operator as a refused-action row (one per order, closed when the order is linked, shipped,
 * cancelled or its allocation released) instead of silently blocking.
 */
export const UNLINKED_ORDER_ALERT_AFTER_DAYS = 14

type UnlinkedHoldLike = { orderId: string; orderNumber: string; qty: number; orderDate: Date }

/** The holds old enough to raise an operator row for, once per order (an order allocated on several lines is one hold). */
export function longUnlinkedHolds<T extends UnlinkedHoldLike>(holds: readonly T[], now: Date): T[] {
  const cutoff = now.getTime() - UNLINKED_ORDER_ALERT_AFTER_DAYS * 86_400_000
  const seen = new Set<string>()
  const out: T[] = []
  for (const hold of holds) {
    if (hold.orderDate.getTime() > cutoff || seen.has(hold.orderId)) continue
    seen.add(hold.orderId)
    out.push(hold)
  }
  return out
}

/** Fixed wording for the operator row: order number, warehouse code, age, units. No remote text, no personal data. */
export function describeLongUnlinkedBlock(hold: UnlinkedHoldLike, warehouseCode: string, now: Date): string {
  const days = Math.max(0, Math.floor((now.getTime() - hold.orderDate.getTime()) / 86_400_000))
  return `Order ${hold.orderNumber} has been open ${days} days with ${hold.qty} unit(s) allocated in ${warehouseCode} and no IMS push link to the warehouse, so it keeps stopping stock align-down for those SKUs. Check whether the warehouse holds or has despatched the order, then link, ship or cancel it in IMS.`
}
