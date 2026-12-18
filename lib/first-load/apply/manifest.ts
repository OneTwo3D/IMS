/**
 * The OPERATOR'S apply manifest: the one JSON file that says which prepared run to load, which steps, and everything the operator
 * asserts about the target (warehouse profiles, accepted zero-cost stock, FX rates).
 *
 * STRICT. Unknown keys are refused, nothing is defaulted, and an input that nothing would use is refused too (an FX rate with no
 * purchase-order step, a Woo snapshot that the prepared run did not use): an assertion the runner would silently ignore is an
 * assertion nobody checked. Every problem is collected, so one run shows the whole list.
 */
import path from 'node:path'
import { zeroCostPoLineKey } from '../spec'
import { normaliseStoreOrigin, parseVisibilityAttestation, type VisibilityAttestation } from '../snapshot'
import {
  APPLY_MANIFEST_KEYS, APPLY_STEP_IDS, APPLY_WOO_SNAPSHOT_KEYS, RUN_ID_PATTERN, STEP_PREREQUISITES, SUPPORTED_BASE_CURRENCY, WAREHOUSE_PROFILE_KEYS, WAREHOUSE_TYPES,
  type ApplyStepId,
} from './constants'

export interface WarehouseProfile {
  type: (typeof WAREHOUSE_TYPES)[number]
  availableForSale: boolean
  syncToStore: boolean
  /**
   * Optional. `true`: this is THE default return warehouse (the one returns are booked into; at most one warehouse of the manifest may say so) and the rail
   * requires it to carry the flag (the database allows at most one flagged warehouse). `false`: the rail requires it NOT to carry the flag. Absent: the flag is not checked.
   */
  defaultReturnWarehouse?: boolean
  /** Optional. The "Available in purchase orders" flag the rail requires the warehouse to carry (true or false). Absent: not checked. A warehouse a purchase order loads into must declare true. */
  availableForPurchaseOrders?: boolean
}

export interface ApplyWooSnapshot {
  snapshot: string
  provenance: string
  variantParents: string
  /** woo-product-status.csv of the same snapshot bundle; required when the prepared run took lifecycles from it, otherwise it must be absent. */
  productStatus: string | null
  origin: string
  visibilityChecked: VisibilityAttestation
}

export interface ApplyManifest {
  runId: string
  /** Where the prepared run is. Location only: it is NOT part of the digest. */
  preparedDir: string
  baseCurrency: string
  steps: ApplyStepId[]
  /** Keyed by UPPER-CASE warehouse code. */
  expectWarehouses: Record<string, WarehouseProfile>
  /** Normalised "UPPERSKU@UPPERWAREHOUSE", sorted, unique. */
  acceptZeroCost: string[]
  /** The purchase-order lines ("ORDERKEY|SKU", the file's order key) whose zero net cost (a 100% discount) the operator accepts. Must EQUAL the zero-cost lines of the file. */
  acceptZeroCostPoLines: string[]
  /** Normalised UPPER-CASE SKUs that must appear in NO prepared file (for example products the owner ruled out). */
  forbidSkus: string[]
  /** Location only: not part of the digest. */
  restorePointDir: string
  wooSnapshot: ApplyWooSnapshot | null
  /**
   * The instant the Qoblex stock figures were READ, ISO-8601 UTC ("2026-11-20T09:00:00Z"). Required when opening-stock is a step. It is what the storefront order
   * import uses to tell a sale already in the opening stock (completed before it) from one that is not (completed at or after it). Part of the digest.
   */
  stockExtractedAt: string | null
}

/** The longest a stock extract may pre-date the apply before the manifest is refused as implausible (a stale extract, or a mistyped date). */
export const STOCK_EXTRACT_MAX_AGE_DAYS = 45
const EXTRACT_INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,3})?Z$/

/** Is this a well-formed ISO-8601 UTC instant? (Shape only: no clock is read here; the apply instant is judged by the database side's preflight.) */
export function stockExtractedAtShapeRefusal(value: string): string | null {
  if (!EXTRACT_INSTANT.test(value) || Number.isNaN(Date.parse(value))) return 'apply manifest stockExtractedAt must be an ISO-8601 UTC instant ending in Z (for example 2026-11-20T09:00:00Z): the moment the Qoblex stock figures were read'
  return null
}

/** Judge a well-formed extract instant against the apply instant `nowMs`. Returns the refusal text, or null when acceptable. */
export function judgeStockExtractedAt(value: string, nowMs: number): string | null {
  const shape = stockExtractedAtShapeRefusal(value)
  if (shape) return shape
  const atMs = Date.parse(value)
  if (atMs > nowMs) return 'apply manifest stockExtractedAt is later than the apply instant: the stock cannot have been extracted in the future'
  if (nowMs - atMs > STOCK_EXTRACT_MAX_AGE_DAYS * 86_400_000) return `apply manifest stockExtractedAt is more than ${STOCK_EXTRACT_MAX_AGE_DAYS} days before the apply instant: re-extract the stock, or correct the date`
  return null
}

export class ApplyManifestError extends Error {
  readonly problems: string[]
  constructor(problems: string[]) {
    super(problems.join('; '))
    this.name = 'ApplyManifestError'
    this.problems = problems
  }
}

const CODE_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._ -]{0,39}$/

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** "SKU@WAREHOUSE": the warehouse code is everything after the LAST "@" (a SKU may contain one). Null when it has no usable form. */
export function normaliseZeroCostEntry(raw: string): string | null {
  const at = raw.lastIndexOf('@')
  if (at <= 0 || at === raw.length - 1) return null
  const sku = raw.slice(0, at).trim()
  const warehouse = raw.slice(at + 1).trim()
  if (sku === '' || warehouse === '' || !CODE_PATTERN.test(warehouse)) return null
  return `${sku.toUpperCase()}@${warehouse.toUpperCase()}`
}

/** "ORDERKEY|SKU": the order key is everything before the LAST "|" (the key is the file's, prefix included), the SKU after it. Null when it has no usable form. */
export function normaliseZeroCostPoLineEntry(raw: string): string | null {
  const bar = raw.lastIndexOf('|')
  if (bar <= 0 || bar === raw.length - 1) return null
  const orderKey = raw.slice(0, bar).trim()
  const sku = raw.slice(bar + 1).trim()
  if (orderKey === '' || sku === '') return null
  return zeroCostPoLineKey(orderKey, sku)
}

export { zeroCostPoLineKey }

export function zeroCostKey(sku: string, warehouseCode: string): string {
  return `${sku.trim().toUpperCase()}@${warehouseCode.trim().toUpperCase()}`
}

export function parseApplyManifest(text: string): ApplyManifest {
  const problems: string[] = []
  const fail = (message: string) => { problems.push(message) }
  let raw: unknown
  try {
    raw = JSON.parse(text)
  } catch (error) {
    void error // the parser's message quotes a fragment of the file, which may be a value; only the fact is reported
    throw new ApplyManifestError(['the apply manifest is not valid JSON'])
  }
  if (!isObject(raw)) throw new ApplyManifestError(['the apply manifest must be a JSON object'])
  const known = new Set<string>(APPLY_MANIFEST_KEYS)
  Object.keys(raw).forEach((key, k) => { if (!known.has(key)) fail(`unknown apply manifest key (position ${k + 1})`) })
  if (raw.formatVersion !== 1) fail('apply manifest formatVersion must be 1')

  const runId = raw.runId
  if (typeof runId !== 'string' || !RUN_ID_PATTERN.test(runId)) fail('apply manifest runId must be 1-64 letters, digits, ".", "-" or "_"')
  const preparedDir = raw.preparedDir
  if (typeof preparedDir !== 'string' || preparedDir.trim() === '') fail('apply manifest preparedDir is required (the directory first-load:prepare wrote)')
  const restorePointDir = raw.restorePointDir
  if (typeof restorePointDir !== 'string' || !path.isAbsolute(restorePointDir)) fail('apply manifest restorePointDir must be an absolute path')

  const baseCurrency = raw.baseCurrency
  if (typeof baseCurrency !== 'string') fail('apply manifest baseCurrency is required: it is never assumed')
  else if (baseCurrency !== SUPPORTED_BASE_CURRENCY) fail(`apply manifest baseCurrency must be ${SUPPORTED_BASE_CURRENCY} (the only base currency the first load supports)`)

  const steps: ApplyStepId[] = []
  if (!Array.isArray(raw.steps) || raw.steps.length === 0) fail(`apply manifest steps must be a non-empty list drawn from ${APPLY_STEP_IDS.join(', ')}`)
  else {
    for (const step of raw.steps) {
      if (typeof step !== 'string' || !(APPLY_STEP_IDS as readonly string[]).includes(step)) fail(`apply manifest steps: an entry is not a step (${APPLY_STEP_IDS.join(', ')})`)
      else if (steps.includes(step as ApplyStepId)) fail(`apply manifest steps lists ${step} twice`)
      else steps.push(step as ApplyStepId)
    }
    const canonicalOrder = APPLY_STEP_IDS.filter((id) => steps.includes(id))
    if (steps.length === canonicalOrder.length && steps.some((id, i) => id !== canonicalOrder[i])) {
      fail(`apply manifest steps must be listed in load order (${APPLY_STEP_IDS.join(', ')}); the runner never reorders them`)
    }
    for (const id of steps) {
      const missing = STEP_PREREQUISITES[id].filter((p) => !steps.includes(p))
      if (missing.length > 0) fail(`apply manifest step ${id} needs ${missing.join(' and ')} in the same run`)
    }
  }
  const usesStock = steps.includes('opening-stock')
  const usesPurchaseOrders = steps.includes('purchase-orders')

  const expectWarehouses: Record<string, WarehouseProfile> = {}
  if (raw.expectWarehouses !== undefined) {
    if (!isObject(raw.expectWarehouses)) fail('apply manifest expectWarehouses must be an object of warehouse code to {type, availableForSale, syncToStore}')
    else {
      for (const [entryIndex, [code, profile]] of Object.entries(raw.expectWarehouses).entries()) {
        // Entries are named by position, never by their code: a warehouse code is a data key and problem text carries none.
        const at = `expectWarehouses entry ${entryIndex + 1}`
        if (!CODE_PATTERN.test(code)) { fail(`apply manifest ${at} is not a usable warehouse code`); continue }
        const upper = code.toUpperCase()
        if (upper in expectWarehouses) { fail(`apply manifest ${at} lists a warehouse code twice (codes are matched in upper case)`); continue }
        if (!isObject(profile)) { fail(`apply manifest ${at} must be an object`); continue }
        Object.keys(profile).forEach((key, k) => { if (!(WAREHOUSE_PROFILE_KEYS as readonly string[]).includes(key)) fail(`apply manifest ${at}: unknown key (position ${k + 1})`) })
        const { type, availableForSale, syncToStore } = profile
        if (typeof type !== 'string' || !(WAREHOUSE_TYPES as readonly string[]).includes(type)) { fail(`apply manifest ${at}.type must be one of ${WAREHOUSE_TYPES.join(', ')}`); continue }
        if (typeof availableForSale !== 'boolean' || typeof syncToStore !== 'boolean') { fail(`apply manifest ${at}: availableForSale and syncToStore must both be true or false (nothing is defaulted)`); continue }
        const declaredDefaultReturn = (profile as Record<string, unknown>).defaultReturnWarehouse
        if (declaredDefaultReturn !== undefined && typeof declaredDefaultReturn !== 'boolean') { fail(`apply manifest ${at}.defaultReturnWarehouse must be true or false when given`); continue }
        const declaredForPo = (profile as Record<string, unknown>).availableForPurchaseOrders
        if (declaredForPo !== undefined && typeof declaredForPo !== 'boolean') { fail(`apply manifest ${at}.availableForPurchaseOrders must be true or false when given`); continue }
        expectWarehouses[upper] = { type: type as WarehouseProfile['type'], availableForSale, syncToStore, ...(declaredDefaultReturn === undefined ? {} : { defaultReturnWarehouse: declaredDefaultReturn }), ...(declaredForPo === undefined ? {} : { availableForPurchaseOrders: declaredForPo }) }
      }
    }
  }
  if (Object.values(expectWarehouses).filter((profile) => profile.defaultReturnWarehouse === true).length > 1) fail('apply manifest expectWarehouses declares defaultReturnWarehouse on more than one warehouse: there is exactly one default return warehouse')
  const needsWarehouses = usesStock || usesPurchaseOrders
  if (needsWarehouses && Object.keys(expectWarehouses).length === 0) fail('apply manifest expectWarehouses is required when opening-stock or purchase-orders is a step: the profile of every warehouse is asserted, never assumed')
  if (!needsWarehouses && Object.keys(expectWarehouses).length > 0) fail('apply manifest expectWarehouses is given but no step uses a warehouse: an assertion nothing checks')

  const acceptZeroCost: string[] = []
  if (raw.acceptZeroCost !== undefined) {
    if (!Array.isArray(raw.acceptZeroCost)) fail('apply manifest acceptZeroCost must be a list of "SKU@WAREHOUSE"')
    else {
      for (const [entryIndex, entry] of raw.acceptZeroCost.entries()) {
        const normalised = typeof entry === 'string' ? normaliseZeroCostEntry(entry) : null
        if (normalised === null) fail(`apply manifest acceptZeroCost entry ${entryIndex + 1} is not "SKU@WAREHOUSE"`)
        else if (acceptZeroCost.includes(normalised)) fail(`apply manifest acceptZeroCost entry ${entryIndex + 1} lists a pair twice`)
        else acceptZeroCost.push(normalised)
      }
      acceptZeroCost.sort()
    }
  }
  if (!usesStock && acceptZeroCost.length > 0) fail('apply manifest acceptZeroCost is given but opening-stock is not a step')

  const acceptZeroCostPoLines: string[] = []
  if (raw.acceptZeroCostPoLines !== undefined) {
    if (!Array.isArray(raw.acceptZeroCostPoLines)) fail('apply manifest acceptZeroCostPoLines must be a list of "ORDERKEY|SKU"')
    else {
      for (const [entryIndex, entry] of raw.acceptZeroCostPoLines.entries()) {
        const normalised = typeof entry === 'string' ? normaliseZeroCostPoLineEntry(entry) : null
        if (normalised === null) fail(`apply manifest acceptZeroCostPoLines entry ${entryIndex + 1} is not "ORDERKEY|SKU"`)
        else if (acceptZeroCostPoLines.includes(normalised)) fail(`apply manifest acceptZeroCostPoLines entry ${entryIndex + 1} lists a line twice`)
        else acceptZeroCostPoLines.push(normalised)
      }
      acceptZeroCostPoLines.sort()
    }
  }
  if (!usesPurchaseOrders && acceptZeroCostPoLines.length > 0) fail('apply manifest acceptZeroCostPoLines is given but purchase-orders is not a step')

  const forbidSkus: string[] = []
  if (raw.forbidSkus !== undefined) {
    if (!Array.isArray(raw.forbidSkus)) fail('apply manifest forbidSkus must be a list of SKUs')
    else {
      for (const [entryIndex, sku] of raw.forbidSkus.entries()) {
        if (typeof sku !== 'string' || sku.trim() === '') fail(`apply manifest forbidSkus entry ${entryIndex + 1} is not a SKU`)
        else if (!forbidSkus.includes(sku.trim().toUpperCase())) forbidSkus.push(sku.trim().toUpperCase())
      }
      forbidSkus.sort()
    }
  }

  let wooSnapshot: ApplyWooSnapshot | null = null
  if (raw.wooSnapshot !== undefined) {
    const w = raw.wooSnapshot
    if (!isObject(w)) fail('apply manifest wooSnapshot must be an object {snapshot, provenance, variantParents, productStatus (optional), origin, visibilityChecked}')
    else {
      Object.keys(w).forEach((key, k) => { if (!(APPLY_WOO_SNAPSHOT_KEYS as readonly string[]).includes(key)) fail(`apply manifest wooSnapshot: unknown key (position ${k + 1})`) })
      const paths = (['snapshot', 'provenance', 'variantParents'] as const).map((key) => {
        const value = w[key]
        if (typeof value !== 'string' || value.trim() === '') fail(`apply manifest wooSnapshot.${key} must be a path`)
        return typeof value === 'string' ? value : ''
      })
      let productStatus: string | null = null
      if (w.productStatus !== undefined) {
        if (typeof w.productStatus !== 'string' || w.productStatus.trim() === '') fail('apply manifest wooSnapshot.productStatus must be a path')
        else productStatus = w.productStatus
      }
      const origin = typeof w.origin === 'string' ? normaliseStoreOrigin(w.origin) : null
      if (origin === null) fail('apply manifest wooSnapshot.origin must be the http(s) origin of the WooCommerce store the snapshot must come from')
      const attestation = parseVisibilityAttestation(w.visibilityChecked)
      if (!attestation.ok) fail('apply manifest wooSnapshot.visibilityChecked is not a valid attestation (the detail would quote the file; see first-load-input-spec.md for the shape)')
      if (origin !== null && attestation.ok && paths.every((p) => p !== '')) {
        wooSnapshot = { snapshot: paths[0], provenance: paths[1], variantParents: paths[2], productStatus, origin, visibilityChecked: attestation.value }
      }
    }
  }

  let stockExtractedAt: string | null = null
  if (raw.stockExtractedAt !== undefined) {
    if (!usesStock) fail('apply manifest stockExtractedAt is given but opening-stock is not a step: an assertion nothing uses')
    else if (typeof raw.stockExtractedAt !== 'string') fail('apply manifest stockExtractedAt must be a string (an ISO-8601 UTC instant)')
    else {
      const refusal = stockExtractedAtShapeRefusal(raw.stockExtractedAt)
      if (refusal) fail(refusal)
      else stockExtractedAt = raw.stockExtractedAt
    }
  } else if (usesStock) fail('apply manifest stockExtractedAt is required when opening-stock is a step: the instant the Qoblex stock was extracted decides which storefront sales the opening stock already contains, and it is never defaulted')

  if (problems.length > 0) throw new ApplyManifestError(problems)
  return {
    runId: runId as string,
    preparedDir: preparedDir as string,
    baseCurrency: baseCurrency as string,
    steps,
    expectWarehouses,
    acceptZeroCost,
    acceptZeroCostPoLines,
    forbidSkus,
    restorePointDir: restorePointDir as string,
    wooSnapshot,
    stockExtractedAt,
  }
}

/** The part of the manifest that decides WHAT is loaded. Locations (preparedDir, restorePointDir, the snapshot file paths) are left out. */
export function digestableManifest(manifest: ApplyManifest): unknown {
  return {
    runId: manifest.runId,
    baseCurrency: manifest.baseCurrency,
    steps: manifest.steps,
    expectWarehouses: manifest.expectWarehouses,
    acceptZeroCost: manifest.acceptZeroCost,
    // Present only when non-empty: a manifest written before the key existed (or one with no zero-cost purchase-order lines) keeps the digest it always had, so its rehearsal and run record still match.
    ...(manifest.acceptZeroCostPoLines.length > 0 ? { acceptZeroCostPoLines: manifest.acceptZeroCostPoLines } : {}),
    forbidSkus: manifest.forbidSkus,
    stockExtractedAt: manifest.stockExtractedAt,
    wooSnapshot: manifest.wooSnapshot === null ? null : { origin: manifest.wooSnapshot.origin, visibilityChecked: manifest.wooSnapshot.visibilityChecked },
  }
}
