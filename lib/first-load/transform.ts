/**
 * THE FIRST-LOAD TRANSFORM: canonical rows in, importer-ready CSV files and a validation report out.
 *
 * PURE. No database, no network, no clock, no filesystem: it takes parsed datasets and a config and returns strings.
 * DETERMINISTIC. Every dataset is sorted by content before it is processed and every output is sorted by key, so the same
 * data in a different row order gives byte-identical files. The only run-specific text is the explicit `runId`.
 *
 * Every input record gets exactly one disposition: EMITTED (it is in an output file, or, for datasets that only feed
 * checks, it was used), EXCLUDED (deliberately not loaded, with a reason) or REJECTED (an error, with a reason). The
 * accounting identity `read = emitted + excluded + rejected` is checked for every dataset.
 *
 * ANY rejected record or ERROR finding blocks the whole run: no import file is produced. A half-load that someone uploads
 * because "the report said 3 rows were bad" is exactly the failure this tool exists to prevent.
 */
import { cleanShopName } from '@/lib/products/shop-name'
import { createHash } from 'node:crypto'
import { endOfBusinessDateUtc, isMissingFxRateError, selectFxRateFromRows, type FxRateRow } from '@/lib/currencies/fx-select'
import { Buffer } from 'node:buffer'
import { parseCsv } from '@/lib/csv'
import { parseCsvStrict, serializeCsv } from './csv'
import { DISCOUNT_HEADER_PATTERN, PART_LINE_STRIDE, type CanonRow, type IngestedDataset } from './ingest'
import { D, fmt, fmtFixed, parseDecimal, roundTo, sum, type Dec } from './money'
import {
  APPLY_TIME_CHECKS,
  AVERAGE_COST_DP,
  DATASETS,
  IMPORT_TARGETS,
  LIFECYCLE_STATUSES,
  NUMERIC_LIMITS,
  PRODUCT_TYPES,
  RECIPE_TYPES,
  STOCK_BEARING_TYPES,
  STRANDED_TRANSFER_DAYS,
  VARIANT_PARENT_STATUS_LIFECYCLE,
  SUPPLIER_PURCHASE_TAX_TYPES,
  zeroCostPoLineKey,
  type DatasetName,
  type ImporterTarget,
  type InTransitConvention,
  type ProductType,
} from './spec'
import type { ProductLifecycleStatus } from '@/app/generated/prisma/client'
import { isPurchasableProductStatus } from '@/lib/products/lifecycle'
import { parseDiscountInput } from '@/lib/domain/purchasing/parse-discount'
import { joinVariantParents, type CatalogueView } from './variant-parents'
import { planSkuRenames, type SkuRenameItem } from './sku-renames'
import { boundProblems, type ProductStatusBinding, type VariantParentsBinding } from './snapshot'
import { LIFECYCLE_DECISION_STATUSES, describeFigure, figureBlocksArchive, warehousesBlockArchive, type GenerationBody, type LifecycleDecisionLabel, type LifecycleDecisionsBinding, type ReviewEntry, type StockFigure } from './lifecycle-review/generation'
import { buildReviewModel, ReviewModelError } from './lifecycle-review/model'
import type { SnapshotPayload } from './snapshot'
import {
  accountRows,
  assertWithinImporterLimits,
  chunkUnits,
  dispositionAnomalies,
  findRecipeCycles,
  FORMULA_LEADING,
  hasInvisibleKeyChars,
  idToken,
  parseSku,
  skuKey,
  type AccountingRow,
  type ChunkLimits,
  type Outcome,
  type RowDisposition,
  DEFAULT_CHUNK_LIMITS,
} from './validate'

// ---------------------------------------------------------------------------
// Public types
// ---------------------------------------------------------------------------

export class ConfigError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'ConfigError'
  }
}

export interface PrepareConfig {
  /** Explicit, caller-supplied label. The only run-specific text that may appear in an output. */
  runId: string | null
  baseCurrency: string
  /** YYYY-MM-DD. Only used to date-check transfers; never read from a clock. */
  asOf: string | null
  inTransitConvention: InTransitConvention | null
  purchaseOrderKeyPrefix: string | null
  transferKeyPrefix: string | null
  /**
   * Worst-case purchase tax rate as a fraction ("0.25"), declared by the operator. The importer applies an IMS tax rate it
   * resolves by NAME (or the supplier's default), which this DB-free tool cannot read, so every order is bounded with this rate.
   */
  maxPurchaseTaxRate: string | null
  /**
   * When true, EVERY emitted VARIANT must have an accepted exact-SKU WooCommerce variation (even one whose parentSku the products file already names).
   * Supplying the variant-parents dataset implies it. Default false.
   */
  requireVariantParents?: boolean
  chunkLimits?: ChunkLimits
}

export interface PrepareInput {
  config: PrepareConfig
  datasets: Partial<Record<DatasetName, IngestedDataset>>
  /**
   * Proof that the variant-parents dataset is the one regenerated from a VERIFIED WooCommerce snapshot (see `verifyWooSnapshotBundle`). A variant-parents
   * dataset is never trusted without it: when the dataset is supplied and this is absent, unverified or for other bytes, the dataset is refused (ERROR
   * VARIANT_PARENTS_NOT_BOUND), no parent is assigned from it, and no parent is emitted.
   */
  variantParentsBinding?: VariantParentsBinding
  /**
   * The same proof for the woo-product-status dataset, which gives the Woo-gospel lifecycle of a simple, KIT or BOM product. Supplied and not proved, the dataset is
   * refused (ERROR PRODUCT_STATUS_NOT_BOUND): a lifecycle is never taken from a file that was not verified against the snapshot.
   */
  productStatusBinding?: ProductStatusBinding
  /**
   * Proof that the lifecycle-decisions dataset is the owner's filled review sheet of ONE generation (see lib/first-load/lifecycle-review/generation.ts). Supplied
   * and not proved, the dataset is refused (ERROR LIFECYCLE_DECISIONS_NOT_BOUND). Proved, it also names the review set: every review-set SKU left without a
   * decision blocks the run (ERROR LIFECYCLE_DECISION_MISSING), or is only reported in a dry run (`dryRun`).
   */
  lifecycleDecisionsBinding?: LifecycleDecisionsBinding
  /** True for `first-load:prepare --dry-run` (and the review sheet's own preview run): an undecided review-set SKU is a WARNING there, an ERROR otherwise. */
  dryRun?: boolean
  /**
   * What the run needs to RECOMPUTE the review set from its own inputs (#1122 R1 MED-1): the verified WooCommerce snapshot payload, and the Qoblex State of
   * each product as the export states it (before the column map), keyed by skuKey of the Qoblex SKU as read (before sku-renames). The CLI supplies both
   * when the manifest names a lifecycle review; without them a bound decisions dataset cannot be checked for products that joined the review set since the
   * sheet was generated (LIFECYCLE_REVIEW_SET_UNCHECKED, an ERROR in a real prepare).
   */
  lifecycleReviewInputs?: { snapshot: SnapshotPayload; qoblexStates: ReadonlyMap<string, string> }
}

export type Severity = 'ERROR' | 'WARNING' | 'INFO'
const SEVERITY_RANK: Record<Severity, number> = { ERROR: 0, WARNING: 1, INFO: 2 }

export interface Finding {
  severity: Severity
  code: string
  message: string
  dataset?: DatasetName
  keys?: string[]
}

export interface OutputFile {
  name: string
  target: ImporterTarget
  chunk: number
  chunks: number
  rows: number
  bytes: number
  sha256: string
  content: string
}

/**
 * THE EVIDENCE OF ONE LOT behind an opening-stock row (EVERY lot, base-currency ones too), carried into the prepared report so the apply step can prove the base cost against the
 * live `fx_rates` before opening stock is written. The opening-stock importer file holds only the collapsed weighted-average base cost, so the file alone cannot say which rate it
 * was priced at. Carrying every lot is what makes the list checkable against the hashed opening-stock file: the lots of a SKU and warehouse must collapse to exactly that row's
 * quantity and average cost, so a lot removed, added or altered in the report no longer reproduces the file and is refused. Decimals are exact plain strings; `unitCostBase` is
 * `unitCostForeign / fxRateToBase` unrounded, exactly as the lot was converted. A base-currency lot has rate 1 and no required received day.
 */
export interface LotEvidence {
  sku: string
  warehouseCode: string
  lotRef: string
  currency: string
  /** YYYY-MM-DD: for a foreign lot the rate is the fx_rates rate at the end of this day. May be blank for a base-currency lot. */
  receivedDate: string
  qty: string
  unitCostForeign: string
  fxRateToBase: string
  unitCostBase: string
}

export interface StockGroupReport {
  sku: string
  warehouseCode: string
  lots: number
  lotQty: string
  lotTotalBase: string
  averageUnitCostBase: string
  collapsedTotalBase: string
  roundingResidualBase: string
  inTransitQty: string
  openingQty: string
}

export interface PrepareReport {
  tool: 'first-load-prepare'
  /** 2: line discounts are rounded by the purchase-order form's rule (Math.round to 4 places). A version 1 directory carries the older exact-decimal rounding. */
  formatVersion: 2
  runId: string | null
  verdict: 'PASS' | 'BLOCKED'
  config: {
    baseCurrency: string
    asOf: string | null
    inTransitConvention: InTransitConvention | null
    purchaseOrderKeyPrefix: string | null
    transferKeyPrefix: string | null
    maxPurchaseTaxRate: string | null
    maxRowsPerFile: number
    maxBytesPerFile: number
  }
  inputs: Array<{
    dataset: DatasetName
    file: string
    sha256: string
    bytes: number
    hadBom: boolean
    blankRows: number
    recordsRead: number
    rowsSkipped: number
    parts: Array<{ file: string; sha256: string; bytes: number }>
    unmappedHeaders: string[]
  }>
  notSupplied: DatasetName[]
  checks: Array<{ check: string; status: 'RAN' | 'NOT RUN'; note: string }>
  accounting: AccountingRow[]
  accountingByCode: Array<{ dataset: string; outcome: Outcome; code: string; count: number }>
  accountingBalanced: boolean
  outputs: Array<Omit<OutputFile, 'content'>>
  plannedOutputRows: Record<ImporterTarget, number>
  findings: Finding[]
  /** Every EXCLUDED and REJECTED record. EMITTED records are counted in `accounting`, not listed. */
  dispositions: RowDisposition[]
  stock: {
    groups: StockGroupReport[]
    totals: { lotQty: string; lotTotalBase: string; collapsedTotalBase: string; roundingResidualBase: string; openingQty: string; openingValueBase: string }
    /** Every lot that is in an emitted opening row, with the currency, rate and day it was priced at (see LotEvidence). */
    lots: LotEvidence[]
    zeroOnHand: string[]
    missingFromExtract: Array<{ sku: string; holdsStockElsewhere: boolean | null; wmsQty: string | null }>
  }
  coverage: {
    patterns: Array<{ pattern: string; count: number; skus: string[] }>
    notLoadedAndNotExcluded: string[]
    excludedAccepted: string[]
  }
  recipes: { cycles: string[][] }
  /** The join of Qoblex variants to WooCommerce variation parents (dataset `variant-parents`); `supplied` is false when it was not given. */
  variantParents: { supplied: boolean; rowsRead: number; variantsJoined: number; parentsEmitted: number; parentsWithoutQoblexVariant: number }
  /** The WooCommerce own-status dataset (`woo-product-status`): rows read and how many products it set the lifecycle of. */
  wooProductStatus: { supplied: boolean; bound: boolean; rowsRead: number; productsMatched: number }
  purchaseOrders: { orders: number; ordersNothingOutstanding: number; linesEmitted: number }
  transfers: { transfers: number; linesEmitted: number }
  /** Every warehouse code the import files use. The importers refuse a code that does not exist in IMS; the tool cannot check that. */
  warehouseCodesUsed: string[]
  /** Importer rejection rules this tool cannot prove; the apply step must verify them (see APPLY_TIME_CHECKS). */
  applyTimeChecks: Array<{ id: string; area: string; check: string }>
  selfCheckFailures: string[]
}

export interface PrepareResult {
  outputs: OutputFile[]
  report: PrepareReport
  /** True when any record was rejected or any ERROR finding exists. Then `outputs` is empty. */
  blocking: boolean
  /**
   * NOT PART OF THE REPORT: the catalogue as it would load (every accepted product and VARIABLE parent, with its final lifecycle and where that came from),
   * and the accepted SKU renames. The owner lifecycle review sheet (lib/first-load/lifecycle-review) reads them; nothing is written from them.
   */
  catalogue: CatalogueEntry[]
  skuRenames: Array<{ from: string; to: string }>
}

export interface CatalogueEntry {
  sku: string
  name: string
  type: ProductType
  parentSku: string
  lifecycle: string
  /** `qoblex`: derived from the Qoblex row (a WooCommerce status that agrees with it leaves it `qoblex`); `woo`: the WooCommerce status changed it; `decision`: the owner's lifecycle-decisions row. */
  lifecycleSource: 'qoblex' | 'woo' | 'decision'
}

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

function cmp(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0
}

/**
 * Rows in FILE order. Nothing downstream depends on that order: every group is keyed, every conflict rejects ALL of its members,
 * and every output and report list is sorted explicitly where it is built. (A pre-sort here would be a second mechanism
 * producing the same determinism and would hide a missing sort at the real site from the shuffle test.)
 */
function fileOrderRows(dataset: IngestedDataset | undefined): CanonRow[] {
  return dataset ? dataset.rows : []
}

function parseBool(raw: string): 'TRUE' | 'FALSE' | '' | null {
  const v = raw.trim().toLowerCase()
  if (v === '') return ''
  if (['true', '1', 'yes', 'y'].includes(v)) return 'TRUE'
  if (['false', '0', 'no', 'n'].includes(v)) return 'FALSE'
  return null
}

function parseIsoDate(raw: string): number | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(raw)
  if (!m) return null
  const ms = Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]))
  const back = new Date(ms)
  if (back.getUTCFullYear() !== Number(m[1]) || back.getUTCMonth() !== Number(m[2]) - 1 || back.getUTCDate() !== Number(m[3])) return null
  return ms
}

function parseCurrency(raw: string): string | null {
  const v = raw.trim().toUpperCase()
  return /^[A-Z]{3}$/.test(v) ? v : null
}

function parseWarehouse(raw: string, label: string): { ok: true; code: string } | { ok: false; reason: string } {
  const code = raw.normalize('NFC').trim().toUpperCase()
  if (code === '') return { ok: false, reason: `${label} is empty` }
  if (/[\u0000-\u001f\u007f\u00a0\u200b-\u200d\u2060\ufeff,"]/.test(code)) return { ok: false, reason: `${label} ${JSON.stringify(code)} contains a forbidden character` }
  return { ok: true, code }
}

function resolveFx(
  currency: string,
  baseCurrency: string,
  rawFx: string,
): { ok: true; fx: Dec; text: string } | { ok: false; reason: string } {
  if (currency === baseCurrency) {
    if (rawFx.trim() === '') return { ok: true, fx: new D(1), text: '1' }
    const parsed = parseDecimal(rawFx, 'fxRateToBase', NUMERIC_LIMITS.fx)
    if (!parsed.ok) return parsed
    if (!parsed.value.eq(1)) return { ok: false, reason: `fxRateToBase ${rawFx.trim()} is given for the base currency ${baseCurrency}; it must be 1 or blank` }
    return { ok: true, fx: new D(1), text: '1' }
  }
  if (rawFx.trim() === '') return { ok: false, reason: `fxRateToBase is required for non-base currency ${currency} (base is ${baseCurrency})` }
  const parsed = parseDecimal(rawFx, 'fxRateToBase', NUMERIC_LIMITS.fx)
  if (!parsed.ok) return parsed
  if (parsed.value.lte(0)) return { ok: false, reason: `fxRateToBase ${rawFx.trim()} must be greater than zero` }
  return { ok: true, fx: parsed.value, text: fmt(parsed.value) }
}

// ---------------------------------------------------------------------------
// The run
// ---------------------------------------------------------------------------

type CatStatus = 'ok' | 'rejected' | 'excluded'

interface CatEntry {
  sku: string
  key: string
  name: string
  type: ProductType
  parentSku: string
  cells: Record<string, string>
  /** The lifecycle status the importer will give this product. */
  lifecycle: string
  /**
   * A manufactured product that is a WooCommerce variation: the source typed it VARIANT and a later file (or a recipe override) gave it a BOM recipe. IMS holds it as
   * type BOM under its VARIABLE parent (`canTypeHaveVariableParent`), so it is joined to its parent exactly like a VARIANT and is refused without one.
   */
  variantRecipe?: boolean
}

interface StockGroup {
  sku: string
  key: string
  warehouseCode: string
  lots: number
  lotQty: Dec
  lotTotal: Dec
  average: Dec
  collapsedTotal: Dec
  residual: Dec
  inTransit: Dec
  openingQty: Dec
  evidence: LotEvidence[]
}

interface TransferLine {
  line: number
  transferKey: string
  from: string
  to: string
  status: string
  notes: string
  sku: string
  key: string
  outstanding: Dec
}

class Run {
  disp: RowDisposition[] = []
  findings: Finding[] = []
  selfCheck: string[] = []
  cat = new Map<string, CatEntry>()
  catStatus = new Map<string, CatStatus>()
  catAnyParsed = new Map<string, string>()
  ims = new Map<string, { sku: string; type: string | null }>()
  exclusions = new Map<string, { sku: string; reason: string }>()
  recipeComponents = new Map<string, Array<{ componentSku: string; componentKey: string; qty: Dec; sortOrder: number | null }>>()
  recipeCycles: string[][] = []
  imsSuppliers = new Map<string, string>()
  imsSuppliersLower = new Map<string, string>()
  imsSupplierCollidedKeys = new Set<string>()
  /** The IMS tax rates the ims-tax-rates list states (rows that passed validation), in file order. */
  imsTaxRates: Array<{ name: string; accountingTaxType: string; usedFor: string; active: boolean }> = []
  /** The fx_rates rows the ims-fx-rates list states (rows that passed validation). */
  imsFxRates: FxRateRow[] = []
  suppliers = new Map<string, { name: string; cells: Record<string, string> }>()
  supplierStatus = new Map<string, 'ok' | 'rejected'>()
  stockGroups = new Map<string, StockGroup>()
  stockStated = new Set<string>()
  zeroStated = new Set<string>()
  stockRejected = new Set<string>()
  skuTrimmed = new Map<string, number>()
  skuRespelled = new Map<string, number>()
  warehouses = new Set<string>()
  transferLines: TransferLine[] = []
  transferOutputs: Array<{ key: string; rows: string[][] }> = []
  poOutputs: Array<{ key: string; rows: string[][] }> = []
  poOrdersNothingOutstanding = 0
  wmsQty = new Map<string, Dec>()
  wmsSkus = new Map<string, string>()
  wooSkus = new Map<string, string>()
  /** Every product/variation whose lifecycle was taken from its WooCommerce status and differs from the Qoblex-derived one (owner ruling 2026-11-21: Woo's status is gospel). */
  lifecycleFromWoo: Array<{ key: string; sku: string; kind: string; qoblex: string; wooStatus: string; result: string }> = []
  /** VARIABLE parents created from the variant-parents dataset (they are output rows without a products-dataset record). */
  syntheticParents = new Set<string>()
  variantConfirmed = new Set<string>()
  variantParentKeys = new Set<string>()
  /** True when the variant-parents dataset was supplied but refused because it is not bound to a verified snapshot. */
  variantParentsRefused = false
  variantParentSummary = { supplied: false, rowsRead: 0, variantsJoined: 0, parentsEmitted: 0, parentsWithoutQoblexVariant: 0 }
  productStatusSummary = { supplied: false, bound: false, rowsRead: 0, productsMatched: 0 }
  /** The accepted sku-renames (from -> to), for the review sheet. */
  acceptedRenames: Array<{ from: string; to: string }> = []
  /** Catalogue keys whose lifecycle the owner decided (lifecycle-decisions). */
  decidedKeys = new Set<string>()

  constructor(public input: PrepareInput) {}

  get config(): PrepareConfig {
    return this.input.config
  }

  add(dataset: DatasetName, line: number, key: string, outcome: Outcome, code: string, reason: string): void {
    this.disp.push({ dataset, line, key, outcome, code, reason })
  }

  find(severity: Severity, code: string, message: string, dataset?: DatasetName, keys?: string[]): void {
    this.findings.push({ severity, code, message, dataset, keys: keys ? [...new Set(keys)].sort(cmp) : undefined })
  }

  has(name: DatasetName): boolean {
    return this.input.datasets[name] !== undefined
  }

  /** SKUs the owner declared non-stock (non-stock-skus): key -> SKU. */
  nonStockDecisions = new Map<string, string>()

  rows(name: DatasetName): CanonRow[] {
    return fileOrderRows(this.input.datasets[name])
  }
}

type Resolved =
  | { kind: 'ok'; sku: string; key: string; type: string | null; source: 'catalogue' | 'ims'; lifecycle: string | null }
  | { kind: 'excluded'; reason: string }
  | { kind: 'rejected' }
  | { kind: 'absent' }

function resolveProduct(run: Run, key: string): Resolved {
  const excluded = run.exclusions.get(key)
  if (excluded) return { kind: 'excluded', reason: excluded.reason }
  const status = run.catStatus.get(key)
  if (status === 'rejected') return { kind: 'rejected' }
  if (status === 'ok') {
    const entry = run.cat.get(key)!
    return { kind: 'ok', sku: entry.sku, key, type: entry.type, source: 'catalogue', lifecycle: entry.lifecycle }
  }
  const ims = run.ims.get(key)
  if (ims) return { kind: 'ok', sku: ims.sku, key, type: ims.type, source: 'ims', lifecycle: null }
  return { kind: 'absent' }
}

function skuProblem(res: Resolved, what: string): { code: string; reason: string } | null {
  if (res.kind === 'rejected') return { code: 'PRODUCT_ROW_REJECTED', reason: `${what}'s catalogue row was rejected, so the SKU will not exist in IMS` }
  if (res.kind === 'absent') return { code: 'SKU_NOT_IN_CATALOGUE', reason: `${what} is not in the products dataset or the IMS SKU list` }
  return null
}

/** Counts SKU cells that were trimmed, and cells matched to the catalogue under a different letter case, per dataset. */
function trackSku(run: Run, dataset: DatasetName, parsed: { sku: string; trimmed: boolean }, canonical: string): void {
  if (parsed.trimmed) run.skuTrimmed.set(dataset, (run.skuTrimmed.get(dataset) ?? 0) + 1)
  if (parsed.sku !== canonical) run.skuRespelled.set(dataset, (run.skuRespelled.get(dataset) ?? 0) + 1)
}

function reportNormalisation(run: Run): void {
  const datasets = [...new Set([...run.skuTrimmed.keys(), ...run.skuRespelled.keys()])].sort(cmp) as DatasetName[]
  for (const dataset of datasets) {
    const trimmed = run.skuTrimmed.get(dataset) ?? 0
    const respelled = run.skuRespelled.get(dataset) ?? 0
    run.find('INFO', 'SKU_NORMALISED', `${dataset}: ${trimmed} SKU cell(s) had outer whitespace trimmed and ${respelled} were matched to the catalogue under a different letter case (the catalogue spelling is what is written)`, dataset)
  }
}

// ---------------------------------------------------------------------------
// SKU renames (owner decision)
// ---------------------------------------------------------------------------

/** The SKU columns of the datasets a rename acts on: the source datasets and the read-time decision lists that name source SKUs. WMS, WooCommerce, IMS and exclusion lists are the target side and are never renamed. */
const RENAMED_COLUMNS: ReadonlyArray<readonly [DatasetName, readonly string[]]> = [
  ['products', ['sku', 'parentSku']],
  ['recipe-lines', ['parentSku', 'componentSku']],
  ['recipe-overrides', ['parentSku', 'componentSku']],
  ['stock-lots', ['sku']],
  ['purchase-order-lines', ['sku']],
  ['transfers', ['sku']],
  ['non-stock-skus', ['sku']],
  ['sku-name-overrides', ['sku']],
]

/**
 * OWNER DECISIONS (sku-renames): a source SKU is loaded under another one. Applied FIRST, to copies of the rows, so every join, check and output sees the new SKU and no input is
 * altered. A rename is refused (never guessed) when: its SKU is bad, it has no reason, it renames a SKU to itself, its fromSku is listed twice, two renames share a toSku, it
 * chains into (or loops through) another rename, its toSku already exists in a source dataset, or its fromSku is in no source dataset. Each applied rename is reported with the cells
 * it changed; an accepted rename that touches no catalogue product is a warning.
 */
function loadSkuRenames(run: Run): void {
  if (!run.has('sku-renames')) return
  // Where each SKU is read, by key: the existence checks.
  const present = new Map<string, Set<DatasetName>>()
  for (const [name, columns] of RENAMED_COLUMNS) {
    for (const row of run.rows(name)) {
      for (const column of columns) {
        const parsed = parseSku(row.values[column] ?? '')
        if (parsed.ok) present.set(parsed.key, (present.get(parsed.key) ?? new Set<DatasetName>()).add(name))
      }
    }
  }
  const excludedKeys = new Map<string, string>()
  for (const row of run.rows('sku-exclusions')) {
    const parsed = parseSku(row.values.sku)
    if (parsed.ok) excludedKeys.set(parsed.key, parsed.sku)
  }
  // The rules live in ONE pure helper, shared with the reconciliation pack (lib/first-load/sku-renames.ts).
  const plan = planSkuRenames(run.rows('sku-renames'), present, { excluded: excludedKeys })
  for (const refusal of plan.refusals) run.add('sku-renames', refusal.line, refusal.label, 'REJECTED', refusal.code, refusal.reason)
  const accepted = plan.accepted
  if (accepted.size === 0) return
  const counts = new Map<SkuRenameItem, Map<DatasetName, number>>()
  const datasets = { ...run.input.datasets }
  for (const [name, columns] of RENAMED_COLUMNS) {
    const dataset = datasets[name]
    if (!dataset) continue
    datasets[name] = {
      ...dataset,
      rows: dataset.rows.map((row) => {
        let values = row.values
        for (const column of columns) {
          const parsed = parseSku(values[column] ?? '')
          const item = parsed.ok ? accepted.get(parsed.key) : undefined
          if (!item) continue
          if (values === row.values) values = { ...row.values }
          values[column] = item.to
          const perDataset = counts.get(item) ?? new Map<DatasetName, number>()
          perDataset.set(name, (perDataset.get(name) ?? 0) + 1)
          counts.set(item, perDataset)
        }
        return values === row.values ? row : { ...row, values }
      }),
    }
  }
  run.input = { ...run.input, datasets }
  run.acceptedRenames = [...accepted.values()].map((item) => ({ from: item.from, to: item.to }))
  for (const item of accepted.values()) {
    const perDataset = counts.get(item) ?? new Map<DatasetName, number>()
    const where = [...perDataset.entries()].map(([name, n]) => `${n} cell(s) in ${name}`).join(', ')
    run.add('sku-renames', item.row.line, item.from, 'EMITTED', 'SKU_RENAMED', `${item.from} is loaded as ${item.to}: ${where}`)
    run.find('INFO', 'SKU_RENAMED', `${item.from} -> ${item.to} (${item.row.values.reason}): ${where}`, 'sku-renames', [item.from])
    if (run.has('products') && !perDataset.has('products')) run.find('WARNING', 'SKU_RENAME_UNUSED', `the rename ${item.from} -> ${item.to} changed no product row (the SKU is not in the products dataset); it only renamed ${where}`, 'sku-renames', [item.from])
  }
}

// ---------------------------------------------------------------------------
// Exclusions and existing IMS SKUs
// ---------------------------------------------------------------------------

function loadExclusions(run: Run): void {
  const groups = new Map<string, Array<{ row: CanonRow; sku: string; reason: string }>>()
  for (const row of run.rows('sku-exclusions')) {
    const sku = parseSku(row.values.sku)
    if (!sku.ok) {
      run.add('sku-exclusions', row.line, row.values.sku, 'REJECTED', 'BAD_SKU', sku.reason)
      continue
    }
    if (row.values.reason === '') {
      run.add('sku-exclusions', row.line, sku.sku, 'REJECTED', 'MISSING_REASON', 'an exclusion needs a written reason: it is the owner-accepted record of why this SKU is not loaded')
      continue
    }
    groups.set(sku.key, [...(groups.get(sku.key) ?? []), { row, sku: sku.sku, reason: row.values.reason }])
  }
  for (const [key, list] of [...groups.entries()]) {
    if (new Set(list.map((entry) => entry.reason)).size > 1 || new Set(list.map((entry) => entry.sku)).size > 1) {
      for (const entry of list) run.add('sku-exclusions', entry.row.line, entry.sku, 'REJECTED', 'CONFLICTING_EXCLUSION', 'the same SKU is listed with different reasons or different letter case')
      continue
    }
    run.exclusions.set(key, { sku: list[0].sku, reason: list[0].reason })
    run.add('sku-exclusions', list[0].row.line, list[0].sku, 'EMITTED', 'EXCLUSION_REGISTERED', 'registered on the accepted exclusion list')
    for (const extra of list.slice(1)) run.add('sku-exclusions', extra.row.line, extra.sku, 'EXCLUDED', 'DUPLICATE_EXCLUSION', 'exact duplicate of another exclusion row')
  }
}

/**
 * lifecycle-confirmations is OBSOLETE (owner ruling 2026-11-21: "Use Woo's status as gospel"): the lifecycle of every product the first load can see a WooCommerce status for is taken from
 * WooCommerce, so nothing is left to confirm. The dataset stays parseable so an existing manifest still loads; every row is an INFO no-op, never an error.
 */
function loadLifecycleConfirmations(run: Run): void {
  if (!run.has('lifecycle-confirmations')) return
  const rows = run.rows('lifecycle-confirmations')
  for (const row of rows) {
    run.add('lifecycle-confirmations', row.line, row.values.sku, 'EXCLUDED', 'LIFECYCLE_CONFIRMATION_NOT_NEEDED', 'no-op: the lifecycle is now taken from WooCommerce, so no confirmation is needed')
  }
  if (rows.length > 0) run.find('INFO', 'LIFECYCLE_CONFIRMATIONS_NOT_NEEDED', `${rows.length} row(s) on lifecycle-confirmations were ignored: the lifecycle is now taken from WooCommerce (owner ruling 2026-11-21), so a confirmation changes nothing`, 'lifecycle-confirmations')
}

/**
 * OWNER RULING 2026-11-21, "Use Woo's status as gospel". The WooCommerce status decides the IMS lifecycle wherever the first load can see one: a Woo private, draft or pending status is DRAFT;
 * publish is ACTIVE, except that a Qoblex EOL (Inactive) stays EOL, because EOL still pushes publish and so nothing would flip. This overrides the Qoblex State, including Archived.
 * COMPONENT is never taken from a shop status, as in the shop import (lib/products/lifecycle.ts).
 * `qoblex` is the lifecycle derived from the Qoblex row; `woo` is the mapped Woo status (ACTIVE = publish, DRAFT = anything else that is mapped).
 */
function lifecycleFromWooStatus(qoblex: string, woo: 'ACTIVE' | 'DRAFT'): string {
  if (qoblex === 'COMPONENT') return 'COMPONENT'
  if (woo === 'DRAFT') return 'DRAFT'
  return qoblex === 'EOL' ? 'EOL' : 'ACTIVE'
}

/** Applies the Woo-derived lifecycle to one catalogue entry and records it when it differs from the Qoblex one. */
function takeLifecycleFromWoo(run: Run, entry: CatEntry, kind: string, wooStatus: string, woo: 'ACTIVE' | 'DRAFT'): void {
  const result = lifecycleFromWooStatus(entry.lifecycle, woo)
  if (result === entry.lifecycle) return
  run.lifecycleFromWoo.push({ key: entry.key, sku: entry.sku, kind, qoblex: entry.lifecycle, wooStatus, result })
  entry.lifecycle = result
  entry.cells.lifecycleStatus = result
}

const wooLifecycleOf = (status: string): 'ACTIVE' | 'DRAFT' | undefined => (Object.prototype.hasOwnProperty.call(VARIANT_PARENT_STATUS_LIFECYCLE, status) ? VARIANT_PARENT_STATUS_LIFECYCLE[status] : undefined)

/**
 * The WooCommerce own status per SKU key from ONE dataset, or the SKUs whose rows disagree. A SKU repeated with the same status is the same fact twice; a SKU repeated with two
 * different statuses cannot be decided (the old behaviour, last row wins, would silently pick one), so it is reported and no status is taken for it. A blank status is no statement.
 */
function statusBySku(run: Run, dataset: DatasetName): { status: Map<string, string>; conflicts: Array<{ key: string; text: string }> } {
  const seen = new Map<string, { sku: string; statuses: Set<string> }>()
  for (const row of run.rows(dataset)) {
    const sku = parseSku(row.values.sku)
    if (!sku.ok) continue
    const entry = seen.get(sku.key) ?? { sku: sku.sku, statuses: new Set<string>() }
    entry.statuses.add((row.values.status ?? '').trim().toLowerCase())
    seen.set(sku.key, entry)
  }
  const status = new Map<string, string>()
  const conflicts: Array<{ key: string; text: string }> = []
  for (const [key, { sku, statuses }] of [...seen.entries()].sort((a, b) => cmp(a[0], b[0]))) {
    const stated = [...statuses].filter((st) => st !== '').sort(cmp)
    if (stated.length > 1) conflicts.push({ key, text: `${sku}: ${stated.join(' / ')}` })
    else status.set(key, stated[0] ?? '')
  }
  return { status, conflicts }
}

/** The woo-product-status dataset: refused unless bound to the verified snapshot; every row reported either way. Returns the per-SKU status (empty when refused). */
function loadProductStatus(run: Run): ReturnType<typeof statusBySku> {
  const none: ReturnType<typeof statusBySku> = { status: new Map<string, string>(), conflicts: [] }
  if (!run.has('woo-product-status')) return none
  const dataset = run.input.datasets['woo-product-status']!
  const rows = run.rows('woo-product-status')
  const binding = run.input.productStatusBinding
  const problems: string[] = []
  if (binding === undefined) problems.push('no proof was given that this dataset comes from a verified WooCommerce snapshot (the run manifest must name wooSnapshot)')
  else if (!binding.verified) problems.push(...binding.problems)
  else if (dataset.parts.length !== 1 || dataset.parts[0].sha256 !== binding.csvSha256) problems.push('the woo-product-status bytes read are not the bytes that were verified against the snapshot')
  run.productStatusSummary = { supplied: true, bound: false, rowsRead: rows.length, productsMatched: 0 }
  if (problems.length > 0) {
    for (const row of rows) run.add('woo-product-status', row.line, row.values.sku, 'EXCLUDED', 'NOT_BOUND_TO_SNAPSHOT', 'the dataset is not bound to a verified WooCommerce snapshot, so no lifecycle is taken from it')
    run.find('ERROR', 'PRODUCT_STATUS_NOT_BOUND', `the woo-product-status dataset was REFUSED: it is not bound to a verified WooCommerce snapshot, so no lifecycle was taken from it. Problems: ${boundProblems(problems).join('; ')}. Re-run first-load:woo-snapshot (or --verify it) and name its snapshot, provenance and the expected store origin in the manifest as wooSnapshot.`, 'woo-product-status')
    return none
  }
  run.productStatusSummary.bound = true
  if (!run.has('products')) {
    for (const row of rows) run.add('woo-product-status', row.line, row.values.sku, 'EXCLUDED', 'NO_CATALOGUE', 'the Qoblex products dataset was not supplied, so there is no product to take a lifecycle for')
    run.find('ERROR', 'PRODUCT_STATUS_NEEDS_CATALOGUE', 'the woo-product-status dataset was supplied but the Qoblex products dataset was not: no lifecycle can be taken', 'woo-product-status')
    return none
  }
  for (const row of rows) {
    const sku = parseSku(row.values.sku)
    if (!sku.ok) run.add('woo-product-status', row.line, row.values.sku, 'REJECTED', 'BAD_SKU', sku.reason)
    else run.add('woo-product-status', row.line, sku.sku, 'EMITTED', 'WOO_STATUS_ROW', 'the WooCommerce own status of this product, from the verified snapshot')
  }
  return statusBySku(run, 'woo-product-status')
}

/**
 * Right after the catalogue is read (so the transfer, stock and purchase-order checks all see the final lifecycle): a simple, KIT or BOM product (not a variation) takes its lifecycle from
 * its OWN WooCommerce status: the woo-product-status dataset (read by the snapshot, bound to it) and, when a status column is supplied, woo-products (a hand-made export; the bound
 * snapshot wins where both name a SKU). Variations and VARIABLE parents were handled by the variant-parents join. A product that WooCommerce does not hold (in neither dataset) keeps the
 * Qoblex lifecycle and is listed as LIFECYCLE_NOT_FROM_WOO. A SKU whose rows disagree on the status inside one dataset is refused (LIFECYCLE_WOO_STATUS_CONFLICT, blocking) and takes none.
 * Then every change is reported: one INFO per SKU (LIFECYCLE_TAKEN_FROM_WOO) and a count. A mismatch is never a blocker or a warning.
 */
function applyLifecycleFromWoo(run: Run): void {
  const fromSnapshot = loadProductStatus(run)
  const fromExport = run.has('woo-products') ? statusBySku(run, 'woo-products') : { status: new Map<string, string>(), conflicts: [] }
  // Decide the conflicts AFTER the sources are merged: a woo-products conflict does not matter for a SKU the bound snapshot states (the snapshot's status stands). What is left is
  // an ERROR for a catalogue simple/KIT/BOM product that therefore gets no status, and only a WARNING for a SKU that is no such product (nothing would have used it).
  const conflicts = [...fromSnapshot.conflicts.map((c) => ({ key: c.key, text: `${c.text} (woo-product-status)` })), ...fromExport.conflicts.filter((c) => !fromSnapshot.status.has(c.key)).map((c) => ({ key: c.key, text: `${c.text} (woo-products)` }))]
  // ONE predicate (#1119 R2 MED-1): the products the loop below gives their own WooCommerce status, NON_INVENTORY included, are exactly the ones a conflict blocks.
  const usesStatus = (key: string): boolean => {
    const e = run.cat.get(key)
    return e !== undefined && takesOwnWooStatus(e)
  }
  const blocking = conflicts.filter((c) => usesStatus(c.key))
  const harmless = conflicts.filter((c) => !usesStatus(c.key))
  const list = (rows: typeof conflicts) => `${rows.slice(0, 20).map((c) => c.text).join('; ')}${rows.length > 20 ? `; ... and ${rows.length - 20} more` : ''}`
  // The wording says which source left the SKU undecided (#1119 R2 (e)): with no bound snapshot there is no snapshot status to fall back on.
  const snapshotNote = run.productStatusSummary.bound ? 'and the bound snapshot does not state one' : run.productStatusSummary.supplied ? 'and the woo-product-status dataset was refused (not bound), so no snapshot status can decide it' : 'and no woo-product-status snapshot was supplied to decide it'
  if (blocking.length > 0) run.find('ERROR', 'LIFECYCLE_WOO_STATUS_CONFLICT', `${blocking.length} product(s) appear more than once with different WooCommerce statuses ${snapshotNote}, so their lifecycle cannot be decided and none is taken from WooCommerce for them (fix the source rows): ${list(blocking)}`, undefined, blocking.map((c) => c.text.split(':')[0]))
  if (harmless.length > 0) run.find('WARNING', 'LIFECYCLE_WOO_STATUS_CONFLICT_UNUSED', `${harmless.length} SKU(s) appear more than once with different WooCommerce statuses, but none is a simple, KIT, BOM or NON_INVENTORY product of the catalogue (the products that take their own WooCommerce status), so no lifecycle depends on them: ${list(harmless)}`, undefined, harmless.map((c) => c.text.split(':')[0]))
  const conflicted = new Set<string>(conflicts.map((c) => c.key))
  const wooStatus = new Map<string, string>()
  const stated = (map: Map<string, string>) => [...map.values()].some((status) => status !== '')
  // A woo-products export with no status in any row has no status column: it states nothing (and is not listed as unusable).
  for (const [key, status] of fromExport.status) if (status !== '' || stated(fromExport.status)) wooStatus.set(key, status)
  // The bound snapshot is authoritative over a hand-made export.
  for (const [key, status] of fromSnapshot.status) wooStatus.set(key, status)
  if (run.has('products')) {
    const unusable: Record<'woo-product-status' | 'woo-products', string[]> = { 'woo-product-status': [], 'woo-products': [] }
    const absent: string[] = []
    let matched = 0
    for (const entry of run.cat.values()) {
      if (!takesOwnWooStatus(entry)) continue
      if (conflicted.has(entry.key)) continue
      const status = wooStatus.get(entry.key)
      if (status === undefined) {
        absent.push(entry.sku)
        continue
      }
      if (fromSnapshot.status.has(entry.key)) matched++
      const mapped = wooLifecycleOf(status)
      // Attributed to the dataset the status was taken from (#1119 R2 (b)): the bound snapshot wins where both name the SKU.
      if (mapped === undefined) { unusable[fromSnapshot.status.has(entry.key) ? 'woo-product-status' : 'woo-products'].push(`${entry.sku}: ${entry.lifecycle}${status === '' ? ', no WooCommerce status' : `, unmapped WooCommerce status ${JSON.stringify(status)}`}`); continue }
      takeLifecycleFromWoo(run, entry, entry.type, status, mapped)
    }
    run.productStatusSummary.productsMatched = matched
    // No row states a status at all: the column is simply not in the file (woo-products need not carry it), so nothing is listed.
    if (stated(fromExport.status) || stated(fromSnapshot.status)) {
      for (const dataset of ['woo-product-status', 'woo-products'] as const) {
        const list = unusable[dataset]
        if (list.length > 0) run.find('WARNING', 'LIFECYCLE_WOO_STATUS_UNUSABLE', `${list.length} product(s) are in ${dataset} but their row carries no usable status (blank or not publish/draft/pending/private), so their lifecycle stays the Qoblex one and cannot be checked against WooCommerce: add the status, or check each by hand`, dataset, list)
      }
    }
    // A simple, KIT, BOM or NON_INVENTORY product that WooCommerce does not hold keeps its Qoblex lifecycle, which a later IMS to WooCommerce push may turn into a WooCommerce status (DRAFT writes draft; ACTIVE and EOL write publish).
    // With the snapshot's woo-product-status that is only a product genuinely absent from WooCommerce; without any status source it is every one of them.
    if (absent.length > 0) {
      // #1119 R2 (a): a woo-product-status dataset that was supplied but refused is not "not supplied".
      const sourceNote = run.productStatusSummary.bound || stated(fromExport.status)
        ? 'WooCommerce has no product with that SKU (it is absent from the woo-product-status snapshot and from woo-products)'
        : run.productStatusSummary.supplied
          ? 'the woo-product-status dataset was supplied but REFUSED (PRODUCT_STATUS_NOT_BOUND: not bound to a verified WooCommerce snapshot), so no WooCommerce status was taken from it'
          : 'no WooCommerce status was supplied (supply woo-product-status from the WooCommerce snapshot: first-load:woo-snapshot writes it)'
      run.find('WARNING', 'LIFECYCLE_NOT_FROM_WOO', `${absent.length} simple, KIT, BOM or NON_INVENTORY product(s) keep the lifecycle derived from the Qoblex State: ${sourceNote}. A later IMS to WooCommerce push may create or change their WooCommerce status (DRAFT writes draft; ACTIVE and EOL write publish; private and pending are unpublished and are also written back as draft)`, 'products', absent)
    }
  }
  const changed = run.lifecycleFromWoo
  for (const c of [...changed].sort((a, b) => cmp(a.key, b.key))) {
    run.find('INFO', 'LIFECYCLE_TAKEN_FROM_WOO', `${c.sku} (${c.kind}): Qoblex state gives ${c.qoblex}, WooCommerce status is ${c.wooStatus}, lifecycle loaded is ${c.result}`, 'products', [c.sku])
  }
  if (changed.length > 0) {
    const tally = new Map<string, number>()
    for (const c of changed) tally.set(`${c.qoblex} -> ${c.result}`, (tally.get(`${c.qoblex} -> ${c.result}`) ?? 0) + 1)
    run.find('INFO', 'LIFECYCLE_TAKEN_FROM_WOO_COUNT', `${changed.length} product(s) and variation(s) take their lifecycle from WooCommerce instead of the Qoblex state (${[...tally.entries()].sort((a, b) => cmp(a[0], b[0])).map(([k, n]) => `${k}: ${n}`).join(', ')}); each is listed as LIFECYCLE_TAKEN_FROM_WOO`, 'products')
  }
}

/** A catalogue product that takes its lifecycle from its OWN WooCommerce product status: every product that is not a VARIABLE parent and not a variation (SIMPLE, KIT, BOM and NON_INVENTORY). */
function takesOwnWooStatus(entry: CatEntry): boolean {
  return entry.type !== 'VARIABLE' && entry.type !== 'VARIANT' && entry.parentSku === ''
}

const DECISION_LABELS = Object.keys(LIFECYCLE_DECISION_STATUSES) as LifecycleDecisionLabel[]

/**
 * OWNER DECISIONS (lifecycle-decisions): the owner's filled lifecycle review sheet. HIGHEST precedence: it runs after the Qoblex lifecycle and after every
 * WooCommerce-derived one (variant-parents and woo-product-status), so a decided SKU loads with the decided lifecycle whatever those said, and every later check
 * (transfers, purchase orders) sees it. Bound to ONE sheet generation (LifecycleDecisionsBinding): an unbound dataset is refused whole.
 *
 * THE REVIEW SET IS RECOMPUTED FROM THIS RUN (#1122 R1 MED-1). A fresher Qoblex export or WooCommerce snapshot can hold products that became draft or Archived
 * after the sheet was generated: the run recomputes the review set from its own inputs (Qoblex Archived, a WooCommerce status or parent status that is not
 * publish, with the same model the sheet is built with) plus the sheet's WMS-discontinued rows (the WMS is not read again), and every member that is not on
 * the sheet and has no decision row is the ERROR LIFECYCLE_REVIEW_SET_CHANGED (a WARNING in a dry run): generate the sheet again, or add a decision row for
 * it. A run that cannot recompute it (no verified snapshot) is LIFECYCLE_REVIEW_SET_UNCHECKED, an ERROR in a real prepare.
 *
 * Every row is reported. Refused (REJECTED, blocking): a bad SKU, a SKU that is neither a row of the review sheet nor in this run's review set (UNKNOWN_SKU:
 * decisions are keyed by the IMS SKU exactly as the sheet shows it), a SKU listed twice (every row of it), a status that is not one of the five labels, a SKU
 * this run does not load, and Archived for a SKU holding stock unless the override reason is filled (then applied and reported, WARNING
 * ARCHIVED_WITH_STOCK_OVERRIDE). Stock is held when ANY single figure is above zero or was not read: one Qoblex warehouse at generation or in this run's
 * stock-lots (never the sum, MED-2), the WooCommerce figure at generation and in this run's snapshot (taken for EVERY product IMS loads, by IMS SKU, also one that
 * has left the review set since: #1123 R1 MED-1), the WMS figure at generation (the WMS is not read again;
 * the report names the figures that are older than this run). A VARIABLE parent (MED-3) is refused Archived while any of its variations loads with another
 * lifecycle (VARIATION_NOT_ARCHIVED, no override), and its variations' stock counts as its own. A review-set SKU with no decision (no row, or a blank status)
 * blocks the run (ERROR LIFECYCLE_DECISION_MISSING); a dry run reports it as a WARNING.
 */
function applyLifecycleDecisions(run: Run): void {
  const binding = run.input.lifecycleDecisionsBinding
  const supplied = run.has('lifecycle-decisions')
  if (!supplied && binding === undefined) return
  const rows = run.rows('lifecycle-decisions')
  const problems: string[] = []
  if (binding === undefined) problems.push('the manifest does not name lifecycleReview.generation (the record of the review sheet the decisions were made on)')
  else if (!binding.verified) problems.push(...binding.problems)
  else if (supplied) {
    const dataset = run.input.datasets['lifecycle-decisions']!
    if (dataset.parts.length !== 1 || binding.fileSha256 === null || dataset.parts[0].sha256 !== binding.fileSha256) problems.push('the lifecycle-decisions bytes read are not the bytes that were bound to the review sheet')
  }
  if (binding === undefined || !binding.verified || problems.length > 0) {
    for (const row of rows) run.add('lifecycle-decisions', row.line, row.values.sku, 'EXCLUDED', 'NOT_BOUND_TO_REVIEW', 'the decisions are not bound to a verified lifecycle review sheet, so no lifecycle is taken from them')
    run.find('ERROR', 'LIFECYCLE_DECISIONS_NOT_BOUND', `the owner lifecycle decisions were REFUSED: ${boundProblems(problems).join('; ')}. Generate the sheet with first-load:lifecycle-review, have it filled, and name its generation record in the manifest as lifecycleReview.generation.`, 'lifecycle-decisions')
    return
  }
  const dry = run.input.dryRun === true
  const generation = binding.generation
  const review = new Map(generation.review.map((entry) => [entry.sku, entry]))
  // The sheet was generated from these inputs: a run on different ones is not refused (a fresher export is normal), but it is never silent.
  const partsOf = (name: DatasetName) => (run.input.datasets[name]?.parts ?? []).map((part) => part.sha256)
  const same = (a: readonly string[], b: readonly string[]) => a.length === b.length && a.every((x, i) => x === b[i])
  const changed: string[] = []
  const stale: string[] = []
  if (!same(partsOf('products'), generation.inputs.products)) changed.push('the products file(s)')
  if (!same(partsOf('stock-lots'), generation.inputs.stockLots)) { changed.push('the stock-lots file(s)'); stale.push('the Qoblex stock at generation (this run\'s Qoblex stock is checked as well)') }
  const statusBinding = run.input.productStatusBinding
  const snapshotChanged = statusBinding?.verified !== true || statusBinding.snapshotPayloadSha256 !== generation.inputs.snapshotPayloadSha256
  if (snapshotChanged) { changed.push('the WooCommerce snapshot'); stale.push('the WooCommerce stock at generation (this run\'s snapshot figure is checked as well, where it can be read)') }
  if (generation.inputs.wms.read) stale.push('the WMS physical stock (read when the sheet was generated; this run does not read the WMS)')
  if (changed.length > 0) run.find('WARNING', 'LIFECYCLE_REVIEW_INPUTS_CHANGED', `the review sheet ${binding.sheetId} was generated from other inputs than this run reads (${changed.join(', ')}). Stale figures an Archived decision is checked against: ${stale.join('; ')}. This run's review set is recomputed from its own inputs (LIFECYCLE_REVIEW_SET_CHANGED lists any product the sheet lacks)`, 'lifecycle-decisions')

  // ---- the review set of THIS run (MED-1) ----
  const recomputed = currentReviewSet(run, generation)
  const current = recomputed?.set ?? null
  /** This run's WooCommerce stock figure for a SKU IMS loads, from EVERY model row (#1123 R1 MED-1), not only the review set's: a product that left the review set (published since) still has its stock checked. Undefined: no verified snapshot, or IMS does not load the SKU. */
  const wooNowOf = (sku: string): StockFigure | undefined => recomputed?.wooNow.get(sku)
  if (current === null) {
    run.find(dry ? 'WARNING' : 'ERROR', 'LIFECYCLE_REVIEW_SET_UNCHECKED', `the review set of this run cannot be recomputed (it needs the verified WooCommerce snapshot and the products dataset), so products that became draft or Archived after the review sheet ${binding.sheetId} was generated cannot be found${dry ? ': a real prepare is BLOCKED by this' : ', so the real prepare is blocked'}`, 'lifecycle-decisions')
  }
  const known = (sku: string): boolean => review.has(sku) || (current?.has(sku) ?? false)

  // The Qoblex stock THIS run reads (stock-lots, after renames), PER WAREHOUSE: a fresher export than the sheet's can only add a reason to refuse an Archived decision.
  const stockNow = new Map<string, Map<string, Dec>>()
  for (const row of run.rows('stock-lots')) {
    const sku = parseSku(row.values.sku ?? '')
    const qty = parseDecimal(row.values.qty ?? '', 'qty', NUMERIC_LIMITS.stockQty, { allowNegative: true })
    if (!sku.ok || !qty.ok) continue
    const code = (row.values.warehouseCode ?? '').trim().toUpperCase()
    const per = stockNow.get(sku.key) ?? new Map<string, Dec>()
    per.set(code, (per.get(code) ?? new D(0)).add(qty.value))
    stockNow.set(sku.key, per)
  }
  const positiveNow = (key: string): string[] => [...(stockNow.get(key)?.entries() ?? [])].filter(([, qty]) => qty.gt(0)).map(([code, qty]) => `${code} ${fmt(qty)}`).sort()

  /** Every reason an Archived decision for this SKU needs an override: each figure above zero, or not read, named with how old it is. */
  const holdings = (sku: string, prefix: string, at: { qoblexByWarehouse: Record<string, string>; wooStock: StockFigure; wmsStock: StockFigure } | undefined, wooNow: StockFigure | undefined): string[] => {
    const out: string[] = []
    const qAt = at === undefined ? [] : warehousesBlockArchive(at.qoblexByWarehouse)
    if (qAt.length > 0) out.push(`${prefix}Qoblex stock at generation ${qAt.join(', ')}`)
    const qNow = positiveNow(skuKey(sku))
    if (qNow.length > 0) out.push(`${prefix}Qoblex stock in this run ${qNow.join(', ')}`)
    if (at !== undefined && figureBlocksArchive(at.wooStock)) out.push(`${prefix}WooCommerce stock at generation ${describeFigure(at.wooStock)}${snapshotChanged ? ' (stale: this run reads another snapshot)' : ''}`)
    if ((at === undefined || snapshotChanged) && wooNow !== undefined && figureBlocksArchive(wooNow)) out.push(`${prefix}WooCommerce stock in this run ${describeFigure(wooNow)}`)
    if (at === undefined && wooNow === undefined) out.push(`${prefix}WooCommerce stock not read`)
    const wms: StockFigure = at?.wmsStock ?? { kind: 'unknown' }
    if (figureBlocksArchive(wms)) out.push(`${prefix}WMS physical stock at generation ${describeFigure(wms)}${at === undefined ? ' (not on the review sheet)' : ''}`)
    return out
  }

  const bySku = new Map<string, CanonRow[]>()
  for (const row of rows) {
    const sku = parseSku(row.values.sku)
    if (!sku.ok) { run.add('lifecycle-decisions', row.line, row.values.sku, 'REJECTED', 'BAD_SKU', sku.reason); continue }
    if (!known(sku.sku)) {
      run.add('lifecycle-decisions', row.line, sku.sku, 'REJECTED', 'UNKNOWN_SKU', `${sku.sku} is not a row of the review sheet ${binding.sheetId}, nor in this run's review set (a decision is keyed by the IMS SKU exactly as the sheet shows it; a row added for any other product is never applied)`)
      continue
    }
    bySku.set(sku.sku, [...(bySku.get(sku.sku) ?? []), row])
  }
  const settled = new Set<string>()
  const valid: Array<{ sku: string; key: string; row: CanonRow; decided: LifecycleDecisionLabel; lifecycle: string; reason: string; entry: CatEntry }> = []
  for (const [sku, list] of [...bySku.entries()].sort((a, b) => cmp(a[0], b[0]))) {
    settled.add(sku)
    if (list.length > 1) {
      for (const row of list) run.add('lifecycle-decisions', row.line, sku, 'REJECTED', 'DUPLICATE_DECISION', `${sku} has ${list.length} decision rows; which one is meant cannot be decided`)
      continue
    }
    const row = list[0]
    const label = (row.values.status ?? '').trim()
    const reason = (row.values.reason ?? '').trim()
    if (label === '') {
      settled.delete(sku)
      run.add('lifecycle-decisions', row.line, sku, 'EXCLUDED', 'UNDECIDED', 'the New IMS status is blank: no decision yet')
      continue
    }
    const decided = DECISION_LABELS.find((l) => l.toLowerCase() === label.toLowerCase())
    if (decided === undefined) {
      run.add('lifecycle-decisions', row.line, sku, 'REJECTED', 'BAD_STATUS', `status ${JSON.stringify(label.slice(0, 60))} is not one of ${DECISION_LABELS.join(', ')}`)
      continue
    }
    const key = skuKey(sku)
    if (run.exclusions.has(key)) { run.add('lifecycle-decisions', row.line, sku, 'EXCLUDED', 'SKU_EXCLUDED', `${sku} is on sku-exclusions, so it is not loaded and the decision changes nothing`); continue }
    const entry = run.cat.get(key)
    if (entry === undefined || entry.sku !== sku) {
      run.add('lifecycle-decisions', row.line, sku, 'REJECTED', 'PRODUCT_NOT_LOADED', `${sku} is not in this run's catalogue (its product row was refused, it is not in the products dataset, or it loads under another letter case), so the decision cannot be applied`)
      continue
    }
    valid.push({ sku, key, row, decided, lifecycle: LIFECYCLE_DECISION_STATUSES[decided], reason, entry })
  }
  let applied = 0
  const apply = (d: (typeof valid)[number]): void => {
    const before = d.entry.lifecycle
    d.entry.lifecycle = d.lifecycle
    d.entry.cells.lifecycleStatus = d.lifecycle
    run.decidedKeys.add(d.key)
    applied++
    run.add('lifecycle-decisions', d.row.line, d.sku, 'EMITTED', 'LIFECYCLE_DECIDED', `${d.decided}: loaded as ${d.lifecycle}`)
    run.find('INFO', 'LIFECYCLE_FROM_DECISION', `${d.sku}: owner decision ${d.decided}, loaded as ${d.lifecycle} (the first load would otherwise set ${before})${d.reason === '' ? '' : `; reason: ${d.reason}`}`, 'lifecycle-decisions', [d.sku])
  }
  const archive = (d: (typeof valid)[number], holds: string[]): void => {
    if (holds.length > 0 && d.reason === '') {
      run.add('lifecycle-decisions', d.row.line, d.sku, 'REJECTED', 'ARCHIVED_WITH_STOCK', `Archived is refused: ${holds.join(', ')} (a figure that was not read cannot prove there is no stock). Fill the Override reason to archive it anyway`)
      return
    }
    if (holds.length > 0) run.find('WARNING', 'ARCHIVED_WITH_STOCK_OVERRIDE', `${d.sku} is archived although ${holds.join(', ')}; override reason: ${d.reason}`, 'lifecycle-decisions', [d.sku])
    apply(d)
  }
  // Every decision but Archived on a VARIABLE parent first: the parent's check needs the lifecycle each variation finally loads with.
  const parentArchives = valid.filter((d) => d.lifecycle === 'ARCHIVED' && d.entry.type === 'VARIABLE')
  for (const d of valid) {
    if (parentArchives.includes(d)) continue
    if (d.lifecycle === 'ARCHIVED') archive(d, holdings(d.sku, '', review.get(d.sku), wooNowOf(d.sku)))
    else apply(d)
  }
  for (const d of parentArchives) {
    const children = [...run.cat.values()].filter((e) => e.parentSku !== '' && skuKey(e.parentSku) === d.key).sort((a, b) => cmp(a.sku, b.sku))
    const notArchived = children.filter((c) => c.lifecycle !== 'ARCHIVED')
    if (notArchived.length > 0) {
      run.add('lifecycle-decisions', d.row.line, d.sku, 'REJECTED', 'VARIATION_NOT_ARCHIVED', `Archived is refused for the VARIABLE parent ${d.sku}: its variation(s) ${notArchived.slice(0, 20).map((c) => `${c.sku} (${c.lifecycle})`).join(', ')}${notArchived.length > 20 ? ` and ${notArchived.length - 20} more` : ''} would still load with another lifecycle. Decide every variation Archived first (an override reason does not lift this)`)
      continue
    }
    const at = review.get(d.sku)
    const holds = holdings(d.sku, '', at, wooNowOf(d.sku))
    for (const child of children) {
      const childAt = at?.variations?.find((v) => v.sku === child.sku) ?? review.get(child.sku)
      holds.push(...holdings(child.sku, `variation ${child.sku}: `, childAt, wooNowOf(child.sku)))
    }
    archive(d, holds)
  }
  if (applied > 0) run.find('INFO', 'LIFECYCLE_FROM_DECISION_COUNT', `${applied} product(s) take their lifecycle from the owner's review sheet ${binding.sheetId}; each is listed as LIFECYCLE_FROM_DECISION`, 'lifecycle-decisions')
  const missing = generation.review.filter((entry) => !settled.has(entry.sku) && !run.exclusions.has(skuKey(entry.sku))).map((entry) => entry.sku)
  if (missing.length > 0) {
    run.find(dry ? 'WARNING' : 'ERROR', 'LIFECYCLE_DECISION_MISSING', `${missing.length} product(s) of the review sheet ${binding.sheetId} have no decision (the New IMS status is blank or the row is missing)${dry ? ': a real prepare is BLOCKED until each is decided' : ', so the real prepare is blocked until each is decided'}`, 'lifecycle-decisions', missing)
  }
  const added = [...(current?.entries() ?? [])].filter(([sku]) => !review.has(sku) && !settled.has(sku) && !run.exclusions.has(skuKey(sku))).sort((a, b) => cmp(a[0], b[0]))
  if (added.length > 0) {
    const list = `${added.slice(0, 20).map(([sku, e]) => `${sku} (${e.reasons.join('; ')})`).join(', ')}${added.length > 20 ? ` and ${added.length - 20} more` : ''}`
    run.find(dry ? 'WARNING' : 'ERROR', 'LIFECYCLE_REVIEW_SET_CHANGED', `${added.length} product(s) are in the review set of THIS run's inputs but not on the review sheet ${binding.sheetId}, and have no decision: ${list}. They became draft or Archived (or appeared) after the sheet was generated: generate the sheet again and have it filled, or add a decision row for each to the decisions file${dry ? '. A real prepare is BLOCKED until then' : ''}`, 'lifecycle-decisions', added.map(([sku]) => sku))
  }
}

/**
 * The review set of THIS run's inputs (MED-1), by the same model the sheet is built with (lib/first-load/lifecycle-review/model.ts): every product IMS loads
 * that is Archived in Qoblex (the State as the export states it, before the column map) or not publish in WooCommerce (its own status or its parent's), plus the
 * sheet's WMS-discontinued rows (the WMS is not read again). Null when it cannot be computed: no verified snapshot was handed over.
 *
 * `wooNow` is this run's WooCommerce stock figure of EVERY model row IMS loads, by IMS SKU (#1123 R1 MED-1): an Archived decision is checked against it
 * whether or not the product is still in the review set (a product draft with stock 0 at generation and published with stock 10 since has left the set, and
 * its stale 0 must not clear it). A carried WMS-discontinued row takes its figure from there too (L4), never "not read".
 */
function currentReviewSet(run: Run, generation: GenerationBody): { set: Map<string, ReviewEntry>; wooNow: Map<string, StockFigure> } | null {
  const inputs = run.input.lifecycleReviewInputs
  if (inputs === undefined || run.input.productStatusBinding?.verified !== true || !run.has('products')) return null
  // The products and stock-lots cells already carry the renamed SKUs; the model joins WooCommerce on the pre-rename spelling too, so it is given back.
  const fromOf = new Map(run.acceptedRenames.map((r) => [skuKey(r.to), r.from]))
  const qoblexProducts = run.rows('products').map((row) => {
    const cell = row.values.sku ?? ''
    const parsed = parseSku(cell)
    const raw = parsed.ok ? fromOf.get(parsed.key) ?? cell : cell
    const state = parsed.ok ? inputs.qoblexStates.get(skuKey(raw.trim())) ?? '' : ''
    return { sku: raw, name: row.values.name ?? '', type: row.values.type ?? '', state }
  })
  const catalogue: CatalogueEntry[] = [...run.cat.values()].map((e) => ({ sku: e.sku, name: e.name, type: e.type, parentSku: e.parentSku, lifecycle: e.lifecycle, lifecycleSource: 'qoblex' as const }))
  let model
  try {
    model = buildReviewModel({ catalogue, skuRenames: run.acceptedRenames, qoblexProducts, qoblexStock: [], snapshot: inputs.snapshot, wms: null })
  } catch (error) {
    if (error instanceof ReviewModelError) return null
    throw error
  }
  const wooNow = new Map<string, StockFigure>()
  for (const row of model.rows) if (row.imsSku !== null) wooNow.set(row.imsSku, row.wooStock)
  const out = new Map(model.entries.map((e) => [e.sku, e]))
  for (const entry of generation.review) {
    if (!entry.reasons.includes('WMS discontinued')) continue
    if (!run.cat.has(skuKey(entry.sku))) continue
    const mine = out.get(entry.sku)
    out.set(entry.sku, mine === undefined ? { ...entry, wooStock: wooNow.get(entry.sku) ?? { kind: 'unknown' } } : { ...mine, reasons: [...mine.reasons, 'WMS discontinued'] })
  }
  return { set: out, wooNow }
}

/**
 * The owner decisions lists that act at read time (the ingest applied them to the cells): non-stock-skus and sku-name-overrides. Here every row gets its
 * disposition and the lists are checked: a bad or conflicting row is refused (it would otherwise have been applied by the ingest, which only reads the
 * trimmed values), and a decision that matched nothing is a warning.
 */
function loadReadTimeDecisions(run: Run): void {
  const seenSkus = new Map<string, string>()
  for (const row of run.rows('non-stock-skus')) {
    const sku = parseSku(row.values.sku)
    if (!sku.ok) { run.add('non-stock-skus', row.line, row.values.sku, 'REJECTED', 'BAD_SKU', sku.reason); continue }
    if (row.values.reason === '') { run.add('non-stock-skus', row.line, sku.sku, 'REJECTED', 'MISSING_REASON', 'a non-stock decision needs a written reason'); continue }
    if (seenSkus.has(sku.key)) { run.add('non-stock-skus', row.line, sku.sku, 'EXCLUDED', 'DUPLICATE_ROW', 'repeat of an earlier non-stock row'); continue }
    seenSkus.set(sku.key, sku.sku)
    run.nonStockDecisions.set(sku.key, sku.sku)
    run.add('non-stock-skus', row.line, sku.sku, 'EMITTED', 'NON_STOCK_REGISTERED', 'loaded as NON_INVENTORY when the source type is blank, Unknown or non-inventory (a stated stock-bearing type is refused NON_STOCK_DECISION_CONFLICT); stock cells ignored')
  }
  const byName = new Map<string, { sku: string; type: string }>()
  for (const row of run.rows('sku-name-overrides')) {
    const name = row.values.name.trim()
    const sku = parseSku(row.values.sku)
    if (name === '') { run.add('sku-name-overrides', row.line, '(blank)', 'REJECTED', 'MISSING_NAME', 'name is empty'); continue }
    if (!sku.ok) { run.add('sku-name-overrides', row.line, name, 'REJECTED', 'BAD_SKU', sku.reason); continue }
    if (row.values.reason === '') { run.add('sku-name-overrides', row.line, name, 'REJECTED', 'MISSING_REASON', 'a SKU override needs a written reason'); continue }
    if (row.values.type !== '' && row.values.type !== 'KIT' && row.values.type !== 'BOM') { run.add('sku-name-overrides', row.line, name, 'REJECTED', 'BAD_TYPE', `type ${JSON.stringify(row.values.type)} must be KIT or BOM (or blank)`); continue }
    const earlier = byName.get(name)
    if (earlier !== undefined) {
      // First wins (the CLI applies the first row). A repeat with the same SKU and type is a harmless duplicate; another SKU, or the same SKU with another KIT/BOM type
      // (a blank type counts as a type: X,A then X,A,KIT would silently drop the KIT declaration), refuses the run.
      if (earlier.sku !== sku.sku) run.add('sku-name-overrides', row.line, name, 'REJECTED', 'CONFLICTING_SKU_OVERRIDE', `the name is given two different SKUs (${earlier.sku} and ${sku.sku})`)
      else if (earlier.type !== row.values.type) run.add('sku-name-overrides', row.line, name, 'REJECTED', 'CONFLICTING_TYPE_OVERRIDE', `the name is given the same SKU ${sku.sku} with two different types (${earlier.type === '' ? 'blank' : earlier.type} and ${row.values.type === '' ? 'blank' : row.values.type})`)
      else run.add('sku-name-overrides', row.line, name, 'EXCLUDED', 'DUPLICATE_ROW', 'repeat of an earlier override')
      continue
    }
    byName.set(name, { sku: sku.sku, type: row.values.type })
    run.add('sku-name-overrides', row.line, name, 'EMITTED', 'SKU_OVERRIDE_REGISTERED', `fills a blank SKU of the product of that name with ${sku.sku}`)
  }
}

function loadImsSkus(run: Run): void {
  const groups = new Map<string, Array<{ row: CanonRow; sku: string; type: string | null }>>()
  for (const row of run.rows('ims-skus')) {
    const sku = parseSku(row.values.sku)
    if (!sku.ok) {
      run.add('ims-skus', row.line, row.values.sku, 'REJECTED', 'BAD_SKU', sku.reason)
      continue
    }
    const type = row.values.type === '' ? null : row.values.type.toUpperCase()
    if (type !== null && !(PRODUCT_TYPES as readonly string[]).includes(type)) {
      run.add('ims-skus', row.line, sku.sku, 'REJECTED', 'BAD_TYPE', `type ${JSON.stringify(row.values.type)} is not one of ${PRODUCT_TYPES.join(', ')}`)
      continue
    }
    groups.set(sku.key, [...(groups.get(sku.key) ?? []), { row, sku: sku.sku, type }])
  }
  for (const [key, list] of [...groups.entries()]) {
    if (new Set(list.map((e) => `${e.sku}|${e.type}`)).size > 1) {
      for (const entry of list) run.add('ims-skus', entry.row.line, entry.sku, 'REJECTED', 'CONFLICTING_IMS_SKU', 'the same SKU appears with different type or letter case')
      continue
    }
    run.ims.set(key, { sku: list[0].sku, type: list[0].type })
    run.add('ims-skus', list[0].row.line, list[0].sku, 'EMITTED', 'IMS_SKU_REGISTERED', 'used by the coverage and lookup checks')
    for (const extra of list.slice(1)) run.add('ims-skus', extra.row.line, extra.sku, 'EXCLUDED', 'DUPLICATE_IMS_SKU', 'exact duplicate of another row')
  }
}

// ---------------------------------------------------------------------------
// Catalogue
// ---------------------------------------------------------------------------

const CATEGORY_MAX = 100 // PRODUCT_CATEGORY_NAME_MAX_LENGTH in lib/products/categories.ts

function validateProductRow(row: CanonRow): { ok: true; entry: CatEntry } | { ok: false; code: string; reason: string; key: string } {
  const v = row.values
  const sku = parseSku(v.sku)
  if (!sku.ok) return { ok: false, code: 'BAD_SKU', reason: sku.reason, key: v.sku }
  const fail = (code: string, reason: string) => ({ ok: false as const, code, reason, key: sku.sku })
  if (v.name === '') return fail('MISSING_NAME', 'name is empty')
  const type = v.type.toUpperCase()
  if (!(PRODUCT_TYPES as readonly string[]).includes(type)) {
    return fail('BAD_TYPE', `type ${JSON.stringify(v.type)} is not one of ${PRODUCT_TYPES.join(', ')} (map the source's own type names in the column map's valueMaps.type)`)
  }
  let parentSku = ''
  if (v.parentSku !== '') {
    const parent = parseSku(v.parentSku, 'parentSku')
    if (!parent.ok) return fail('BAD_PARENT_SKU', parent.reason)
    parentSku = parent.sku
  }
  const cells: Record<string, string> = {}
  for (const column of ['weight', 'widthCm', 'heightCm', 'depthCm'] as const) {
    if (v[column] === '') continue
    const parsed = parseDecimal(v[column], column, column === 'weight' ? NUMERIC_LIMITS.weight : NUMERIC_LIMITS.dimension)
    if (!parsed.ok) return fail('BAD_NUMBER', parsed.reason)
    cells[column] = fmt(parsed.value)
  }
  for (const column of ['salesPriceBase', 'salePriceBase'] as const) {
    if (v[column] === '') continue
    const parsed = parseDecimal(v[column], column, NUMERIC_LIMITS.price)
    if (!parsed.ok) return fail('BAD_NUMBER', parsed.reason)
    cells[column] = fmt(parsed.value)
  }
  for (const column of ['salesPriceTaxInclusive', 'active'] as const) {
    const parsed = parseBool(v[column])
    if (parsed === null) return fail('BAD_BOOLEAN', `${column} ${JSON.stringify(v[column])} is not TRUE/FALSE (the importer would silently read anything else as FALSE)`)
    if (parsed !== '') cells[column] = parsed
  }
  if (v.lifecycleStatus !== '') {
    const status = v.lifecycleStatus.toUpperCase()
    if (!(LIFECYCLE_STATUSES as readonly string[]).includes(status)) return fail('BAD_LIFECYCLE', `lifecycleStatus ${JSON.stringify(v.lifecycleStatus)} is not one of ${LIFECYCLE_STATUSES.join(', ')}`)
    cells.lifecycleStatus = status
  }
  // The importer cleans the name (HTML entities, NFKC, control characters, whitespace runs) BEFORE its length check; this
  // mirrors the part that can be done without lib/products/categories (which imports the database).
  const categoryCleaned = v.category.normalize('NFKC').replace(/\s+/g, ' ').trim()
  if (categoryCleaned.length > CATEGORY_MAX) return fail('CATEGORY_TOO_LONG', `category is longer than ${CATEGORY_MAX} characters once cleaned`)
  for (const column of ['description', 'barcode', 'mpn', 'countryOfOrigin', 'stockUnit', 'imageUrl', 'category'] as const) {
    if (v[column] !== '') cells[column] = v[column]
  }
  // The importer's own derivation: a valid lifecycleStatus wins, otherwise active FALSE means EOL, otherwise ACTIVE.
  const lifecycle = cells.lifecycleStatus ?? (cells.active === 'FALSE' ? 'EOL' : 'ACTIVE')
  return { ok: true, entry: { sku: sku.sku, key: sku.key, name: cleanShopName(v.name), type: type as ProductType, parentSku, cells, lifecycle, ...(row.variantRecipe === true && (type === 'BOM' || type === 'KIT') ? { variantRecipe: true } : {}) } }
}

function loadCatalogue(run: Run): void {
  type Candidate = { row: CanonRow; entry: CatEntry }
  const groups = new Map<string, Candidate[]>()
  for (const row of run.rows('products')) {
    const parsedSku = parseSku(row.values.sku)
    if (parsedSku.ok) run.catAnyParsed.set(parsedSku.key, parsedSku.sku)
    const result = validateProductRow(row)
    if (!result.ok) {
      run.add('products', row.line, result.key, 'REJECTED', result.code, result.reason)
      if (parsedSku.ok) run.catStatus.set(parsedSku.key, 'rejected')
      continue
    }
    groups.set(result.entry.key, [...(groups.get(result.entry.key) ?? []), { row, entry: result.entry }])
  }

  const survivors: Candidate[] = []
  for (const [key, list] of [...groups.entries()]) {
    const signatures = new Set(list.map((c) => JSON.stringify([c.entry.sku, c.entry.name, c.entry.type, c.entry.parentSku, c.entry.cells, c.entry.variantRecipe === true])))
    const distinctSkus = new Set(list.map((c) => c.entry.sku))
    if (distinctSkus.size > 1) {
      for (const c of list) run.add('products', c.row.line, c.entry.sku, 'REJECTED', 'SKU_CASE_COLLISION', `SKUs ${[...distinctSkus].sort(cmp).map((s) => JSON.stringify(s)).join(' and ')} differ only by letter case; the opening-stock, transfer and purchase-order importers cannot tell them apart`)
      run.catStatus.set(key, 'rejected')
      continue
    }
    if (signatures.size > 1) {
      for (const c of list) run.add('products', c.row.line, c.entry.sku, 'REJECTED', 'DUPLICATE_SKU_CONFLICT', `the SKU appears ${list.length} times with different data; which row is right cannot be decided`)
      run.catStatus.set(key, 'rejected')
      continue
    }
    if (list.length > 1) for (const extra of list.slice(1)) run.add('products', extra.row.line, extra.entry.sku, 'EXCLUDED', 'DUPLICATE_ROW', 'exact duplicate of another product row (same data)')
    survivors.push(list[0])
  }

  const afterIms: Candidate[] = []
  for (const c of survivors) {
    const existing = run.ims.get(c.entry.key)
    if (existing && existing.sku !== c.entry.sku) {
      run.add('products', c.row.line, c.entry.sku, 'REJECTED', 'SKU_CASE_DIFFERS_FROM_IMS', `IMS already has ${JSON.stringify(existing.sku)}, which differs only by letter case: the products importer matches exactly and would create a second product, and the opening-stock, transfer and purchase-order importers could not tell them apart`)
      run.catStatus.set(c.entry.key, 'rejected')
    } else afterIms.push(c)
  }
  const afterExclusion: Candidate[] = []
  for (const c of afterIms) {
    const excluded = run.exclusions.get(c.entry.key)
    if (excluded) {
      run.add('products', c.row.line, c.entry.sku, 'EXCLUDED', 'EXCLUDED_BY_LIST', `on the accepted exclusion list: ${excluded.reason}`)
      run.catStatus.set(c.entry.key, 'excluded')
    } else afterExclusion.push(c)
  }

  const byBarcode = new Map<string, Candidate[]>()
  for (const c of afterExclusion) {
    const barcode = c.entry.cells.barcode
    if (barcode) byBarcode.set(barcode, [...(byBarcode.get(barcode) ?? []), c])
  }
  const barcodeLoser = new Set<string>()
  for (const [barcode, list] of [...byBarcode.entries()]) {
    if (list.length < 2) continue
    for (const c of list) {
      barcodeLoser.add(c.entry.key)
      run.add('products', c.row.line, c.entry.sku, 'REJECTED', 'DUPLICATE_BARCODE', `barcode ${JSON.stringify(barcode)} is shared by ${list.map((x) => x.entry.sku).sort(cmp).join(', ')}; the importer refuses a barcode already in use`)
      run.catStatus.set(c.entry.key, 'rejected')
    }
  }
  const remaining = afterExclusion.filter((c) => !barcodeLoser.has(c.entry.key))

  const categorySpellings = new Map<string, Set<string>>()
  const entityCategories: string[] = []
  for (const c of remaining) {
    const raw = c.entry.cells.category
    if (!raw) continue
    const spelling = raw.normalize('NFKC').replace(/\s+/g, ' ').trim()
    const key = spelling.normalize('NFKD').replace(/\p{M}/gu, '').toLocaleLowerCase('en-US')
    categorySpellings.set(key, (categorySpellings.get(key) ?? new Set<string>()).add(spelling))
    if (/&(?:#\d+|#x[0-9a-f]+|[a-z]+);/i.test(raw)) entityCategories.push(spelling)
  }
  const merged = [...categorySpellings.values()].filter((set) => set.size > 1).map((set) => [...set].sort(cmp).join(' / '))
  if (merged.length > 0) run.find('WARNING', 'CATEGORY_SPELLINGS_MERGED', 'category spellings that differ only by case, accents or whitespace are ONE category to the importer: they will be merged into whichever it creates first', 'products', merged)
  if (entityCategories.length > 0) run.find('WARNING', 'CATEGORY_HTML_ENTITY', 'the importer decodes HTML entities in a category name, so the stored name will differ from this text', 'products', entityCategories)

  joinVariantParentsInto(run, remaining.map((c) => c.entry))

  const typeOf = new Map<string, ProductType>([...remaining.map((c) => [c.entry.key, c.entry.type] as const), ...[...run.syntheticParents].map((key) => [key, 'VARIABLE' as const] as const)])
  const unjoined: string[] = []
  const unconfirmed: string[] = []
  const recipeVariants: string[] = []
  const required = run.config.requireVariantParents === true || run.has('variant-parents')
  for (const c of remaining) {
    const { entry } = c
    if (entry.type === 'VARIANT' || entry.variantRecipe === true) {
      if (entry.parentSku === '') {
        run.add('products', c.row.line, entry.sku, 'REJECTED', 'VARIANT_WITHOUT_PARENT', run.variantParentsRefused
          ? 'a VARIANT needs a parentSku, and the variant-parents dataset was refused because it is not bound to a verified WooCommerce snapshot'
          : run.variantParentSummary.supplied
          ? 'a VARIANT needs a parentSku, and no WooCommerce variation has this SKU (the join is by exact SKU; it is never guessed from the SKU\'s shape, and the variant is never loaded as a simple product)'
          : 'a VARIANT needs a parentSku (the variant-parents dataset, read from WooCommerce, supplies it)')
        run.catStatus.set(entry.key, 'rejected')
        unjoined.push(entry.sku)
        continue
      }
      const parentKey = skuKey(entry.parentSku)
      if (typeOf.get(parentKey) !== 'VARIABLE') {
        const why = run.exclusions.has(parentKey) ? 'is on the exclusion list' : typeOf.has(parentKey) ? `is type ${typeOf.get(parentKey)}, not VARIABLE` : 'is not a valid product in the file'
        run.add('products', c.row.line, entry.sku, 'REJECTED', 'VARIANT_PARENT_INVALID', `parent SKU ${JSON.stringify(entry.parentSku)} ${why}`)
        run.catStatus.set(entry.key, 'rejected')
        continue
      }
      if (required && !run.variantConfirmed.has(entry.key)) {
        run.add('products', c.row.line, entry.sku, 'REJECTED', 'VARIANT_PARENT_UNCONFIRMED', run.variantParentsRefused
          ? `parent SKU ${JSON.stringify(entry.parentSku)} is named by the products file but the variant-parents dataset was refused (not bound to a verified WooCommerce snapshot), so the parent is unconfirmed`
          : run.has('variant-parents')
          ? `parent SKU ${JSON.stringify(entry.parentSku)} is named by the products file but no accepted WooCommerce variation has this SKU, so the parent is unconfirmed`
          : 'the WooCommerce join is required (requireVariantParents) but no variant-parents dataset was supplied, so the parent is unconfirmed')
        run.catStatus.set(entry.key, 'rejected')
        unconfirmed.push(entry.sku)
        continue
      }
    } else if (entry.parentSku !== '') {
      run.add('products', c.row.line, entry.sku, 'REJECTED', 'PARENT_ON_NON_VARIANT', `parentSku is only valid on a VARIANT; this product is ${entry.type}`)
      run.catStatus.set(entry.key, 'rejected')
      continue
    }
    run.cat.set(entry.key, entry)
    run.catStatus.set(entry.key, 'ok')
    run.add('products', c.row.line, entry.sku, 'EMITTED', 'PRODUCT', 'in the products import file')
    if (entry.variantRecipe === true) recipeVariants.push(`${entry.sku} (under ${entry.parentSku})`)
  }
  if (recipeVariants.length > 0) {
    run.find('INFO', 'VARIANT_CARRIES_RECIPE', `${recipeVariants.length} WooCommerce variation(s) carry a recipe (KIT or BOM): each loads as that type under its VARIABLE parent (IMS holds a variation with a recipe as a KIT or BOM product with a parent)`, 'products', recipeVariants)
  }
  if (unconfirmed.length > 0) {
    run.find('ERROR', 'VARIANT_PARENT_UNCONFIRMED', `${unconfirmed.length} VARIANT product(s) name a parent but WooCommerce does not confirm it by exact SKU (the join is required: a prefilled parentSku is not enough). Fix the SKU or exclude each with a reason.`, 'products', unconfirmed)
  }
  if (unjoined.length > 0) {
    run.find('ERROR', 'VARIANT_WITHOUT_PARENT', `${unjoined.length} VARIANT product(s) have no parent: ${run.variantParentsRefused ? 'the variant-parents dataset was refused (not bound to a verified snapshot)' : run.variantParentSummary.supplied ? 'no WooCommerce variation has their SKU' : 'no variant-parents dataset was supplied'}. Fix the SKU in Qoblex or WooCommerce, or put each on the exclusion list with a reason. They are never loaded as simple products.`, 'products', unjoined)
  }
}

/**
 * Joins the Qoblex VARIANT rows that have no parent to the WooCommerce variation with the same SKU (exact), assigns the variation's parent SKU
 * to the variant, and adds each parent reached to the catalogue ONCE as a VARIABLE product named by WooCommerce.
 */
function joinVariantParentsInto(run: Run, candidates: CatEntry[]): void {
  if (!run.has('variant-parents')) return
  const dataset = run.input.datasets['variant-parents']!
  const binding = run.input.variantParentsBinding
  const bindingProblems: string[] = []
  if (binding === undefined) bindingProblems.push('no proof was given that this dataset comes from a verified WooCommerce snapshot (the run manifest must name wooSnapshot)')
  else if (!binding.verified) bindingProblems.push(...binding.problems)
  else if (dataset.parts.length !== 1 || dataset.parts[0].sha256 !== binding.csvSha256) bindingProblems.push('the variant-parents bytes read are not the bytes that were verified against the snapshot')
  if (bindingProblems.length > 0) {
    run.variantParentsRefused = true
    for (const row of run.rows('variant-parents')) run.add('variant-parents', row.line, row.values.variantSku, 'EXCLUDED', 'NOT_BOUND_TO_SNAPSHOT', 'the dataset is not bound to a verified WooCommerce snapshot, so no parent is taken from it')
    run.find('ERROR', 'VARIANT_PARENTS_NOT_BOUND', `the variant-parents dataset was REFUSED: it is not bound to a verified WooCommerce snapshot, so no parent assignment was accepted from it. Problems: ${boundProblems(bindingProblems).join('; ')}. Re-run first-load:woo-snapshot (or --verify it) and name its snapshot, provenance and the expected store origin in the manifest as wooSnapshot.`, 'variant-parents')
    run.variantParentSummary = { supplied: true, rowsRead: run.rows('variant-parents').length, variantsJoined: 0, parentsEmitted: 0, parentsWithoutQoblexVariant: 0 }
    return
  }
  if (!run.has('products')) {
    for (const row of run.rows('variant-parents')) run.add('variant-parents', row.line, row.values.variantSku, 'EXCLUDED', 'NO_CATALOGUE_TO_JOIN', 'the Qoblex products dataset was not supplied, so there is nothing to join')
    run.find('ERROR', 'VARIANT_PARENTS_NEED_CATALOGUE', 'the variant-parents dataset was supplied but the Qoblex products dataset was not: variants cannot be joined to their parents', 'variant-parents')
    run.variantParentSummary = { supplied: true, rowsRead: run.rows('variant-parents').length, variantsJoined: 0, parentsEmitted: 0, parentsWithoutQoblexVariant: 0 }
    return
  }
  const byKey = new Map(candidates.map((entry) => [entry.key, entry]))
  const catalogue = (key: string): CatalogueView => {
    const entry = byKey.get(key)
    if (entry) return { state: 'candidate', sku: entry.sku, type: entry.type, parentSku: entry.parentSku }
    const status = run.catStatus.get(key)
    if (status === 'rejected') return { state: 'rejected' }
    if (status === 'excluded') return { state: 'excluded' }
    return { state: 'absent' }
  }
  const result = joinVariantParents({
    rows: run.rows('variant-parents'),
    catalogue,
    imsKeys: new Set(run.ims.keys()),
    exclusions: new Map([...run.exclusions.entries()].map(([key, value]) => [key, value.reason])),
  })
  for (const d of result.dispositions) run.add('variant-parents', d.line, d.key, d.outcome, d.code, d.reason)
  for (const f of result.findings) run.find(f.severity, f.code, f.message, 'variant-parents', f.keys)
  for (const [variantKey, parentSku] of result.assignments) {
    const entry = byKey.get(variantKey)
    if (entry) entry.parentSku = parentSku
  }
  for (const parent of result.parents) {
    const entry: CatEntry = {
      sku: parent.sku, key: parent.key, name: parent.name, type: 'VARIABLE', parentSku: '',
      cells: { lifecycleStatus: parent.lifecycle }, lifecycle: parent.lifecycle,
    }
    run.cat.set(entry.key, entry)
    run.catStatus.set(entry.key, 'ok')
    run.syntheticParents.add(entry.key)
  }
  for (const key of result.confirmed) {
    run.variantConfirmed.add(key)
    // A KIT or BOM that WooCommerce confirms as a variation by exact SKU is a variation with a recipe: it keeps the parent (IMS: type KIT/BOM with a VARIABLE parent).
    const joined = byKey.get(key)
    if (joined && (joined.type === 'KIT' || joined.type === 'BOM')) joined.variantRecipe = true
  }
  // A VARIABLE parent the products file carries keeps its row, but WooCommerce decides its title (the parent title comes from WooCommerce); its lifecycle is taken from WooCommerce just below (takeLifecycleFromWoo), reported as LIFECYCLE_TAKEN_FROM_WOO.
  const differing: string[] = []
  for (const p of result.providedParents) {
    const entry = run.cat.get(p.key) ?? byKey.get(p.key)
    if (!entry) continue
    if (entry.name !== p.name) differing.push(`${entry.sku}: ${JSON.stringify(entry.name)} -> ${JSON.stringify(p.name)}`)
    entry.name = p.name
    takeLifecycleFromWoo(run, entry, 'VARIABLE parent', p.status, p.lifecycle)
  }
  if (differing.length > 0) run.find('INFO', 'PARENT_ATTRIBUTES_FROM_WOO', `${differing.length} VARIABLE product(s) in the products file carry a title that differs from WooCommerce: WooCommerce's title is written (a lifecycle that differs is reported as LIFECYCLE_TAKEN_FROM_WOO)`, 'variant-parents', differing)
  // Each VARIANT, KIT or BOM variation takes its lifecycle from its OWN WooCommerce status (the parent's is context only): owner ruling 2026-11-21, "Use Woo's status as gospel".
  for (const j of result.joined) {
    const entry = byKey.get(j.key)
    if (entry) takeLifecycleFromWoo(run, entry, entry.type, j.ownStatus, j.ownLifecycle)
  }
  for (const key of result.namedKeys) run.variantParentKeys.add(key)
  run.variantParentSummary = { supplied: true, ...result.summary }
}

// ---------------------------------------------------------------------------
// Recipes
// ---------------------------------------------------------------------------

function loadRecipes(run: Run): void {
  type Line = { ds: DatasetName; row: CanonRow; parent: string; parentKey: string; component: string; componentKey: string; qty: Dec; sortOrder: number | null }
  const candidates: Line[] = []
  // OWNER DECISIONS (recipe-overrides): the complete recipe of a parent REPLACES whatever the export gives for it. The export's lines for that
  // parent are set aside (EXCLUDED, counted), never merged. The override rows go through exactly the same checks as an export line (the component
  // must exist in the catalogue, the quantity must be above zero, a repeated component is refused).
  const overrideParents = new Set<string>()
  const overrideItems: Array<{ ds: DatasetName; row: CanonRow }> = []
  // ALL OR NOTHING: a rejected line of an override rejects that parent's whole override (and so its recipe). A partial recipe would load a product that cannot be built.
  const overrideFailed = new Map<string, { sku: string; why: string[] }>()
  const failOverride = (key: string, sku: string, why: string): void => {
    const entry = overrideFailed.get(key) ?? { sku, why: [] }
    entry.why.push(why)
    overrideFailed.set(key, entry)
  }
  // A VARIANT the owner states a BOM recipe for becomes a BOM product under its parent (kept only if the override is accepted).
  const convertedVariants = new Map<string, CatEntry>()
  for (const row of run.rows('recipe-overrides')) {
    const parent = parseSku(row.values.parentSku, 'parentSku')
    const early = (code: string, reason: string): void => {
      run.add('recipe-overrides', row.line, parent.ok ? parent.sku : row.values.parentSku, 'REJECTED', code, reason)
      if (parent.ok) {
        overrideParents.add(parent.key)
        failOverride(parent.key, parent.sku, `line ${row.line} ${code}`)
      }
    }
    if (row.values.reason === '') { early('MISSING_REASON', 'a recipe override needs a written reason'); continue }
    if (row.values.type !== '' && row.values.type !== 'KIT' && row.values.type !== 'BOM') { early('BAD_TYPE', `type ${JSON.stringify(row.values.type)} must be KIT or BOM (or blank)`); continue }
    if (parent.ok && row.values.type !== '') {
      const entry = run.cat.get(parent.key)
      if (entry && entry.type === 'VARIANT') {
        entry.type = row.values.type as ProductType
        entry.variantRecipe = true
        convertedVariants.set(parent.key, entry)
      } else if (entry && entry.type !== row.values.type) {
        early('RECIPE_OVERRIDE_TYPE_MISMATCH', `the override says ${parent.sku} is a ${row.values.type} but the products file loads it as ${entry.type}${entry.type === 'VARIANT' ? '' : ''}`)
        continue
      }
    }
    if (parent.ok) overrideParents.add(parent.key)
    overrideItems.push({ ds: 'recipe-overrides', row })
  }
  const items: Array<{ ds: DatasetName; row: CanonRow }> = []
  for (const row of run.rows('recipe-lines')) {
    const parent = parseSku(row.values.parentSku, 'parentSku')
    if (parent.ok && overrideParents.has(parent.key)) {
      run.add('recipe-lines', row.line, parent.sku, 'EXCLUDED', 'REPLACED_BY_RECIPE_OVERRIDE', `the recipe of ${parent.sku} is given by the recipe-overrides decisions; this export line is not used`)
      continue
    }
    items.push({ ds: 'recipe-lines', row })
  }
  items.push(...overrideItems)
  for (const { ds, row } of items) {
    const v = row.values
    const parent = parseSku(v.parentSku, 'parentSku')
    const component = parseSku(v.componentSku, 'componentSku')
    const label = parent.ok ? parent.sku : v.parentSku
    const reject = (code: string, reason: string) => {
      run.add(ds, row.line, label, 'REJECTED', code, reason)
      if (ds === 'recipe-overrides' && parent.ok) failOverride(parent.key, parent.sku, `line ${row.line} ${code}`)
    }
    if (!parent.ok) { reject('BAD_SKU', parent.reason); continue }
    if (!component.ok) { reject('BAD_SKU', component.reason); continue }
    if (/[;:]/.test(component.sku)) { reject('COMPONENT_SKU_HAS_DELIMITER', `component SKU ${JSON.stringify(component.sku)} contains ":" or ";", which the importer's components cell uses as separators`); continue }
    const qty = parseDecimal(v.qty, 'qty', NUMERIC_LIMITS.lineQty)
    if (!qty.ok) { reject('BAD_QTY', qty.reason); continue }
    if (qty.value.lte(0)) { reject('BAD_QTY', `qty ${v.qty} must be greater than zero`); continue }
    let sortOrder: number | null = null
    if (v.sortOrder !== '') {
      if (!/^\d{1,6}$/.test(v.sortOrder)) { reject('BAD_SORT_ORDER', `sortOrder ${JSON.stringify(v.sortOrder)} is not a whole number`); continue }
      sortOrder = Number(v.sortOrder)
    }

    const parentRes = resolveProduct(run, parent.key)
    if (parentRes.kind === 'excluded') {
      run.add(ds, row.line, parent.sku, 'EXCLUDED', 'PARENT_EXCLUDED_BY_LIST', `parent is on the accepted exclusion list: ${parentRes.reason}`)
      continue
    }
    const parentProblem = skuProblem(parentRes, `parent ${parent.sku}`)
    if (parentProblem) { reject(parentProblem.code, parentProblem.reason); continue }
    if (parentRes.kind === 'ok' && parentRes.source === 'ims') { reject('PARENT_ONLY_IN_IMS', `parent ${parent.sku} exists only in IMS; its recipe cannot be loaded from this file`); continue }
    if (parentRes.kind === 'ok' && !RECIPE_TYPES.has(parentRes.type ?? '')) { reject('PARENT_NOT_RECIPE_TYPE', `parent ${parent.sku} is ${parentRes.type}; only KIT and BOM carry a recipe`); continue }
    const componentRes = resolveProduct(run, component.key)
    if (componentRes.kind === 'excluded') { reject('COMPONENT_EXCLUDED_BY_LIST', `component ${component.sku} is on the exclusion list (${componentRes.reason}) but its parent ${parent.sku} is loaded: the recipe would be incomplete`); continue }
    const componentProblem = skuProblem(componentRes, `component ${component.sku}`)
    if (componentProblem) { reject(componentProblem.code, componentProblem.reason); continue }
    if (parentRes.kind === 'ok') trackSku(run, ds, parent, parentRes.sku)
    if (componentRes.kind === 'ok') trackSku(run, ds, component, componentRes.sku)
    candidates.push({ ds, row, parent: parent.sku, parentKey: parent.key, component: component.sku, componentKey: component.key, qty: qty.value, sortOrder })
  }

  const byPair = new Map<string, Line[]>()
  for (const line of candidates) byPair.set(`${line.parentKey}\u0000${line.componentKey}`, [...(byPair.get(`${line.parentKey}\u0000${line.componentKey}`) ?? []), line])
  const validPairs: Line[] = []
  for (const [, list] of [...byPair.entries()]) {
    if (list.length > 1) {
      for (const line of list) {
        run.add(line.ds, line.row.line, line.parent, 'REJECTED', 'DUPLICATE_RECIPE_LINE', `component ${line.component} is listed ${list.length} times for ${line.parent}; whether to add the quantities cannot be decided`)
        if (line.ds === 'recipe-overrides') failOverride(line.parentKey, line.parent, `line ${line.row.line} DUPLICATE_RECIPE_LINE`)
      }
    } else validPairs.push(list[0])
  }
  // The accepted lines of a failed override are rejected with it, and nothing of its recipe is loaded.
  const valid: Line[] = []
  for (const line of validPairs) {
    const failed = line.ds === 'recipe-overrides' ? overrideFailed.get(line.parentKey) : undefined
    if (failed) run.add(line.ds, line.row.line, line.parent, 'REJECTED', 'RECIPE_OVERRIDE_INCOMPLETE', `another line of the override for ${line.parent} was rejected (${failed.why.join('; ')}), so the whole override and its recipe are rejected: a partial recipe is never loaded`)
    else valid.push(line)
  }
  if (overrideFailed.size > 0) {
    run.find('ERROR', 'RECIPE_OVERRIDE_REJECTED', `${overrideFailed.size} recipe override(s) had a rejected line: each is rejected as a whole and its parent gets NO recipe from this run (the export's lines for it stay set aside, never used). Fix the override rows.`, 'recipe-overrides', [...overrideFailed.values()].map((f) => f.sku))
  }
  for (const [key, entry] of convertedVariants) {
    if (overrideFailed.has(key)) {
      entry.type = 'VARIANT'
      delete entry.variantRecipe
    }
  }
  const convertedOk = [...convertedVariants.entries()].filter(([key]) => !overrideFailed.has(key)).map(([, entry]) => `${entry.sku} (under ${entry.parentSku})`)
  if (convertedOk.length > 0) run.find('INFO', 'VARIANT_CARRIES_RECIPE', `${convertedOk.length} WooCommerce variation(s) get a KIT or BOM recipe from the recipe-overrides decisions: each loads as that type under its VARIABLE parent`, 'recipe-overrides', convertedOk)

  const { cycles, cyclicParents } = findRecipeCycles(valid.map((line) => ({ parent: line.parentKey, component: line.componentKey })))
  const skuOf = (key: string) => run.cat.get(key)?.sku ?? run.ims.get(key)?.sku ?? key
  run.recipeCycles = cycles.map((cycle) => cycle.map(skuOf))
  for (const cycle of run.recipeCycles) {
    run.find('ERROR', 'RECIPE_CYCLE', `recipe cycle: ${cycle.join(' -> ')}. The importer would refuse the whole catalogue because of it; fix it in Qoblex.`, 'recipe-lines', cycle)
  }
  for (const line of valid) {
    if (cyclicParents.has(line.parentKey)) {
      const path = run.recipeCycles.find((cycle) => cycle.some((sku) => skuKey(sku) === line.parentKey))
      run.add(line.ds, line.row.line, line.parent, 'REJECTED', 'RECIPE_CYCLE', `${line.parent} is on a recipe cycle (${path ? path.join(' -> ') : 'see findings'})`)
      continue
    }
    run.add(line.ds, line.row.line, line.parent, 'EMITTED', 'RECIPE_LINE', 'in the components cell of its parent')
    run.recipeComponents.set(line.parentKey, [
      ...(run.recipeComponents.get(line.parentKey) ?? []),
      { componentSku: line.component, componentKey: line.componentKey, qty: line.qty, sortOrder: line.sortOrder },
    ])
  }
  for (const list of run.recipeComponents.values()) {
    list.sort((a, b) => (a.sortOrder ?? Number.MAX_SAFE_INTEGER) - (b.sortOrder ?? Number.MAX_SAFE_INTEGER) || cmp(a.componentKey, b.componentKey))
  }
}

function checkRecipesPresent(run: Run): void {
  const parents = [...run.cat.values()].filter((entry) => RECIPE_TYPES.has(entry.type))
  if (parents.length === 0) return
  if (!run.has('recipe-lines') && !run.has('recipe-overrides')) {
    run.find('ERROR', 'RECIPES_NOT_SUPPLIED', `the products dataset has ${parents.length} KIT/BOM product(s) but no recipe-lines dataset was supplied: they would load without components`, 'recipe-lines', parents.map((p) => p.sku))
    return
  }
  const missing = parents.filter((p) => !run.recipeComponents.has(p.key)).map((p) => p.sku)
  if (missing.length > 0) {
    run.find('ERROR', 'NO_RECIPE_LINES', `${missing.length} KIT/BOM product(s) have no loadable recipe line: a bundle or manufactured product without components is silently broken`, 'recipe-lines', missing)
  }
}

// ---------------------------------------------------------------------------
// Suppliers
// ---------------------------------------------------------------------------

function loadImsSuppliers(run: Run): void {
  const entries: Array<{ row: CanonRow; name: string }> = []
  for (const row of run.rows('ims-suppliers')) {
    const name = row.values.name.normalize('NFC').trim()
    if (name === '') { run.add('ims-suppliers', row.line, '(blank)', 'REJECTED', 'MISSING_NAME', 'name is empty'); continue }
    entries.push({ row, name })
  }
  const byUpper = new Map<string, Set<string>>()
  const byLower = new Map<string, Set<string>>()
  for (const e of entries) {
    byUpper.set(e.name.toUpperCase(), (byUpper.get(e.name.toUpperCase()) ?? new Set<string>()).add(e.name))
    byLower.set(e.name.toLowerCase(), (byLower.get(e.name.toLowerCase()) ?? new Set<string>()).add(e.name))
  }
  const seen = new Set<string>()
  for (const e of entries) {
    if ((byUpper.get(e.name.toUpperCase())?.size ?? 0) > 1 || (byLower.get(e.name.toLowerCase())?.size ?? 0) > 1) {
      run.add('ims-suppliers', e.row.line, e.name, 'REJECTED', 'IMS_SUPPLIER_NAME_COLLISION', 'two suppliers already in IMS collide under the importers\' name matching: the importers cannot tell them apart and keep the last; fix it in IMS first')
      run.imsSupplierCollidedKeys.add(e.name.toUpperCase())
      run.imsSupplierCollidedKeys.add(e.name.toLowerCase())
    } else if (seen.has(e.name)) run.add('ims-suppliers', e.row.line, e.name, 'EXCLUDED', 'DUPLICATE_IMS_SUPPLIER', 'exact duplicate of another row')
    else {
      seen.add(e.name)
      run.imsSuppliers.set(e.name.toUpperCase(), e.name)
      run.imsSuppliersLower.set(e.name.toLowerCase(), e.name)
      run.add('ims-suppliers', e.row.line, e.name, 'EMITTED', 'IMS_SUPPLIER_REGISTERED', 'used by the supplier collision and purchase-order lookup checks')
    }
  }
}

/** The IMS supplier names a candidate name would be confused with (a different spelling under either importer rule, or a colliding pair). */
function imsSupplierRivals(run: Run, name: string): string[] {
  const rivals = new Set<string>()
  const upper = run.imsSuppliers.get(name.toUpperCase())
  const lower = run.imsSuppliersLower.get(name.toLowerCase())
  if (upper !== undefined && upper !== name) rivals.add(upper)
  if (lower !== undefined && lower !== name) rivals.add(lower)
  if (run.imsSupplierCollidedKeys.has(name.toUpperCase()) || run.imsSupplierCollidedKeys.has(name.toLowerCase())) rivals.add('(two colliding suppliers already in IMS)')
  return [...rivals].sort(cmp)
}

/**
 * The IMS tax rates, read ONLY to resolve a supplier's purchase tax type (loadSuppliers). A row must state a usedFor of SALES, PURCHASE or BOTH and an active flag of
 * TRUE or FALSE: a rate whose eligibility cannot be read is rejected, never assumed eligible.
 */
function loadImsTaxRates(run: Run): void {
  for (const row of run.rows('ims-tax-rates')) {
    const v = row.values
    const name = v.name.normalize('NFC').trim()
    const reject = (code: string, reason: string) => run.add('ims-tax-rates', row.line, name || '(blank)', 'REJECTED', code, reason)
    if (name === '') { reject('MISSING_NAME', 'name is empty'); continue }
    const usedFor = v.usedFor.trim().toUpperCase()
    if (!['SALES', 'PURCHASE', 'BOTH'].includes(usedFor)) { reject('BAD_USED_FOR', `usedFor ${JSON.stringify(v.usedFor)} is not SALES, PURCHASE or BOTH`); continue }
    const activeText = v.active.trim().toUpperCase()
    if (activeText !== 'TRUE' && activeText !== 'FALSE') { reject('BAD_ACTIVE', `active ${JSON.stringify(v.active)} is not TRUE or FALSE`); continue }
    run.imsTaxRates.push({ name, accountingTaxType: v.accountingTaxType.trim(), usedFor, active: activeText === 'TRUE' })
    run.add('ims-tax-rates', row.line, name, 'EMITTED', 'IMS_TAX_RATE_REGISTERED', 'used to resolve each supplier\'s purchase tax type to exactly one IMS rate')
  }
}

/** The IMS rates a Xero purchase tax type could resolve to: ACTIVE, usable for purchases (PURCHASE or BOTH) and carrying exactly that accounting tax type. */
function purchaseRatesForTaxType(run: Run, taxType: string): string[] {
  return run.imsTaxRates.filter((r) => r.active && (r.usedFor === 'PURCHASE' || r.usedFor === 'BOTH') && r.accountingTaxType === taxType).map((r) => r.name)
}

/** The fx_rates rows the ims-fx-rates list states (base to currency), validated; the rule over them is the central one (lib/currencies/fx-select.ts). */
function loadImsFxRates(run: Run): void {
  for (const row of run.rows('ims-fx-rates')) {
    const v = row.values
    const currency = parseCurrency(v.currency)
    const label = `${v.currency.trim() || '(blank)'}@${v.fetchedAt.trim()}`
    const reject = (code: string, reason: string) => run.add('ims-fx-rates', row.line, label, 'REJECTED', code, reason)
    if (!currency) { reject('BAD_CURRENCY', `currency ${JSON.stringify(v.currency)} is not a 3-letter code`); continue }
    // An export (npm run first-load:export-fx-rates) stamps each row with the base currency it was exported against; a different one is a list of another installation's rates.
    const statedBase = (v.baseCurrency ?? '').trim().toUpperCase()
    if (statedBase !== '' && statedBase !== run.config.baseCurrency) { reject('BASE_CURRENCY_MISMATCH', `the row was exported against base currency ${statedBase}, but this run's base currency is ${run.config.baseCurrency}`); continue }
    if (currency === run.config.baseCurrency) { reject('BASE_CURRENCY_RATE', `the base currency ${currency} has no fx_rates row`); continue }
    const rate = v.rate.trim()
    if (!/^-?\d+(?:\.\d+)?$/.test(rate)) { reject('BAD_RATE', `rate ${JSON.stringify(v.rate)} is not a plain decimal`); continue }
    const at = v.fetchedAt.trim()
    if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})$/.test(at) || Number.isNaN(Date.parse(at))) { reject('BAD_FETCHED_AT', `fetchedAt ${JSON.stringify(v.fetchedAt)} is not an ISO instant with a zone (e.g. 2026-10-20T06:00:00Z)`); continue }
    run.imsFxRates.push({ fromCurrency: run.config.baseCurrency, toCurrency: currency, rate, fetchedAt: new Date(at) })
    run.add('ims-fx-rates', row.line, label, 'EMITTED', 'IMS_FX_RATE_REGISTERED', 'used to look up a foreign purchase order\'s rate at its created date')
  }
}

function loadSuppliers(run: Run): void {
  type Candidate = { row: CanonRow; name: string; cells: Record<string, string> }
  const groups = new Map<string, Candidate[]>()
  // OWNER DECISIONS (supplier-overrides): a currency / purchase tax type for a supplier whose contact row leaves it blank. Only a blank cell is filled;
  // a different value than the contact row states is refused, never silently picked.
  const overrides = new Map<string, { row: CanonRow; name: string; currency: string; purchaseTaxType: string; used: boolean }>()
  for (const row of run.rows('supplier-overrides')) {
    const name = row.values.name.normalize('NFC').trim()
    const reject = (code: string, reason: string) => run.add('supplier-overrides', row.line, name || '(blank)', 'REJECTED', code, reason)
    if (name === '') { reject('MISSING_NAME', 'name is empty'); continue }
    if (row.values.reason === '') { reject('MISSING_REASON', 'a supplier override needs a written reason'); continue }
    if (row.values.currency.trim() === '' && row.values.purchaseTaxType.trim() === '') { reject('EMPTY_OVERRIDE', 'the override states neither a currency nor a purchaseTaxType'); continue }
    if (overrides.has(name.toUpperCase())) { reject('DUPLICATE_SUPPLIER_OVERRIDE', 'the supplier has more than one override row'); continue }
    overrides.set(name.toUpperCase(), { row, name, currency: row.values.currency.trim(), purchaseTaxType: row.values.purchaseTaxType.trim(), used: false })
  }
  for (const row of run.rows('suppliers')) {
    const v = { ...row.values }
    const name = v.name.normalize('NFC').trim()
    const override = overrides.get(name.toUpperCase())
    if (override) {
      override.used = true
      const conflicts: string[] = []
      for (const column of ['currency', 'purchaseTaxType'] as const) {
        if (override[column] === '') continue
        if (v[column].trim() === '') v[column] = override[column]
        else if (v[column].trim().toUpperCase() !== override[column].toUpperCase()) conflicts.push(`${column} is ${JSON.stringify(v[column])} in the contact row but ${JSON.stringify(override[column])} in the override`)
      }
      if (conflicts.length > 0) {
        run.add('suppliers', row.line, name, 'REJECTED', 'SUPPLIER_OVERRIDE_CONFLICT', `the override only fills blank cells: ${conflicts.join('; ')}`)
        continue
      }
    }
    const reject = (code: string, reason: string) => run.add('suppliers', row.line, name || '(blank)', 'REJECTED', code, reason)
    if (name === '') { reject('MISSING_NAME', 'name is empty'); continue }
    if (name.startsWith('#')) { reject('NAME_STARTS_WITH_HASH', 'the importers\' CSV reader silently skips a row whose first value starts with "#"'); continue }
    const cells: Record<string, string> = { name }
    // A supplier states its currency: the supplier importer would otherwise default it silently (Supplier.currency @default("GBP"), the base currency on create), and so a
    // base-currency supplier says GBP explicitly. The owner chose refusal over a silent default.
    if (v.currency.trim() === '') { reject('MISSING_CURRENCY', 'currency is empty: a supplier must state its currency (GBP for a base-currency supplier); the importer would default it silently'); continue }
    const currency = parseCurrency(v.currency)
    if (!currency) { reject('BAD_CURRENCY', `currency ${JSON.stringify(v.currency)} is not a 3-letter code`); continue }
    cells.currency = currency
    // The supplier's default tax rate is its purchase tax type (a Xero tax type, mapped from the source's class by a pinned value map) resolved to ONE IMS rate. Never guessed by name.
    const taxType = v.purchaseTaxType.trim()
    if (taxType === '') { reject('MISSING_PURCHASE_TAX_TYPE', 'purchaseTaxType is empty: a supplier must state its purchase tax class; the supplier would otherwise carry no default tax rate'); continue }
    if (!(SUPPLIER_PURCHASE_TAX_TYPES as readonly string[]).includes(taxType)) { reject('UNSUPPORTED_PURCHASE_TAX_TYPE', `purchaseTaxType ${JSON.stringify(taxType)} is not one of ${SUPPLIER_PURCHASE_TAX_TYPES.join(', ')} (a closed list of Xero built-in tax types)`); continue }
    if (run.has('ims-tax-rates')) {
      const matches = purchaseRatesForTaxType(run, taxType)
      if (matches.length === 0) { reject('NO_IMS_PURCHASE_TAX_RATE', `no active IMS tax rate usable for purchases carries the accounting tax type ${taxType}`); continue }
      if (matches.length > 1) { reject('AMBIGUOUS_IMS_PURCHASE_TAX_RATE', `${matches.length} active IMS tax rates usable for purchases carry the accounting tax type ${taxType}; the supplier default rate would be a guess`); continue }
    }
    cells.purchaseTaxType = taxType
    if (v.paymentTermsDays !== '') {
      if (!/^\d{1,4}$/.test(v.paymentTermsDays)) { reject('BAD_PAYMENT_TERMS', `paymentTermsDays ${JSON.stringify(v.paymentTermsDays)} is not a whole number of days (the importer would truncate a fraction)`); continue }
      cells.paymentTermsDays = String(Number(v.paymentTermsDays))
    }
    for (const column of ['contactName', 'email', 'phone', 'vatNumber', 'accountNumber', 'addressLine1', 'addressLine2', 'city', 'county', 'postcode', 'country', 'notes'] as const) {
      if (v[column] !== '') cells[column] = v[column]
    }
    const key = name.toUpperCase()
    groups.set(key, [...(groups.get(key) ?? []), { row, name, cells }])
  }
  // The importers look a supplier up by NAME with two different rules: the purchase-order importer by `toUpperCase()`, the
  // supplier importer by trimmed `toLowerCase()`. Two spellings that collide under EITHER rule are one supplier to one importer
  // and two to the other, and a Map keeps the last, silently. Every row of every colliding spelling is rejected.
  const spellingsByLower = new Map<string, Set<string>>()
  for (const list of groups.values()) for (const c of list) spellingsByLower.set(c.name.toLowerCase(), (spellingsByLower.get(c.name.toLowerCase()) ?? new Set<string>()).add(c.name))
  const collided = new Set<string>()
  for (const [key, list] of groups) {
    const spellings = new Set(list.map((c) => c.name))
    for (const name of spellings) if (spellings.size > 1 || (spellingsByLower.get(name.toLowerCase())?.size ?? 0) > 1) collided.add(name)
    void key
  }
  for (const [key, list] of [...groups.entries()]) {
    const imsRivals = [...new Set(list.flatMap((c) => imsSupplierRivals(run, c.name)))]
    if (imsRivals.length > 0) {
      for (const c of list) run.add('suppliers', c.row.line, c.name, 'REJECTED', 'SUPPLIER_COLLIDES_WITH_IMS', `supplier name ${JSON.stringify(c.name)} collides with ${imsRivals.map((n) => JSON.stringify(n)).join(', ')} already in IMS under the importers' name matching: the supplier importer would update the wrong supplier or the purchase-order importer would resolve to it`)
      run.supplierStatus.set(key, 'rejected')
      continue
    }
    if (list.some((c) => collided.has(c.name))) {
      for (const c of list) {
        const rivals = [...new Set([...list.map((x) => x.name), ...(spellingsByLower.get(c.name.toLowerCase()) ?? [])])].filter((n) => n !== c.name).sort(cmp)
        run.add('suppliers', c.row.line, c.name, 'REJECTED', 'SUPPLIER_NAME_COLLISION', `supplier name ${JSON.stringify(c.name)} collides with ${rivals.map((n) => JSON.stringify(n)).join(', ') || 'another spelling'} under the importers' name matching (upper-case in the purchase-order importer, lower-case in the supplier importer); it would resolve to the wrong supplier`)
      }
      run.supplierStatus.set(key, 'rejected')
      for (const c of list) run.supplierStatus.set(c.name.toUpperCase(), 'rejected')
      continue
    }
    const signatures = new Set(list.map((c) => JSON.stringify(c.cells)))
    if (signatures.size > 1) {
      for (const c of list) run.add('suppliers', c.row.line, c.name, 'REJECTED', 'DUPLICATE_SUPPLIER_CONFLICT', `the supplier name appears ${list.length} times with different data`)
      run.supplierStatus.set(key, 'rejected')
      continue
    }
    run.suppliers.set(key, { name: list[0].name, cells: list[0].cells })
    run.supplierStatus.set(key, 'ok')
    run.add('suppliers', list[0].row.line, list[0].name, 'EMITTED', 'SUPPLIER', 'in the suppliers import file')
    for (const extra of list.slice(1)) run.add('suppliers', extra.row.line, extra.name, 'EXCLUDED', 'DUPLICATE_ROW', 'exact duplicate of another supplier row')
  }
  for (const override of overrides.values()) {
    if (override.used) run.add('supplier-overrides', override.row.line, override.name, 'EMITTED', 'SUPPLIER_OVERRIDE_APPLIED', 'blank currency / purchase tax type of the contact row filled from this decision')
    else run.add('supplier-overrides', override.row.line, override.name, 'EXCLUDED', 'SUPPLIER_OVERRIDE_UNUSED', 'no supplier of that name in the suppliers dataset')
  }
  if (run.suppliers.size > 0 && !run.has('ims-tax-rates')) {
    run.find('WARNING', 'SUPPLIER_TAX_RATES_UNCHECKED', 'no ims-tax-rates list was supplied, so it was NOT checked that each supplier purchase tax type resolves to exactly one IMS tax rate. The apply-time rail tax-rates refuses a run where it does not, and the supplier importer refuses the row.', 'suppliers', [...run.suppliers.values()].map((s) => s.name))
  }
}

// ---------------------------------------------------------------------------
// Stock lots -> one weighted-average opening-stock row per SKU x warehouse
// ---------------------------------------------------------------------------

/** True when |value| needs more than `digits` integer digits. */
function exceedsIntDigits(value: Dec, digits: number): boolean {
  return value.abs().gte(new D(10).pow(digits))
}

/** The opening row after an in-transit addition: its quantity and its value (quantity x average cost) must both be storable. */
function openingOutOfRange(group: StockGroup, need: Dec): boolean {
  const qty = group.lotQty.add(need)
  return exceedsIntDigits(qty, NUMERIC_LIMITS.stockQty.maxIntDigits) || exceedsIntDigits(group.average.mul(qty), NUMERIC_LIMITS.stockValue.maxIntDigits)
}

function stockGroupKey(key: string, warehouse: string): string {
  return `${key}\u0000${warehouse}`
}

/** Exact weighted average of a group, rounded ONCE to 6 dp (half up). Exported for the tests. */
export function collapseLots(lots: Array<{ qty: Dec; unitCostBase: Dec }>): { qty: Dec; lotTotal: Dec; average: Dec; collapsedTotal: Dec; residual: Dec } {
  const qty = sum(lots.map((l) => l.qty))
  const lotTotal = sum(lots.map((l) => l.qty.mul(l.unitCostBase)))
  const average = roundTo(lotTotal.div(qty), AVERAGE_COST_DP)
  const collapsedTotal = average.mul(qty)
  return { qty, lotTotal, average, collapsedTotal, residual: collapsedTotal.sub(lotTotal) }
}

function loadStock(run: Run): void {
  type Lot = { row: CanonRow; sku: string; key: string; warehouse: string; qty: Dec; unitCostBase: Dec; lotRef: string; date: string; evidence: LotEvidence }
  const lots: Lot[] = []
  const excludedHolding = new Map<string, Dec>()
  const kitVariationStock: string[] = []
  for (const row of run.rows('stock-lots')) {
    const v = row.values
    const sku = parseSku(v.sku)
    const label = sku.ok ? sku.sku : v.sku
    const reject = (code: string, reason: string) => {
      run.add('stock-lots', row.line, label, 'REJECTED', code, reason)
      if (sku.ok) run.stockRejected.add(sku.key)
    }
    if (!sku.ok) { reject('BAD_SKU', sku.reason); continue }
    run.stockStated.add(sku.key)
    const warehouse = parseWarehouse(v.warehouseCode, 'warehouseCode')
    if (!warehouse.ok) { reject('BAD_WAREHOUSE', warehouse.reason); continue }
    const qty = parseDecimal(v.qty, 'qty', NUMERIC_LIMITS.stockQty, { allowNegative: true })
    if (!qty.ok) { reject('BAD_QTY', qty.reason); continue }
    if (qty.value.lt(0)) { reject('NEGATIVE_ON_HAND', `qty ${v.qty} is negative; a negative balance has no opening layer and must be resolved in the source`); continue }

    const res = resolveProduct(run, sku.key)
    if (res.kind === 'excluded') {
      run.add('stock-lots', row.line, sku.sku, 'EXCLUDED', 'EXCLUDED_BY_LIST', `SKU is on the accepted exclusion list: ${res.reason}`)
      if (qty.value.gt(0)) excludedHolding.set(sku.sku, (excludedHolding.get(sku.sku) ?? new D(0)).add(qty.value))
      continue
    }
    const problem = skuProblem(res, `SKU ${sku.sku}`)
    if (problem) { reject(problem.code, problem.reason); continue }
    if (res.kind !== 'ok') continue
    trackSku(run, 'stock-lots', sku, res.sku)
    if (res.type === null) { reject('TYPE_UNKNOWN', `SKU ${sku.sku} exists only in IMS and its type is not known; give the type in the ims-skus file`); continue }
    if (res.type === 'KIT' && run.cat.get(sku.key)?.variantRecipe === true) {
      // A KIT that is a WooCommerce variation: the stock report's on-hand is Qoblex's computed availability of the bundle, not stock, exactly as for any KIT. Said, never loaded.
      run.add('stock-lots', row.line, sku.sku, 'EXCLUDED', 'KIT_STOCK_IGNORED', 'a KIT holds no stock of its own: the on-hand in the stock report is the computed availability of its components and is not loaded')
      if (qty.value.gt(0)) kitVariationStock.push(`${sku.sku} (${fmt(qty.value)})`)
      continue
    }
    if (!STOCK_BEARING_TYPES.has(res.type)) {
      run.add('stock-lots', row.line, sku.sku, 'EXCLUDED', 'EXCLUDED_TYPE', `${res.type} products cannot receive opening stock (only SIMPLE, VARIANT and BOM hold stock and cost layers)`)
      if (qty.value.gt(0)) run.find('ERROR', 'EXCLUDED_TYPE_HOLDS_STOCK', `${res.type} SKU ${sku.sku} has quantity ${fmt(qty.value)} in the stock extract but ${res.type} products cannot hold opening stock, so those units would be absent from every import file. Resolve it in the source (correct the type, or remove the stock row once the quantity is written off).`, 'stock-lots', [`${sku.sku} (${fmt(qty.value)})`])
      continue
    }
    if (qty.value.isZero()) {
      run.zeroStated.add(sku.key)
      run.add('stock-lots', row.line, sku.sku, 'EXCLUDED', 'ZERO_ON_HAND', 'the extract states zero on hand: no opening layer is created (qty must be above zero)')
      continue
    }
    const currency = parseCurrency(v.currency)
    if (!currency) { reject('BAD_CURRENCY', `currency ${JSON.stringify(v.currency)} is not a 3-letter code`); continue }
    // A FOREIGN LOT'S RATE IS THE TABLE RATE at the end of its received day (owner ruling 2026-10-25, one rate), read from the ims-fx-rates list by the central rule. A rate the file states is a
    // claim: it must equal that table rate exactly (FX_RATE_NOT_TABLE_RATE); blank is fine. No received date, no list, or no rate for the day refuses the lot; a rate is never taken from the file alone
    // and never defaulted. The base currency keeps 1 (blank or 1 in the file).
    let fx: { ok: true; fx: Dec; text: string } | { ok: false; reason: string }
    let receivedDay: string | null = null
    if (currency === run.config.baseCurrency) {
      fx = resolveFx(currency, run.config.baseCurrency, v.fxRateToBase)
      if (!fx.ok) { reject('BAD_FX', fx.reason); continue }
    } else {
      const day = v.receivedDate.trim()
      receivedDay = day
      if (day === '') { reject('MISSING_RECEIVED_DATE', `the lot is in ${currency}: its receivedDate (YYYY-MM-DD) is required, because its rate is the fx_rates rate at the end of that day`); continue }
      const dayMs = parseIsoDate(day)
      if (dayMs === null) { reject('BAD_DATE', `receivedDate ${JSON.stringify(v.receivedDate)} is not YYYY-MM-DD`); continue }
      if (!run.has('ims-fx-rates')) { reject('FX_RATES_NOT_SUPPLIED', `the lot is in ${currency} and no ims-fx-rates list was supplied; a rate is only ever read from fx_rates, never from a file or defaulted`); continue }
      let found: Dec
      try {
        found = new D(selectFxRateFromRows(run.imsFxRates, { baseCurrency: run.config.baseCurrency, currency, asOf: endOfBusinessDateUtc(new Date(dayMs)) }).rate.toFixed())
      } catch (error) {
        if (!isMissingFxRateError(error)) throw error
        reject(error.reason === 'no_rate' ? 'FX_RATE_MISSING' : 'FX_RATE_UNUSABLE', `${error.message} (lot received ${day})`)
        continue
      }
      const parsedTable = parseDecimal(found.toFixed(), 'fxRateToBase', NUMERIC_LIMITS.fx)
      if (!parsedTable.ok) { reject('FX_RATE_UNUSABLE', `the stored ${currency} rate cannot be used: ${parsedTable.reason}`); continue }
      if (v.fxRateToBase.trim() !== '') {
        const stated = parseDecimal(v.fxRateToBase, 'fxRateToBase', NUMERIC_LIMITS.fx)
        if (!stated.ok) { reject('BAD_FX', stated.reason); continue }
        if (stated.value.lte(0)) { reject('BAD_FX', `fxRateToBase ${v.fxRateToBase.trim()} must be greater than zero`); continue }
        if (!stated.value.eq(parsedTable.value)) { reject('FX_RATE_NOT_TABLE_RATE', `the file states fxRateToBase ${v.fxRateToBase.trim()} for ${currency}, but the fx_rates rate at the end of ${day} is ${fmt(parsedTable.value)}; a rate is always the table rate (leave it blank)`); continue }
      }
      fx = { ok: true, fx: parsedTable.value, text: fmt(parsedTable.value) }
    }
    if (v.unitCost === '') { reject('MISSING_UNIT_COST', 'a lot with stock on hand has no unit cost'); continue }
    const cost = parseDecimal(v.unitCost, 'unitCost', NUMERIC_LIMITS.lotUnitCost)
    if (!cost.ok) { reject('BAD_UNIT_COST', cost.reason); continue }
    const converted = cost.value.div(fx.fx)
    if (exceedsIntDigits(converted, NUMERIC_LIMITS.unitCost.maxIntDigits)) {
      reject('BAD_UNIT_COST', `unit cost ${v.unitCost} ${currency} / rate ${fx.text} = ${fmt(converted)} in the base currency, which has more than ${NUMERIC_LIMITS.unitCost.maxIntDigits} integer digits (the cost column or the importer's number type cannot hold it exactly)`)
      continue
    }
    const evidence: LotEvidence = { sku: res.sku, warehouseCode: warehouse.code, lotRef: v.lotRef.trim(), currency, receivedDate: receivedDay ?? v.receivedDate.trim(), qty: fmt(qty.value), unitCostForeign: fmt(cost.value), fxRateToBase: fmt(fx.fx), unitCostBase: fmt(converted) }
    lots.push({ row, sku: res.sku, key: sku.key, warehouse: warehouse.code, qty: qty.value, unitCostBase: converted, lotRef: v.lotRef, date: v.receivedDate, evidence })
  }

  // The same lot twice (same reference) is a duplicated export row, not two lots: refuse it.
  const byRef = new Map<string, Lot[]>()
  for (const lot of lots) {
    const token = idToken(lot.lotRef)
    if (token !== '') byRef.set(`${stockGroupKey(lot.key, lot.warehouse)}\u0000${token}`, [...(byRef.get(`${stockGroupKey(lot.key, lot.warehouse)}\u0000${token}`) ?? []), lot])
  }
  const refused = new Set<Lot>()
  for (const [, list] of byRef) {
    if (list.length < 2) continue
    for (const lot of list) {
      refused.add(lot)
      run.add('stock-lots', lot.row.line, lot.sku, 'REJECTED', 'DUPLICATE_LOT_REF', `lot reference ${JSON.stringify(lot.lotRef)} appears ${list.length} times for this SKU and warehouse`)
    }
  }
  // Rows of one SKU and warehouse with the same quantity and cost are told apart ONLY by distinct, non-blank lot references. A blank
  // (or whitespace, or zero-width) reference on any of them cannot make it distinct: it could be a referenced lot exported twice, and
  // summing them silently doubles stock. The date is deliberately not part of the signature: a missing date is no evidence either.
  const bySignature = new Map<string, Lot[]>()
  for (const lot of lots) {
    if (refused.has(lot)) continue
    const signature = [stockGroupKey(lot.key, lot.warehouse), fmt(lot.qty), lot.unitCostBase.toFixed()].join('\u0000')
    bySignature.set(signature, [...(bySignature.get(signature) ?? []), lot])
  }
  for (const list of bySignature.values()) {
    if (list.length < 2 || list.every((lot) => idToken(lot.lotRef) !== '')) continue
    for (const lot of list) {
      refused.add(lot)
      run.add('stock-lots', lot.row.line, lot.sku, 'REJECTED', 'DUPLICATE_LOT_ROW', `${list.length} lot rows with the same SKU, warehouse, quantity and cost, and at least one has no lot reference to tell it apart; they could be one lot exported twice (stock would be doubled) or genuinely separate lots. Add a lot reference column to the export`)
    }
  }
  // Rows of one SKU and warehouse that arrive from MORE THAN ONE input file are never added together unless every one of them carries its own
  // non-blank lot reference: without that, the same stock could be in both files (a re-export, a second layout) and would be counted twice.
  // (An input file's part number is the multiple of 1,000,000 in its line numbers: see PART_LINE_STRIDE.)
  const byGroup = new Map<string, Lot[]>()
  for (const lot of lots) if (!refused.has(lot)) byGroup.set(stockGroupKey(lot.key, lot.warehouse), [...(byGroup.get(stockGroupKey(lot.key, lot.warehouse)) ?? []), lot])
  for (const list of byGroup.values()) {
    if (list.length < 2) continue
    const partsSeen = new Set(list.map((lot) => Math.floor(lot.row.line / PART_LINE_STRIDE)))
    // A row of a wide report has a fractional line number (L.0B): such a report states ONE balance per SKU and warehouse, so a second row for
    // the same SKU and warehouse (two source spellings of one SKU, the loader's own normalisation catching what the reader's did not) is a repeat.
    const wideRows = list.some((lot) => !Number.isInteger(lot.row.line))
    if (partsSeen.size < 2 && !wideRows) continue
    const tokens = list.map((lot) => idToken(lot.lotRef))
    if (tokens.every((token) => token !== '') && new Set(tokens).size === tokens.length) continue
    for (const lot of list) {
      refused.add(lot)
      if (partsSeen.size >= 2) run.add('stock-lots', lot.row.line, lot.sku, 'REJECTED', 'STOCK_FROM_SEVERAL_FILES', `${lot.sku} in ${lot.warehouse} is stocked by rows from ${partsSeen.size} different input files and they do not all carry their own lot reference; they could be the same stock exported twice, so they are not added together. Give each lot a reference or supply the stock in one file`)
      else run.add('stock-lots', lot.row.line, lot.sku, 'REJECTED', 'REPEATED_WIDE_STOCK_ROW', `${list.length} rows of a one-row-per-SKU report state ${lot.sku} in ${lot.warehouse} (two spellings of one SKU?) and they have no lot references to tell them apart; they are not added together. Fix the source`)
    }
  }
  const groups = new Map<string, Lot[]>()
  for (const lot of lots) if (!refused.has(lot)) groups.set(stockGroupKey(lot.key, lot.warehouse), [...(groups.get(stockGroupKey(lot.key, lot.warehouse)) ?? []), lot])
  for (const [gk, list] of [...groups.entries()]) {
    const collapsed = collapseLots(list.map((l) => ({ qty: l.qty, unitCostBase: l.unitCostBase })))
    if (exceedsIntDigits(collapsed.qty, NUMERIC_LIMITS.stockQty.maxIntDigits) || exceedsIntDigits(collapsed.average, NUMERIC_LIMITS.unitCost.maxIntDigits) || exceedsIntDigits(collapsed.average.mul(collapsed.qty), NUMERIC_LIMITS.stockValue.maxIntDigits)) {
      for (const lot of list) {
        run.add('stock-lots', lot.row.line, lot.sku, 'REJECTED', 'COLLAPSED_OUT_OF_RANGE', `the ${list.length} lot(s) of ${lot.sku} in ${lot.warehouse} collapse to quantity ${fmt(collapsed.qty)} at ${fmtFixed(collapsed.average, AVERAGE_COST_DP)}, beyond what the stock quantity (8 integer digits), cost (9) or movement value (quantity x cost, 12) can hold`)
      }
      continue
    }
    for (const lot of list) run.add('stock-lots', lot.row.line, lot.sku, 'EMITTED', 'LOT_COLLAPSED', `collapsed into one weighted-average opening row for ${lot.sku} in ${lot.warehouse}`)
    run.warehouses.add(list[0].warehouse)
    run.stockGroups.set(gk, {
      sku: list[0].sku,
      key: list[0].key,
      warehouseCode: list[0].warehouse,
      lots: list.length,
      lotQty: collapsed.qty,
      lotTotal: collapsed.lotTotal,
      average: collapsed.average,
      collapsedTotal: collapsed.collapsedTotal,
      residual: collapsed.residual,
      inTransit: new D(0),
      openingQty: collapsed.qty,
      evidence: list.map((l) => l.evidence),
    })
  }
  if (kitVariationStock.length > 0) run.find('INFO', 'KIT_STOCK_IGNORED', `${kitVariationStock.length} KIT variation(s) show an on-hand quantity in the stock report: it is the computed availability of the bundle, not stock, and is not loaded`, 'stock-lots', kitVariationStock)
  const zeroCost = [...run.stockGroups.values()].filter((g) => g.average.isZero()).map((g) => `${g.sku} in ${g.warehouseCode}`)
  if (zeroCost.length > 0) {
    run.find('WARNING', 'ZERO_COST_OPENING_STOCK', 'opening stock with a weighted-average cost of zero is accepted by the importer but would sell at zero cost of goods: confirm the cost in Qoblex', 'stock-lots', zeroCost)
  }
  if (excludedHolding.size > 0) {
    run.find('ERROR', 'EXCLUDED_SKU_HOLDS_STOCK', 'SKU(s) on the exclusion list hold stock in the stock extract: that stock would silently not be loaded. Remove the exclusion or confirm the stock is written off.', 'stock-lots', [...excludedHolding.entries()].map(([sku, qty]) => `${sku} (${fmt(qty)})`))
  }
}

// ---------------------------------------------------------------------------
// Transfers (in-transit remainder) and the single-count rule
// ---------------------------------------------------------------------------

const TRANSFER_STATUSES = ['DRAFT', 'IN_TRANSIT', 'PARTIALLY_RECEIVED', 'RECEIVED', 'COMPLETED', 'CANCELLED']

function loadTransfers(run: Run): void {
  const { config } = run
  const convention = config.inTransitConvention
  const prefix = config.transferKeyPrefix
  type Line = TransferLine & { row: CanonRow }
  const candidates: Line[] = []
  for (const row of run.rows('transfers')) {
    const v = row.values
    const sku = parseSku(v.sku)
    const label = `${v.transferKey}/${sku.ok ? sku.sku : v.sku}`
    const reject = (code: string, reason: string) => run.add('transfers', row.line, label, 'REJECTED', code, reason)
    if (v.transferKey === '') { reject('MISSING_KEY', 'transferKey is empty'); continue }
    if (hasInvisibleKeyChars(v.transferKey)) { reject('KEY_HAS_INVISIBLE_CHARS', 'transferKey contains a control, space-like or zero-width character, which makes visually equal references differ'); continue }
    if (v.transferKey.startsWith('#')) { reject('KEY_STARTS_WITH_HASH', 'the importers\' CSV reader silently skips a row whose first value starts with "#"'); continue }
    if (!sku.ok) { reject('BAD_SKU', sku.reason); continue }
    const status = v.status.toUpperCase()
    if (!TRANSFER_STATUSES.includes(status)) { reject('BAD_STATUS', `status ${JSON.stringify(v.status)} is not one of ${TRANSFER_STATUSES.join(', ')} (map the source's names in the column map's valueMaps.status)`); continue }
    const from = parseWarehouse(v.fromWarehouseCode, 'fromWarehouseCode')
    const to = parseWarehouse(v.toWarehouseCode, 'toWarehouseCode')
    if (!from.ok) { reject('BAD_WAREHOUSE', from.reason); continue }
    if (!to.ok) { reject('BAD_WAREHOUSE', to.reason); continue }
    if (from.code === to.code) { reject('SAME_WAREHOUSE', 'source and destination warehouse are the same'); continue }
    const shipped = parseDecimal(v.qtyShipped, 'qtyShipped', NUMERIC_LIMITS.lineQty)
    if (!shipped.ok) { reject('BAD_QTY', shipped.reason); continue }
    const received = parseDecimal(v.qtyReceived, 'qtyReceived', NUMERIC_LIMITS.lineQty)
    if (!received.ok) { reject('BAD_QTY', received.reason); continue }
    if (v.dispatchDate !== '' && parseIsoDate(v.dispatchDate) === null) { reject('BAD_DATE', `dispatchDate ${JSON.stringify(v.dispatchDate)} is not YYYY-MM-DD`); continue }

    if (status === 'DRAFT' || status === 'CANCELLED') {
      run.add('transfers', row.line, label, 'EXCLUDED', 'NOT_IN_TRANSIT', `status ${status}: nothing is in transit`)
      continue
    }
    const outstanding = shipped.value.sub(received.value)
    if (status === 'RECEIVED' || status === 'COMPLETED') {
      if (outstanding.gt(0)) { reject('STATUS_CONTRADICTS_QUANTITY', `status ${status} but only ${fmt(received.value)} of ${fmt(shipped.value)} was received`); continue }
      run.add('transfers', row.line, label, 'EXCLUDED', 'FULLY_RECEIVED', `status ${status}: nothing is in transit`)
      continue
    }
    if (outstanding.lt(0)) {
      run.find('WARNING', 'TRANSFER_OVER_RECEIVED', `transfer ${v.transferKey} line ${sku.sku}: received ${fmt(received.value)} exceeds shipped ${fmt(shipped.value)}; treated as nothing outstanding`, 'transfers', [`${v.transferKey}/${sku.sku}`])
      run.add('transfers', row.line, label, 'EXCLUDED', 'OVER_RECEIVED', 'received exceeds shipped: the outstanding quantity is never negative, so nothing is in transit')
      continue
    }
    if (outstanding.isZero()) {
      run.add('transfers', row.line, label, 'EXCLUDED', 'FULLY_RECEIVED', 'shipped and received quantities are equal: nothing is in transit')
      continue
    }
    const res = resolveProduct(run, sku.key)
    if (res.kind === 'excluded') { run.add('transfers', row.line, label, 'EXCLUDED', 'EXCLUDED_BY_LIST', `SKU is on the accepted exclusion list: ${res.reason}`); continue }
    const problem = skuProblem(res, `SKU ${sku.sku}`)
    if (problem) { reject(problem.code, problem.reason); continue }
    if (res.kind !== 'ok') continue
    trackSku(run, 'transfers', sku, res.sku)
    if (res.lifecycle === 'ARCHIVED') { reject('PRODUCT_ARCHIVED', `SKU ${sku.sku} will be created as ARCHIVED; createTransfer refuses archived products`); continue }
    if (res.type === null || !STOCK_BEARING_TYPES.has(res.type)) { reject('TYPE_CANNOT_BE_TRANSFERRED', `SKU ${sku.sku} is ${res.type ?? 'of unknown type'}; only SIMPLE, VARIANT and BOM hold stock to transfer`); continue }
    if (v.dispatchDate !== '' && config.asOf) {
      const days = Math.floor(((parseIsoDate(config.asOf) ?? 0) - (parseIsoDate(v.dispatchDate) ?? 0)) / 86_400_000)
      if (days > STRANDED_TRANSFER_DAYS) {
        run.find('WARNING', 'TRANSFER_DISPATCH_DATE_OLD', `transfer ${v.transferKey} was dispatched ${days} days before ${config.asOf}. The importer stamps the dispatch at IMPORT time, not at the source date, so IMS will count it as dispatched on the import day.`, 'transfers', [v.transferKey])
      }
    }
    candidates.push({ row, line: row.line, transferKey: v.transferKey, from: from.code, to: to.code, status, notes: v.notes, sku: res.sku, key: sku.key, outstanding })
  }
  if (candidates.length > 0 && convention === null) throw new ConfigError('transfers were supplied but no in-transit convention was declared')

  // Group consistency: the importer groups lines by transferKey and refuses a group whose from/to/status/notes differ.
  const byTransfer = new Map<string, Line[]>()
  for (const c of candidates) byTransfer.set(c.transferKey, [...(byTransfer.get(c.transferKey) ?? []), c])
  const live: Line[] = []
  for (const [key, list] of [...byTransfer.entries()]) {
    const shape = new Set(list.map((l) => JSON.stringify([l.from, l.to, l.notes])))
    const skus = list.map((l) => l.key)
    if (shape.size > 1) {
      for (const l of list) run.add('transfers', l.line, `${key}/${l.sku}`, 'REJECTED', 'INCONSISTENT_TRANSFER', 'lines of one transferKey differ in source, destination or notes')
    } else if (new Set(skus).size !== skus.length) {
      for (const l of list) run.add('transfers', l.line, `${key}/${l.sku}`, 'REJECTED', 'DUPLICATE_TRANSFER_LINE', 'the same SKU appears more than once in one transfer')
    } else live.push(...list)
  }

  // In-transit quantity is counted ONCE. See docs/first-load-input-spec.md "In-transit stock".
  const needBySource = new Map<string, Dec>()
  for (const l of live) needBySource.set(stockGroupKey(l.key, l.from), (needBySource.get(stockGroupKey(l.key, l.from)) ?? new D(0)).add(l.outstanding))
  const failedSources = new Set<string>()
  for (const [gk, need] of [...needBySource.entries()]) {
    const group = run.stockGroups.get(gk)
    if (convention === 'counted-in-source') {
      if (!group || group.lotQty.lt(need)) failedSources.add(gk)
    } else if (!group || openingOutOfRange(group, need)) failedSources.add(gk)
  }
  const transferGroups = new Map<string, Line[]>()
  for (const l of live) {
    const gk = stockGroupKey(l.key, l.from)
    if (failedSources.has(gk)) {
      const group = run.stockGroups.get(gk)
      const need = needBySource.get(gk)!
      const overflow = convention === 'excluded-from-source' && !!group && openingOutOfRange(group, need)
      const reason = overflow
        ? `adding the ${fmt(need)} in transit to the ${fmt(group!.lotQty)} on hand for ${l.sku} in ${l.from} gives an opening quantity or value (quantity x average cost) beyond what the stock quantity (8 integer digits) or movement value (12) columns can hold`
        : convention === 'counted-in-source'
        ? `source stock for ${l.sku} in ${l.from} is ${group ? fmt(group.lotQty) : 'absent from the stock extract'} but ${fmt(need)} is in transit from it; with the "counted-in-source" convention the source quantity must cover the in-transit quantity or the importer cannot dispatch it`
        : `no stock row with cost for ${l.sku} in ${l.from}: under the "excluded-from-source" convention the in-transit units are added to the source opening balance at its weighted-average cost, and there is none to use`
      run.add('transfers', l.line, `${l.transferKey}/${l.sku}`, 'REJECTED', overflow ? 'OPENING_QTY_OUT_OF_RANGE' : convention === 'counted-in-source' ? 'IN_TRANSIT_EXCEEDS_SOURCE_STOCK' : 'NO_COST_BASIS_AT_SOURCE', reason)
      continue
    }
    run.add('transfers', l.line, `${l.transferKey}/${l.sku}`, 'EMITTED', 'IN_TRANSIT', 'the outstanding quantity is in the transfers import file')
    run.warehouses.add(l.from)
    run.warehouses.add(l.to)
    transferGroups.set(l.transferKey, [...(transferGroups.get(l.transferKey) ?? []), l])
  }
  for (const [gk, need] of needBySource) {
    if (failedSources.has(gk)) continue
    const group = run.stockGroups.get(gk)!
    group.inTransit = need
    // counted-in-source: the reported quantity already holds the goods, the importer's dispatch will remove them.
    // excluded-from-source: the reported quantity does not, so they are added before the dispatch removes them again.
    group.openingQty = convention === 'excluded-from-source' ? group.lotQty.add(need) : group.lotQty
  }
  for (const [key, list] of [...transferGroups.entries()].sort((a, b) => cmp(a[0], b[0]))) {
    const ordered = [...list].sort((a, b) => cmp(a.key, b.key))
    run.transferOutputs.push({
      key,
      rows: ordered.map((l) => [`${prefix}${key}`, l.from, l.to, 'IN_TRANSIT', l.sku, fmt(l.outstanding), l.notes]),
    })
  }
}

// ---------------------------------------------------------------------------
// Purchase orders (outstanding quantity only)
// ---------------------------------------------------------------------------

function loadPurchaseOrders(run: Run): void {
  const { config } = run
  // A discount column that the map leaves unread (for example a constant "0" given for lineDiscountPercent while the file still has a Discount (%) header)
  // would load every discounted line at its gross price without a word: it blocks the run.
  for (const header of run.input.datasets['purchase-order-lines']?.unmappedHeaders ?? []) {
    if (DISCOUNT_HEADER_PATTERN.test(header)) run.find('ERROR', 'DISCOUNT_COLUMN_NOT_READ', `the purchase-order file has a discount column ${JSON.stringify(header)} that the column map does not read; map it to lineDiscountPercent (an unread discount would load discounted lines at their gross price)`, 'purchase-order-lines')
  }
  const prefix = config.purchaseOrderKeyPrefix
  type Line = {
    row: CanonRow
    orderKey: string
    sku: string
    key: string
    supplierName: string
    currency: string
    fxText: string
    /** The order's created day (YYYY-MM-DD) for a foreign order, whose rate was looked up at its end; '' for a base-currency order. */
    createdOn: string
    warehouse: string
    pricesIncludeVat: string
    supplierRef: string
    expectedDelivery: string
    notes: string
    taxRateName: string
    taxRateValue: string
    qty: Dec
    /** The price as the export states it (before the line discount). */
    unitCost: Dec
    /** The line discount percent as written ("15" for 15%), '' when the line has none. */
    discountPercent: string
    /** The amount the discount takes off the line (qty x unitCost x percent, the purchase-order form's own rule), a non-negative Dec; 0 without a discount. */
    discountAmount: Dec
    ordered: Dec
    /** The order's own shipping/discount as one net amount (null = none), its description and 'SHIPPING' or ''. */
    cost: Dec | null
    costDescription: string
    costKind: string
    /** The pack the line was ordered in ('' for pieces) and how many pieces it holds; qty and unitCost are per piece either way. */
    purchaseUnit: string
    purchaseUnitFactor: string
  }
  // Orders of which some line is not loaded at its full ordered quantity: partly or fully received, closed, or excluded.
  const partOrders = new Set<string>()
  // The same purchase order line twice would DOUBLE the outstanding quantity. A line is identified by order, SKU and (when the export
  // has one) line number; two rows with the same identity are either an exported-twice row or a conflict, and either way all are rejected.
  //
  // THE ORDER OF THE LINE FILTERS (owner ruling 2026-10-25), top to bottom, each line meeting the first filter that decides it:
  //   1. Non-open lines are set aside FIRST, before the duplicate check: a line whose status is CLOSED or CANCELLED (after the status value map), or whose
  //      ordered quantity is not above its received quantity (fully or over received), takes no part in the duplicate check. It is reported further down as
  //      NOT_OPEN, FULLY_RECEIVED or OVER_RECEIVED, never as a duplicate. A finished line repeated in the export cannot block the run.
  //   2. The duplicate check (DUPLICATE_PO_LINE / DUPLICATE_PO_LINE_CONFLICT), over OPEN lines only: a repeated open line still refuses every copy.
  //   3. The loop below: the order key and supplier checks, then a fully or over received line of an OPEN order is set aside (FULLY_RECEIVED, or with the sub-codes
  //      FULLY_RECEIVED_SKU_NOT_VALID / FULLY_RECEIVED_COST_NOT_VALID when its SKU or unit cost would have been refused, or OVER_RECEIVED) BEFORE its SKU and unit cost are judged;
  //      then the SKU, duplicates, status, quantities, unit cost and the rest, then NOT_OPEN, the discount guard, the product, the supplier and the rate.
  // A line whose status or quantities cannot be read is not "known non-open", so it stays in the duplicate check and is rejected for its bad value as before.
  const notOpenBeforeDuplicateCheck = (row: CanonRow): boolean => {
    const v = row.values
    const status = v.status === '' ? 'OPEN' : v.status.toUpperCase()
    if (status === 'CLOSED' || status === 'CANCELLED') return true
    if (status !== 'OPEN') return false
    const ordered = parseDecimal(v.qtyOrdered, 'qtyOrdered', NUMERIC_LIMITS.lineQty)
    const received = parseDecimal(v.qtyReceived, 'qtyReceived', NUMERIC_LIMITS.lineQty)
    return ordered.ok && received.ok && ordered.value.sub(received.value).lte(0)
  }
  const dupInfo = new Map<CanonRow, { exact: boolean; count: number }>()
  const byIdentity = new Map<string, CanonRow[]>()
  for (const row of run.rows('purchase-order-lines')) {
    const parsed = parseSku(row.values.sku)
    if (row.values.orderKey === '' || !parsed.ok) continue
    if (notOpenBeforeDuplicateCheck(row)) continue
    const identity = [row.values.orderKey, parsed.key].join('\u0000')
    byIdentity.set(identity, [...(byIdentity.get(identity) ?? []), row])
  }
  // An order that repeats a SKU is only unambiguous when EVERY such row carries a non-blank line number and no two share one. A blank
  // (or whitespace, or zero-width) line number on any of them cannot make it distinct from the others.
  for (const list of byIdentity.values()) {
    if (list.length < 2) continue
    const tokens = list.map((r) => idToken(r.values.lineNo))
    const anyBlank = tokens.some((tok) => tok === '')
    const tokenCount = new Map<string, number>()
    for (const tok of tokens) tokenCount.set(tok, (tokenCount.get(tok) ?? 0) + 1)
    const bad = list.filter((_, i) => anyBlank || (tokenCount.get(tokens[i]) ?? 0) > 1)
    const exact = new Set(bad.map((r) => JSON.stringify({ ...r.values, lineNo: '' }))).size === 1
    for (const row of bad) dupInfo.set(row, { exact, count: list.length })
  }
  const candidates: Line[] = []
  const fullyReceivedOrders = new Map<string, { open: number; closed: number }>()
  for (const row of run.rows('purchase-order-lines')) {
    const v = row.values
    const sku = parseSku(v.sku)
    const label = `${v.orderKey}/${sku.ok ? sku.sku : v.sku}`
    const reject = (code: string, reason: string) => run.add('purchase-order-lines', row.line, label, 'REJECTED', code, reason)
    const tally = fullyReceivedOrders.get(v.orderKey) ?? { open: 0, closed: 0 }
    fullyReceivedOrders.set(v.orderKey, tally)
    if (v.orderKey === '') { reject('MISSING_KEY', 'orderKey is empty (an empty key would load every line as its own purchase order)'); continue }
    if (hasInvisibleKeyChars(v.orderKey)) { reject('KEY_HAS_INVISIBLE_CHARS', 'orderKey contains a control, space-like or zero-width character, which makes visually equal references differ'); continue }
    if (v.orderKey.startsWith('#')) { reject('KEY_STARTS_WITH_HASH', 'the importers\' CSV reader silently skips a row whose first value starts with "#"'); continue }
    if (v.supplierName === '') { reject('MISSING_SUPPLIER', 'supplierName is empty'); continue }
    // A FULLY (or over) RECEIVED line of an open order is SET ASIDE FIRST, before the SKU and unit cost are judged: nothing of it is loaded, so a SKU the catalogue no
    // longer lists or a price the importer could not hold must not block the run. It is still counted, with the reason it would otherwise have been refused for.
    if ((v.status === '' ? 'OPEN' : v.status.toUpperCase()) === 'OPEN') {
      const orderedEarly = parseDecimal(v.qtyOrdered, 'qtyOrdered', NUMERIC_LIMITS.lineQty)
      const receivedEarly = parseDecimal(v.qtyReceived, 'qtyReceived', NUMERIC_LIMITS.lineQty)
      if (orderedEarly.ok && receivedEarly.ok && orderedEarly.value.sub(receivedEarly.value).lte(0)) {
        const costEarly = parseDecimal(v.unitCostForeign, 'unitCostForeign', NUMERIC_LIMITS.unitCost)
        const over = orderedEarly.value.sub(receivedEarly.value).lt(0)
        if (over) run.find('WARNING', 'PO_OVER_RECEIVED', `order ${v.orderKey} line ${sku.ok ? sku.sku : v.sku}: received ${fmt(receivedEarly.value)} exceeds ordered ${fmt(orderedEarly.value)}; treated as nothing outstanding`, 'purchase-order-lines', [`${v.orderKey}/${sku.ok ? sku.sku : v.sku}`])
        partOrders.add(v.orderKey)
        const code = over ? 'OVER_RECEIVED' : !sku.ok ? 'FULLY_RECEIVED_SKU_NOT_VALID' : !costEarly.ok ? 'FULLY_RECEIVED_COST_NOT_VALID' : 'FULLY_RECEIVED'
        const note = !sku.ok ? ` (set aside without judging its SKU: ${sku.reason})` : !costEarly.ok ? ` (set aside without judging its unit cost: ${costEarly.reason})` : ''
        run.add('purchase-order-lines', row.line, label, 'EXCLUDED', code, `ordered and received quantities leave nothing outstanding (the received portion stays with the incumbent)${note}`)
        tally.closed++
        continue
      }
    }
    if (!sku.ok) { reject('BAD_SKU', sku.reason); continue }
    const dup = dupInfo.get(row)
    if (dup) {
      reject(dup.exact ? 'DUPLICATE_PO_LINE' : 'DUPLICATE_PO_LINE_CONFLICT', dup.exact
        ? `this order repeats SKU ${sku.sku} ${dup.count} times with identical data (ignoring the line number) and no distinct, non-blank line number on every one; it could be one line exported twice (the outstanding quantity would be doubled) or genuinely repeated. Map a line-number column to lineNo and fill it on every line`
        : `order ${v.orderKey} has ${dup.count} rows for SKU ${sku.sku} with different data and no distinct, non-blank line number on every one; which is right cannot be decided. Map a line-number column to lineNo and fill it on every line`)
      continue
    }
    const status = v.status === '' ? 'OPEN' : v.status.toUpperCase()
    if (!['OPEN', 'CLOSED', 'CANCELLED'].includes(status)) { reject('BAD_STATUS', `status ${JSON.stringify(v.status)} is not OPEN, CLOSED or CANCELLED (map the source's names in valueMaps.status)`); continue }
    const ordered = parseDecimal(v.qtyOrdered, 'qtyOrdered', NUMERIC_LIMITS.lineQty)
    if (!ordered.ok) { reject('BAD_QTY', ordered.reason); continue }
    const received = parseDecimal(v.qtyReceived, 'qtyReceived', NUMERIC_LIMITS.lineQty)
    if (!received.ok) { reject('BAD_QTY', received.reason); continue }
    const cost = parseDecimal(v.unitCostForeign, 'unitCostForeign', NUMERIC_LIMITS.unitCost)
    if (!cost.ok) { reject('BAD_UNIT_COST', cost.reason); continue }
    let warehouse = ''
    if (v.destinationWarehouseCode !== '') {
      const w = parseWarehouse(v.destinationWarehouseCode, 'destinationWarehouseCode')
      if (!w.ok) { reject('BAD_WAREHOUSE', w.reason); continue }
      warehouse = w.code
    }
    const vat = parseBool(v.pricesIncludeVat)
    if (vat === null) { reject('BAD_BOOLEAN', `pricesIncludeVat ${JSON.stringify(v.pricesIncludeVat)} is not TRUE/FALSE`); continue }
    if (v.expectedDelivery !== '' && parseIsoDate(v.expectedDelivery) === null) { reject('BAD_DATE', `expectedDelivery ${JSON.stringify(v.expectedDelivery)} is not YYYY-MM-DD`); continue }
    if (v.taxRateName !== '' && v.taxRateValue !== '') {
      reject('TAX_NAME_AND_VALUE', `the line gives both a tax rate name (${JSON.stringify(v.taxRateName)}) and a value (${v.taxRateValue}); the importer resolves the NAME first and falls back to the value, and this tool cannot read IMS's named rates to show they agree. Give one or the other`)
      continue
    }
    let taxRateValue = ''
    if (v.taxRateValue !== '') {
      const t = parseDecimal(v.taxRateValue, 'taxRateValue', { maxIntDigits: 3, maxDp: 6 })
      if (!t.ok) { reject('BAD_TAX_RATE', t.reason); continue }
      taxRateValue = fmt(t.value)
      const asFraction = t.value.gt(1) ? t.value.div(100) : t.value
      if (asFraction.decimalPlaces() > NUMERIC_LIMITS.taxFraction.maxDp) {
        reject('TAX_RATE_PRECISION', `taxRateValue ${v.taxRateValue} is ${fmt(asFraction)} as a fraction, which has more than ${NUMERIC_LIMITS.taxFraction.maxDp} decimal places; the order stores the rate at 4 (Decimal(5,4)) while computing tax from the unrounded value`)
        continue
      }
      if (config.maxPurchaseTaxRate !== null && asFraction.gt(new D(config.maxPurchaseTaxRate))) {
        reject('TAX_RATE_ABOVE_DECLARED_MAX', `taxRateValue ${v.taxRateValue} is ${fmt(asFraction)} as a fraction, above the declared maxPurchaseTaxRate ${config.maxPurchaseTaxRate}`)
        continue
      }
    }

    if (status !== 'OPEN') {
      partOrders.add(v.orderKey)
      tally.closed++
      run.add('purchase-order-lines', row.line, label, 'EXCLUDED', 'NOT_OPEN', `status ${status}: not an open purchase order`)
      continue
    }
    // Nothing-outstanding lines (fully or over received) were set aside above, before the SKU and cost checks, so a line that reaches here has a quantity still to receive.
    const outstanding = ordered.value.sub(received.value)
    // THE LINE DISCOUNT IS CARRIED INTO IMS (owner ruling 2026-12-17; it replaces the 2026-10-26 refusal). The export's per-line Discount (%) is a percentage of the
    // line's value at the stated price. The purchase-orders file keeps the GROSS price in unitCostForeign and carries the discount beside it as lineDiscountStr ("15%") and
    // lineDiscountForeign (the amount, computed by the purchase-order form's own rule over the OUTSTANDING quantity, which is the quantity the line is loaded at), exactly the
    // two cells the importer reads and createPurchaseOrder turns into the net unit cost. Only a line that is actually imported (open, quantity outstanding) is judged:
    // a received or closed line is not loaded, so its discount changes nothing. A blank discount is 0. A value that is not a number from 0 to 100 is BAD_DISCOUNT.
    let discountPercent = ''
    let discountAmount = new D(0)
    if (v.lineDiscountPercent.trim() !== '') {
      const discount = parseDecimal(v.lineDiscountPercent, 'lineDiscountPercent', { maxIntDigits: 3, maxDp: 6 })
      if (!discount.ok) { reject('BAD_DISCOUNT', discount.reason); continue }
      if (discount.value.gt(100)) { reject('BAD_DISCOUNT', `lineDiscountPercent ${JSON.stringify(v.lineDiscountPercent)} is above 100`); continue }
      if (!discount.value.isZero()) {
        discountPercent = fmt(discount.value)
        discountAmount = new D(parseDiscountInput(`${discountPercent}%`, Number(outstanding.toFixed()) * Number(cost.value.toFixed())).toFixed(4))
      }
    }

    if (received.value.gt(new D(0))) partOrders.add(v.orderKey)
    let orderCost: Dec | null = null
    const costDescription = v.orderCostDescription.trim()
    const costKind = v.orderCostKind.trim().toUpperCase()
    if (v.orderCostForeign.trim() !== '') {
      const parsed = parseDecimal(v.orderCostForeign, 'orderCostForeign', { maxIntDigits: NUMERIC_LIMITS.orderValue.maxIntDigits, maxDp: 4 })
      if (!parsed.ok || !parsed.value.gt(new D(0))) { reject('BAD_ORDER_COST', parsed.ok ? 'orderCostForeign must be above zero' : parsed.reason); continue }
      if (costDescription === '') { reject('BAD_ORDER_COST', 'orderCostForeign has no orderCostDescription'); continue }
      if (costKind !== '' && costKind !== 'SHIPPING') { reject('BAD_ORDER_COST', `orderCostKind ${JSON.stringify(v.orderCostKind)} is not SHIPPING or blank`); continue }
      orderCost = parsed.value
    } else if (costDescription !== '' || costKind !== '') { reject('BAD_ORDER_COST', 'orderCostDescription or orderCostKind is filled without orderCostForeign'); continue }

    const purchaseUnit = v.purchaseUnit.trim()
    let purchaseUnitFactor = ''
    if (purchaseUnit !== '' || v.purchaseUnitFactor.trim() !== '') {
      const factor = parseDecimal(v.purchaseUnitFactor, 'purchaseUnitFactor', NUMERIC_LIMITS.lineQty)
      if (purchaseUnit === '' || !factor.ok || !factor.value.gt(new D(0))) { reject('BAD_PURCHASE_UNIT', 'purchaseUnit and purchaseUnitFactor go together, and the factor is a number above zero'); continue }
      purchaseUnitFactor = fmt(factor.value)
    }

    const res = resolveProduct(run, sku.key)
    if (res.kind === 'excluded') partOrders.add(v.orderKey)
    if (res.kind === 'excluded') { run.add('purchase-order-lines', row.line, label, 'EXCLUDED', 'EXCLUDED_BY_LIST', `SKU is on the accepted exclusion list: ${res.reason}`); continue }
    const problem = skuProblem(res, `SKU ${sku.sku}`)
    if (problem) { reject(problem.code, problem.reason); continue }
    if (res.kind !== 'ok') continue
    trackSku(run, 'purchase-order-lines', sku, res.sku)
    if (res.lifecycle !== null && !isPurchasableProductStatus(res.lifecycle as ProductLifecycleStatus)) { reject('PRODUCT_NOT_PURCHASABLE', `SKU ${sku.sku} will be created as ${res.lifecycle}; createPurchaseOrder only accepts ACTIVE, DRAFT or COMPONENT products`); continue }
    if (res.type === 'KIT' || res.type === 'VARIABLE') { reject('TYPE_CANNOT_BE_PURCHASED', `SKU ${sku.sku} is ${res.type}; it can never be received into stock`); continue }

    // THE ORDER'S CURRENCY IS ITS SUPPLIER'S (owner ruling 2026-10-25). The Qoblex Incoming report has no currency column, and the pinned map carries no
    // supplier-to-currency table: the currency is that of the supplier row with the same name in THIS run's suppliers dataset, matched the way the
    // purchase-order importer matches (trimmed, upper-cased: app/actions/import.ts supplierMap) after the suppliers' own collision rules in loadSuppliers
    // (a colliding or rejected supplier is SUPPLIER_ROW_REJECTED). A supplier that is not in that dataset (an IMS-only supplier's currency is not known here)
    // is SUPPLIER_NOT_IN_FILE. An order whose currency differs from its supplier's therefore cannot arise (it is not refused, because it cannot exist).
    const supplierName = v.supplierName.normalize('NFC').trim()
    const supplierKey = supplierName.toUpperCase()
    if (run.supplierStatus.get(supplierKey) === 'rejected') { reject('SUPPLIER_ROW_REJECTED', `supplier ${JSON.stringify(supplierName)}'s row in the suppliers dataset was rejected`); continue }
    const inFile = run.suppliers.get(supplierKey)
    if (!inFile) { reject('SUPPLIER_NOT_IN_FILE', `supplier ${JSON.stringify(supplierName)} is not in the suppliers dataset of this run; the order's currency is its supplier's, read from that dataset`); continue }
    const currency = (inFile.cells.currency ?? '').trim().toUpperCase()
    if (!/^[A-Z]{3}$/.test(currency)) { reject('SUPPLIER_CURRENCY_MISSING', `supplier ${JSON.stringify(inFile.name)} has no usable currency in the suppliers dataset (after the supplier currency rule this cannot happen)`); continue }
    let fxText = '1'
    let fxCreatedOn = ''
    if (currency !== config.baseCurrency) {
      // A foreign order's rate comes ONLY from fx_rates (epic one-fx): the central rule over the supplied ims-fx-rates rows at the end of the order's created day.
      if (v.createdOn === '') { reject('MISSING_CREATED_DATE', `the order has no created date, so its ${currency} rate cannot be looked up`); continue }
      const createdMs = parseIsoDate(v.createdOn)
      if (createdMs === null) { reject('BAD_DATE', `createdOn ${JSON.stringify(v.createdOn)} is not YYYY-MM-DD`); continue }
      if (!run.has('ims-fx-rates')) { reject('FX_RATES_NOT_SUPPLIED', `the order is in ${currency} and no ims-fx-rates list was supplied; a rate is only ever read from fx_rates, never from a file or defaulted`); continue }
      let found: Dec
      try {
        found = new D(selectFxRateFromRows(run.imsFxRates, { baseCurrency: config.baseCurrency, currency, asOf: endOfBusinessDateUtc(new Date(createdMs)) }).rate.toFixed())
      } catch (error) {
        if (!isMissingFxRateError(error)) throw error
        reject(error.reason === 'no_rate' ? 'FX_RATE_MISSING' : 'FX_RATE_UNUSABLE', `${error.message} (order created ${v.createdOn})`)
        continue
      }
      const parsed = parseDecimal(found.toFixed(), 'fxRateToBase', NUMERIC_LIMITS.fx)
      if (!parsed.ok) { reject('FX_RATE_UNUSABLE', `the stored ${currency} rate cannot be used: ${parsed.reason}`); continue }
      fxText = fmt(parsed.value)
      fxCreatedOn = v.createdOn
    }
    tally.open++
    candidates.push({
      row, orderKey: v.orderKey, sku: res.sku, key: sku.key, supplierName: inFile.name, currency, fxText, createdOn: fxCreatedOn, warehouse,
      pricesIncludeVat: vat, supplierRef: v.supplierRef, expectedDelivery: v.expectedDelivery, notes: v.notes,
      taxRateName: v.taxRateName, taxRateValue, qty: outstanding, unitCost: cost.value, discountPercent, discountAmount, ordered: ordered.value,
      cost: orderCost, costDescription, costKind, purchaseUnit, purchaseUnitFactor,
    })
  }
  run.poOrdersNothingOutstanding = [...fullyReceivedOrders.values()].filter((t) => t.open === 0 && t.closed > 0).length

  const byOrder = new Map<string, Line[]>()
  for (const c of candidates) byOrder.set(c.orderKey, [...(byOrder.get(c.orderKey) ?? []), c])
  const zeroCostPoLines: string[] = []
  for (const [orderKey, list] of [...byOrder.entries()].sort((a, b) => cmp(a[0], b[0]))) {
    const shapes = new Set(list.map((l) => JSON.stringify([l.supplierName.toUpperCase(), l.currency, l.fxText, l.createdOn, l.warehouse, l.pricesIncludeVat, l.supplierRef, l.expectedDelivery, l.notes, l.taxRateName, l.taxRateValue, l.cost?.toFixed() ?? '', l.costDescription, l.costKind])))
    if (shapes.size > 1) {
      for (const l of list) run.add('purchase-order-lines', l.row.line, `${orderKey}/${l.sku}`, 'REJECTED', 'INCONSISTENT_ORDER_FIELDS', 'open lines of one orderKey differ in supplier, currency, fx rate, warehouse, VAT flag, supplier reference, delivery date, notes, tax rate or order cost; the importer refuses such an order')
      continue
    }
    // THE ORDER COST ON A PART-RECEIVED ORDER IS NOT GUESSED AT. Only the outstanding quantity is loaded, and the received goods are already in opening stock at Qoblex's own
    // average cost: how much of the shipping or discount that cost holds is not known, so neither the whole amount nor a share of it can be put on the order.
    if (list[0].cost !== null && partOrders.has(orderKey)) {
      for (const l of list) run.add('purchase-order-lines', l.row.line, `${orderKey}/${l.sku}`, 'REJECTED', 'ORDER_COST_ON_PART_OF_ORDER', `the order has its own shipping or discount (${fmt(list[0].cost)}) and is not loaded whole (a line is partly or fully received, closed or excluded): how much of it belongs to the goods still to come is a decision, not a rule`)
      continue
    }
    const fx = new D(list[0].fxText)
    const taxRate = new D(config.maxPurchaseTaxRate ?? '0')
    // the order's value is the DISCOUNTED net: what the importer stores (quantity x price less the line discount)
    const subtotalForeign = sum(list.map((l) => l.qty.mul(l.unitCost).sub(l.discountAmount)))
    const grossForeign = subtotalForeign.mul(new D(1).add(taxRate)).add(list[0].cost ?? new D(0))
    const grossBase = grossForeign.div(fx)
    if (
      exceedsIntDigits(grossForeign, NUMERIC_LIMITS.orderValue.maxIntDigits)
      || exceedsIntDigits(grossBase, NUMERIC_LIMITS.orderValue.maxIntDigits)
      || list.some((l) => exceedsIntDigits(l.unitCost.div(fx), NUMERIC_LIMITS.unitCostBaseColumn.maxIntDigits)) // the gross price is the larger figure, so judging it covers the net unit cost
    ) {
      for (const l of list) run.add('purchase-order-lines', l.row.line, `${orderKey}/${l.sku}`, 'REJECTED', 'ORDER_VALUE_OUT_OF_RANGE', `the order's value (${fmt(grossForeign)} foreign, ${fmt(grossBase)} base, at the declared worst-case tax rate ${config.maxPurchaseTaxRate}) or a base unit cost is beyond what the purchase order columns can hold (14 integer digits for totals, 12 for a unit cost)`)
      continue
    }
    for (const l of list) run.add('purchase-order-lines', l.row.line, `${orderKey}/${l.sku}`, 'EMITTED', 'PO_LINE', 'outstanding quantity is in the purchase-orders import file')
    for (const l of list) if (l.warehouse) run.warehouses.add(l.warehouse)
    // L5: a 100% discount loads a zero-cost line (the importer stores a net unit cost of 0): a warning the operator must accept by name, like zero-cost opening stock.
    for (const l of list) if (l.discountPercent !== '' && l.discountAmount.gte(l.qty.mul(l.unitCost))) zeroCostPoLines.push(zeroCostPoLineKey(`${prefix}${orderKey}`, l.sku))
    const ordered = [...list].sort((a, b) => cmp(a.key, b.key) || cmp(fmt(a.qty), fmt(b.qty)) || cmp(a.unitCost.toFixed(), b.unitCost.toFixed()) || cmp(a.discountAmount.toFixed(), b.discountAmount.toFixed()))
    run.poOutputs.push({
      key: orderKey,
      rows: ordered.map((l) => {
        const cells: Record<string, string> = {
          orderKey: `${prefix}${orderKey}`, supplierName: l.supplierName, currency: l.currency, fxRateToBase: l.fxText,
          destinationWarehouseCode: l.warehouse, sku: l.sku, qty: fmt(l.qty), unitCostForeign: fmt(l.unitCost),
          lineDiscountForeign: l.discountPercent === '' ? '' : fmt(l.discountAmount), lineDiscountStr: l.discountPercent === '' ? '' : `${l.discountPercent}%`,
          taxRateName: l.taxRateName, taxRateValue: l.taxRateValue, pricesIncludeVat: l.pricesIncludeVat,
          supplierRef: l.supplierRef, expectedDelivery: l.expectedDelivery, notes: l.notes, createdOn: l.createdOn,
          orderCostForeign: l.cost === null ? '' : fmt(l.cost), orderCostDescription: l.costDescription, orderCostKind: l.costKind,
          purchaseUnit: l.purchaseUnit, purchaseUnitFactor: l.purchaseUnitFactor,
        }
        return IMPORT_TARGETS['purchase-orders'].headers.map((h) => cells[h] ?? '')
      }),
    })
  }
  if (zeroCostPoLines.length > 0) {
    run.find('WARNING', 'ZERO_COST_PO_LINE', 'purchase-order line(s) with a 100% discount load at a net unit cost of zero (the importer accepts it, the stock would be valued at zero): confirm the discount in Qoblex and accept each line in the apply manifest acceptZeroCostPoLines', 'purchase-order-lines', zeroCostPoLines.sort())
  }
}

// ---------------------------------------------------------------------------
// Coverage-only datasets, R14 and the zero / missing split
// ---------------------------------------------------------------------------

function loadCoverageDatasets(run: Run): void {
  const rowsOf = (name: DatasetName, target: Map<string, string>, withQty: boolean) => {
    let withoutSku = 0
    const variants = new Map<string, Set<string>>()
    for (const row of run.rows(name)) {
      const v = row.values
      if (v.sku === '') {
        run.add(name, row.line, '(no sku)', 'EXCLUDED', 'NO_SKU', 'the row has no SKU, so it cannot be matched to an IMS product')
        withoutSku++
        continue
      }
      const sku = parseSku(v.sku)
      if (!sku.ok) { run.add(name, row.line, v.sku, 'REJECTED', 'BAD_SKU', sku.reason); continue }
      if (withQty) {
        const qty = parseDecimal(v.qty, 'qty', NUMERIC_LIMITS.stockQty)
        if (!qty.ok) { run.add(name, row.line, sku.sku, 'REJECTED', 'BAD_QTY', qty.reason); continue }
        run.wmsQty.set(sku.key, (run.wmsQty.get(sku.key) ?? new D(0)).add(qty.value))
      }
      if (!target.has(sku.key)) target.set(sku.key, sku.sku)
      variants.set(sku.key, (variants.get(sku.key) ?? new Set<string>()).add(sku.sku))
      run.add(name, row.line, sku.sku, 'EMITTED', 'COVERAGE_ROW', 'used by the coverage check')
    }
    const clashing = [...variants.values()].filter((set) => set.size > 1).map((set) => [...set].sort(cmp).join(' / '))
    if (clashing.length > 0) run.find('WARNING', 'SKU_CASE_VARIANTS_IN_SOURCE', `${name} spells ${clashing.length} SKU(s) in more than one letter case; they are treated as one SKU for coverage`, name, clashing)
    if (withoutSku > 0) run.find('WARNING', 'COVERAGE_ROW_WITHOUT_SKU', `${name} has ${withoutSku} row(s) without a SKU; they cannot take part in the coverage check`, name)
  }
  rowsOf('wms-products', run.wmsSkus, false)
  rowsOf('wms-stock', run.wmsSkus, true)
  rowsOf('woo-products', run.wooSkus, false)
}

interface CoverageResult {
  patterns: Array<{ pattern: string; count: number; skus: string[] }>
  notLoaded: string[]
  excludedAccepted: string[]
}

function computeCoverage(run: Run): CoverageResult {
  const q = new Map<string, string>()
  for (const [key, sku] of run.catAnyParsed) q.set(key, sku)
  const sources: Array<[string, Map<string, string>]> = [
    ['Q', q],
    ['L', run.wmsSkus],
    ['W', run.wooSkus],
    ['I', new Map([...run.ims.entries()].map(([k, v]) => [k, v.sku]))],
  ]
  const display = new Map<string, string>()
  for (const [, map] of sources) for (const [key, sku] of map) if (!display.has(key)) display.set(key, sku)
  const patterns = new Map<string, string[]>()
  for (const key of [...display.keys()].sort(cmp)) {
    const pattern = sources.filter(([, map]) => map.has(key)).map(([label]) => label).join('+')
    patterns.set(pattern, [...(patterns.get(pattern) ?? []), display.get(key)!])
  }
  const loaded = new Set<string>([...run.cat.keys(), ...run.ims.keys()])
  const notLoaded: string[] = []
  const excludedAccepted: string[] = []
  const subjects = new Set<string>([...q.keys(), ...run.wmsSkus.keys(), ...run.wooSkus.keys()])
  for (const key of [...subjects].sort(cmp)) {
    if (loaded.has(key)) continue
    if (run.exclusions.has(key)) {
      excludedAccepted.push(display.get(key)!)
      continue
    }
    const where = sources.filter(([label, map]) => label !== 'I' && map.has(key)).map(([label]) => label).join('+')
    notLoaded.push(`${display.get(key)!} (${where})`)
  }
  return {
    patterns: [...patterns.entries()].sort((a, b) => cmp(a[0], b[0])).map(([pattern, skus]) => ({ pattern, count: skus.length, skus })),
    notLoaded,
    excludedAccepted,
  }
}

function checkCoverage(run: Run): CoverageResult | null {
  const anyCoverage = run.has('products') || run.has('wms-products') || run.has('wms-stock') || run.has('woo-products')
  if (!anyCoverage) return null
  if (!run.has('products') && (run.has('wms-products') || run.has('wms-stock') || run.has('woo-products'))) {
    run.find('ERROR', 'R14_NEEDS_CATALOGUE', '3PL (WMS) or WooCommerce SKUs were supplied but the Qoblex products dataset was not: four-way SKU coverage cannot be established', 'products')
    return null
  }
  const result = computeCoverage(run)
  if (result.notLoaded.length > 0) {
    run.find('ERROR', 'R14_SKU_NOT_LOADED', `${result.notLoaded.length} SKU(s) exist in Qoblex, the 3PL (WMS) or WooCommerce but will not exist in IMS and are not on the exclusion list (R14 must have zero one-sided SKUs). Fix the data or add a reasoned exclusion.`, undefined, result.notLoaded)
  }
  const everything = new Set<string>([...run.catAnyParsed.keys(), ...run.wmsSkus.keys(), ...run.wooSkus.keys(), ...run.ims.keys(), ...run.variantParentKeys])
  const stale = [...run.exclusions.entries()].filter(([key]) => !everything.has(key)).map(([, v]) => v.sku)
  if (stale.length > 0) run.find('WARNING', 'STALE_EXCLUSION', 'SKU(s) on the exclusion list appear in no input: the exclusion does nothing', 'sku-exclusions', stale)
  const staleNonStock = [...run.nonStockDecisions.entries()].filter(([key]) => !everything.has(key)).map(([, sku]) => sku)
  if (staleNonStock.length > 0) run.find('WARNING', 'STALE_NON_STOCK_DECISION', 'SKU(s) on the non-stock-skus list appear in no input: the decision does nothing', 'non-stock-skus', staleNonStock)
  const sourceKeys = new Set<string>([...run.catAnyParsed.keys(), ...run.wmsSkus.keys(), ...run.wooSkus.keys()])
  const imsOnly = [...run.ims.entries()].filter(([key]) => !sourceKeys.has(key)).map(([, v]) => v.sku)
  if (imsOnly.length > 0) run.find('WARNING', 'IMS_ONLY_SKU', 'SKU(s) already in IMS are in none of Qoblex, the 3PL (WMS) or WooCommerce', 'ims-skus', imsOnly)
  return result
}

interface StockSplit {
  zero: string[]
  missing: Array<{ sku: string; holdsStockElsewhere: boolean | null; wmsQty: string | null }>
}

/**
 * The extract can fail a SKU in two different ways and they must never be merged:
 *   ZERO    the extract has a row for it and it says zero (OD-2: nothing to load, expected);
 *   MISSING the extract has no row for it at all (the extract is incomplete, and if the SKU holds stock elsewhere that is a defect).
 */
function splitZeroAndMissing(run: Run): StockSplit | null {
  if (!run.has('stock-lots') || !run.has('products')) return null
  const expected = [...run.cat.values()].filter((entry) => STOCK_BEARING_TYPES.has(entry.type))
  const positive = new Set([...run.stockGroups.values()].map((g) => g.key))
  const zero: string[] = []
  const missing: StockSplit['missing'] = []
  const haveWms = run.has('wms-stock')
  for (const entry of expected.sort((a, b) => cmp(a.key, b.key))) {
    const stated = run.stockStated.has(entry.key)
    if (run.zeroStated.has(entry.key) && !positive.has(entry.key) && !run.stockRejected.has(entry.key)) zero.push(entry.sku)
    if (!stated) {
      const qty = run.wmsQty.get(entry.key) ?? new D(0)
      missing.push({
        sku: entry.sku,
        holdsStockElsewhere: haveWms ? qty.gt(0) : null,
        wmsQty: haveWms ? fmt(qty) : null,
      })
    }
  }
  const dangerous = missing.filter((m) => m.holdsStockElsewhere === true)
  if (dangerous.length > 0) {
    run.find('ERROR', 'MISSING_SKU_HOLDS_STOCK', `${dangerous.length} SKU(s) are missing from the Qoblex stock extract but hold stock in the 3PL (WMS): the extract is incomplete and those balances would not be loaded`, 'stock-lots', dangerous.map((m) => `${m.sku} (3PL ${m.wmsQty})`))
  }
  const quiet = missing.filter((m) => m.holdsStockElsewhere !== true)
  if (quiet.length > 0) {
    run.find('WARNING', 'MISSING_FROM_STOCK_EXTRACT', `${quiet.length} stock-bearing SKU(s) have no row in the Qoblex stock extract${haveWms ? ' (and no stock in the 3PL)' : ' (3PL stock was not supplied, so whether they hold stock elsewhere is UNKNOWN)'}. This is different from a stated zero.`, 'stock-lots', quiet.map((m) => m.sku))
  }
  if (haveWms) {
    const zeroButHeld = zero.filter((sku) => (run.wmsQty.get(skuKey(sku)) ?? new D(0)).gt(0))
    if (zeroButHeld.length > 0) run.find('WARNING', 'ZERO_IN_QOBLEX_STOCK_IN_WMS', 'SKU(s) show zero on hand in the Qoblex extract but hold stock in the 3PL (reconciliation R1/R2 will not pass for them)', 'stock-lots', zeroButHeld)
  }
  return { zero, missing }
}

// ---------------------------------------------------------------------------
// Emission
// ---------------------------------------------------------------------------

function productSortGroup(entry: CatEntry, depthOf: (key: string) => number): number {
  if (entry.type === 'VARIANT') return 1
  if (RECIPE_TYPES.has(entry.type)) return 2 + depthOf(entry.key)
  return 0
}

function emitProducts(run: Run): string[][] {
  const depthCache = new Map<string, number>()
  const depthOf = (key: string): number => {
    const cached = depthCache.get(key)
    if (cached !== undefined) return cached
    depthCache.set(key, 0)
    const parts = run.recipeComponents.get(key) ?? []
    const depth = parts.length === 0 ? 0 : 1 + Math.max(...parts.map((p) => (run.recipeComponents.has(p.componentKey) ? depthOf(p.componentKey) : 0)))
    depthCache.set(key, depth)
    return depth
  }
  const entries = [...run.cat.values()].sort((a, b) => productSortGroup(a, depthOf) - productSortGroup(b, depthOf) || cmp(a.key, b.key))
  const rows = entries.map((entry) => {
    const cells: Record<string, string> = { ...entry.cells, sku: entry.sku, name: entry.name, type: entry.type }
    if (entry.parentSku) cells.parentSku = run.cat.get(skuKey(entry.parentSku))?.sku ?? entry.parentSku
    const parts = run.recipeComponents.get(entry.key)
    if (parts) cells.components = parts.map((p) => `${run.cat.get(p.componentKey)?.sku ?? run.ims.get(p.componentKey)?.sku ?? p.componentSku}:${fmt(p.qty)}`).join(';')
    return IMPORT_TARGETS.products.headers.map((h) => cells[h] ?? '')
  })
  // Load order proof: a parent and every component must be in the same file or an earlier one, i.e. never LATER in the order.
  const position = new Map(entries.map((entry, index) => [entry.key, index]))
  for (const entry of entries) {
    const needed = [skuKey(entry.parentSku), ...(run.recipeComponents.get(entry.key) ?? []).map((p) => p.componentKey)].filter((k) => k !== skuKey(''))
    for (const dependency of needed) {
      const at = position.get(dependency)
      if (at !== undefined && at > position.get(entry.key)!) run.selfCheck.push(`products load order: ${entry.sku} comes before ${dependency}, which it depends on`)
    }
  }
  return rows
}

/** Reports spreadsheet-formula-looking cells in an import file; the file itself is never altered (see FORMULA_LEADING). */
function flagFormulaCells(run: Run, label: string, headers: readonly string[], rows: string[][], keyColumn: string): void {
  const keyAt = headers.indexOf(keyColumn)
  const hits: string[] = []
  for (const row of rows) {
    row.forEach((cell, index) => {
      if (FORMULA_LEADING.test(cell)) hits.push(`${label}:${headers[index]}:${row[keyAt]}`)
    })
  }
  if (hits.length > 0) {
    run.find('WARNING', 'FORMULA_LEADING_CELL', `${hits.length} cell(s) in the ${label} import file start with a character a spreadsheet reads as a formula (= + - @, tab, carriage return). The file is written exactly as the data is, because the importer must read it unchanged: do not open the import files in a spreadsheet and save them`, undefined, hits)
  }
}

function emitOpeningStock(run: Run): string[][] {
  const groups = [...run.stockGroups.values()].sort((a, b) => cmp(a.key, b.key) || cmp(a.warehouseCode, b.warehouseCode))
  return groups.map((g) => {
    const entry = run.cat.get(g.key)
    const value = g.average.mul(g.openingQty)
    const cells: Record<string, string> = {
      sku: g.sku, warehouseCode: g.warehouseCode, qty: fmt(g.openingQty), unitCostBase: fmtFixed(g.average, AVERAGE_COST_DP),
      productName: entry?.name ?? '', type: entry?.type ?? run.ims.get(g.key)?.type ?? '', stockUnit: entry?.cells.stockUnit ?? '',
      warehouseName: '', reserved: '0', available: fmt(g.openingQty), inventoryValueBase: fmt(value),
    }
    return IMPORT_TARGETS['opening-stock'].headers.map((h) => cells[h] ?? '')
  })
}

function emitUnits(target: ImporterTarget, units: ReadonlyArray<ReadonlyArray<readonly string[]>>, limits: ChunkLimits, run: Run): OutputFile[] {
  const header = IMPORT_TARGETS[target].headers
  const { chunks, oversizedUnits } = chunkUnits(header, units, limits)
  if (oversizedUnits.length > 0) {
    run.find('ERROR', 'GROUP_TOO_LARGE', `${oversizedUnits.length} ${target} group(s) cannot fit in one importer file (their lines must stay together)`, undefined, oversizedUnits.map(String))
  }
  const loadOrder = String(IMPORT_TARGETS[target].loadOrder).padStart(2, '0')
  return chunks.map((rows, index) => {
    assertWithinImporterLimits(header, rows, `${target} chunk ${index + 1}`)
    const content = serializeCsv(header, rows)
    return {
      name: `${loadOrder}-${target}-${String(index + 1).padStart(3, '0')}-of-${String(chunks.length).padStart(3, '0')}.csv`,
      target,
      chunk: index + 1,
      chunks: chunks.length,
      rows: rows.length,
      bytes: Buffer.byteLength(content, 'utf8'),
      sha256: createHash('sha256').update(content, 'utf8').digest('hex'),
      content,
    }
  })
}

/**
 * Round-trips every output through the importers' own CSV reader (`parseCsv`, lib/csv.ts) and compares it with this tool's
 * strict reader: the importers must see exactly the rows and values we meant (no row swallowed as a comment, none split, no
 * value trimmed differently).
 */
function verifyRoundTrip(files: OutputFile[], run: Run): void {
  for (const file of files) {
    const importerView = parseCsv(file.content)
    const strict = parseCsvStrict(file.content)
    const headers = IMPORT_TARGETS[file.target].headers
    if (strict.header.join(',') !== headers.join(',')) run.selfCheck.push(`${file.name}: header line is not the importer template header`)
    if (importerView.length !== file.rows || strict.rows.length !== file.rows) {
      run.selfCheck.push(`${file.name}: the importers' CSV reader sees ${importerView.length} rows, expected ${file.rows} (a row was swallowed or split)`)
      continue
    }
    strict.rows.forEach((record, index) => {
      strict.header.forEach((name, column) => {
        if (importerView[index][name] !== record.cells[column].trim()) run.selfCheck.push(`${file.name} row ${index + 1}: the importers would read column ${name} differently from what was written`)
      })
    })
  }
}

function verifyUniqueness(files: OutputFile[], run: Run): void {
  const keysOf = (target: ImporterTarget, columns: string[]): string[] => {
    const keys: string[] = []
    for (const file of files.filter((f) => f.target === target)) {
      for (const row of parseCsv(file.content)) keys.push(columns.map((c) => (row[c] ?? '').toUpperCase()).join('|'))
    }
    return keys
  }
  const report = (label: string, keys: string[]) => {
    const seen = new Set<string>()
    const dup = new Set<string>()
    for (const key of keys) (seen.has(key) ? dup : seen).add(key)
    if (dup.size > 0) run.selfCheck.push(`${label}: duplicate keys in the output: ${[...dup].sort(cmp).join(', ')}`)
  }
  report('products (sku)', keysOf('products', ['sku']))
  report('opening-stock (sku, warehouse)', keysOf('opening-stock', ['sku', 'warehouseCode']))
  report('suppliers (name)', keysOf('suppliers', ['name']))
}

function verifySingleCount(run: Run): void {
  const convention = run.config.inTransitConvention
  for (const g of run.stockGroups.values()) {
    const expected = convention === 'excluded-from-source' ? g.lotQty.add(g.inTransit) : g.lotQty
    if (!g.openingQty.eq(expected)) run.selfCheck.push(`in-transit single count: ${g.sku} in ${g.warehouseCode} opening ${fmt(g.openingQty)} != ${fmt(expected)}`)
    if (g.openingQty.sub(g.inTransit).lt(0)) run.selfCheck.push(`in-transit single count: ${g.sku} in ${g.warehouseCode} would go negative after dispatch`)
  }
}

// ---------------------------------------------------------------------------
// prepare()
// ---------------------------------------------------------------------------

export function prepare(input: PrepareInput): PrepareResult {
  const { config } = input
  if (!/^[A-Z]{3}$/.test(config.baseCurrency)) throw new ConfigError(`baseCurrency ${JSON.stringify(config.baseCurrency)} is not a 3-letter upper-case code`)
  const needsPrefix = (name: DatasetName, value: string | null, label: string) => {
    if (input.datasets[name] && (value === null || !/^[A-Za-z0-9][A-Za-z0-9_.-]*$/.test(value))) {
      throw new ConfigError(`${label} must be set (letters, digits, "-", "_" or "."; it is prefixed to every key so it cannot collide with IMS-generated references)`)
    }
  }
  needsPrefix('purchase-order-lines', config.purchaseOrderKeyPrefix, 'purchaseOrderKeyPrefix')
  needsPrefix('transfers', config.transferKeyPrefix, 'transferKeyPrefix')
  // Required when orders OR suppliers are supplied: the apply-time supplier tax rail holds every supplier's default tax rate to it (SUPPLIER_TAX_RATE_ABOVE_MAX).
  if (input.datasets['purchase-order-lines'] || input.datasets.suppliers) {
    const declared = config.maxPurchaseTaxRate
    if (declared === null || !/^(0(\.\d{1,6})?|1(\.0{1,6})?)$/.test(declared)) {
      throw new ConfigError('maxPurchaseTaxRate must be set to the highest purchase tax rate any IMS tax rate or supplier default could apply, as a fraction between 0 and 1 (for example "0.25"): the importer resolves tax rates by name inside IMS, which this tool cannot read, so it bounds every order, and the apply step holds every supplier\'s default tax rate, to this rate')
    }
  }
  if (input.datasets.transfers && config.inTransitConvention === null) {
    throw new ConfigError('inTransitConvention must be "counted-in-source" or "excluded-from-source" when transfers are supplied (see docs/first-load-input-spec.md, "In-transit stock")')
  }
  if (config.asOf !== null && parseIsoDate(config.asOf) === null) throw new ConfigError(`asOf ${JSON.stringify(config.asOf)} is not YYYY-MM-DD`)
  const limits = config.chunkLimits ?? DEFAULT_CHUNK_LIMITS

  const run = new Run(input)
  const recordsRead: Record<string, number> = {}
  for (const [name, dataset] of Object.entries(input.datasets) as Array<[DatasetName, IngestedDataset]>) {
    recordsRead[name] = dataset.recordsRead
    for (const rejection of dataset.rejected) {
      run.add(name, rejection.line, `line ${rejection.line}`, 'REJECTED', rejection.code, rejection.reason)
    }
    // A dropped ghost row that holds stock (a non-zero total or non-zero warehouse cells) is dropped all the same (owner ruling) but visibly: WARNING with SKU, locations and quantities. A genuinely zero ghost stays INFO.
    let ghostStock = 0
    for (const note of dataset.notes ?? []) {
      const holdsStock = note.code === 'GHOST_ROW_DROPPED' && note.zero === false
      if (holdsStock) ghostStock += 1
      // Only the stock-lots dataset loads stock: a products-dataset ghost row states the same quantity, but nothing is dropped from that dataset's own load (the stock-lots dataset reports its ghost row and its dropped stock).
      const lead = !holdsStock ? '' : name === 'stock-lots' ? 'STOCK DROPPED, the ghost row holds stock that is not loaded: ' : 'the ghost row states a quantity (this dataset loads no stock; the stock-lots dataset reports the stock it drops): '
      run.find(holdsStock ? 'WARNING' : 'INFO', note.code, `${name}: ${lead}${note.reason}${holdsStock ? '; check it against the typed row before the load' : ''}`, name, note.sku ? [note.sku] : undefined)
    }
    if (ghostStock > 0) run.find('WARNING', 'GHOST_ROW_DROPPED_STOCK_COUNT', name === 'stock-lots' ? `${name}: ${ghostStock} ghost row(s) holding stock (a non-zero total or non-zero warehouse quantities) were dropped and their stock is not loaded; each is listed above with its SKU, warehouse cells and quantity` : `${name}: ${ghostStock} ghost row(s) state a quantity (a non-zero total or non-zero warehouse quantities); this dataset loads no stock, the stock-lots dataset reports and drops it; each is listed above with its SKU and quantity`, name)
    const blankAsZero = (dataset.notes ?? []).filter((note) => note.code === 'BLANK_STOCK_AS_ZERO').length
    if (blankAsZero > 0) run.find('INFO', 'BLANK_STOCK_AS_ZERO_COUNT', `${name}: ${blankAsZero} stock row(s) stated no total and only blank or zero warehouse cells and were loaded as 0 on hand by the map's blankStockIsZero (owner ruling); each is listed above`, name)
    for (const replaced of dataset.superseded) run.add(name, replaced.line, replaced.key, 'EXCLUDED', 'SUPERSEDED_BY_LATER_FILE', replaced.reason)
  }

  loadSkuRenames(run)
  loadExclusions(run)
  loadLifecycleConfirmations(run)
  loadReadTimeDecisions(run)
  loadImsSkus(run)
  loadCatalogue(run)
  applyLifecycleFromWoo(run)
  applyLifecycleDecisions(run)
  loadRecipes(run)
  if (run.has('products')) checkRecipesPresent(run)
  loadImsSuppliers(run)
  loadImsTaxRates(run)
  loadImsFxRates(run)
  loadSuppliers(run)
  loadStock(run)
  loadTransfers(run)
  loadPurchaseOrders(run)
  reportNormalisation(run)
  loadCoverageDatasets(run)
  const coverage = checkCoverage(run)
  const split = splitZeroAndMissing(run)

  // ----- build output files (kept only when nothing blocks) -----
  const outputs: OutputFile[] = []
  if (run.has('suppliers')) {
    const rows = [...run.suppliers.entries()].sort((a, b) => cmp(a[0], b[0])).map(([, s]) => IMPORT_TARGETS.suppliers.headers.map((h) => s.cells[h] ?? ''))
    flagFormulaCells(run, 'suppliers', IMPORT_TARGETS.suppliers.headers, rows, 'name')
    outputs.push(...emitUnits('suppliers', rows.map((r) => [r]), limits, run))
  }
  if (run.has('products')) {
    const productRows = emitProducts(run)
    flagFormulaCells(run, 'products', IMPORT_TARGETS.products.headers, productRows, 'sku')
    outputs.push(...emitUnits('products', productRows.map((r) => [r]), limits, run))
  }
  if (run.has('stock-lots')) outputs.push(...emitUnits('opening-stock', emitOpeningStock(run).map((r) => [r]), limits, run))
  if (run.has('transfers')) outputs.push(...emitUnits('transfers', run.transferOutputs.map((t) => t.rows), limits, run))
  if (run.has('purchase-order-lines')) outputs.push(...emitUnits('purchase-orders', run.poOutputs.map((o) => o.rows), limits, run))

  verifyRoundTrip(outputs, run)
  verifyUniqueness(outputs, run)
  verifySingleCount(run)

  const accounting = accountRows(recordsRead, run.disp)
  const anomalies = dispositionAnomalies(run.disp)
  for (const line of anomalies) run.selfCheck.push(`row accounting: ${line}`)
  for (const row of accounting) if (row.unaccounted !== 0) run.selfCheck.push(`row accounting: ${row.dataset} has ${row.unaccounted} unaccounted record(s)`)

  const emittedByTarget: Record<ImporterTarget, number> = { suppliers: 0, products: 0, 'opening-stock': 0, transfers: 0, 'purchase-orders': 0 }
  for (const file of outputs) emittedByTarget[file.target] += file.rows
  const expectOut = (target: ImporterTarget, expected: number, label: string) => {
    if (emittedByTarget[target] !== expected) run.selfCheck.push(`${label}: ${emittedByTarget[target]} output rows but ${expected} emitted dispositions`)
  }
  if (run.has('products')) expectOut('products', run.disp.filter((d) => d.dataset === 'products' && d.outcome === 'EMITTED').length + run.syntheticParents.size, 'products (emitted records plus VARIABLE parents created from the variant-parents dataset)')
  if (run.has('suppliers')) expectOut('suppliers', run.disp.filter((d) => d.dataset === 'suppliers' && d.outcome === 'EMITTED').length, 'suppliers')
  if (run.has('stock-lots')) expectOut('opening-stock', run.stockGroups.size, 'opening-stock')
  if (run.has('transfers')) expectOut('transfers', run.disp.filter((d) => d.dataset === 'transfers' && d.outcome === 'EMITTED').length, 'transfers')
  if (run.has('purchase-order-lines')) expectOut('purchase-orders', run.disp.filter((d) => d.dataset === 'purchase-order-lines' && d.outcome === 'EMITTED').length, 'purchase-orders')

  const blocking = run.disp.some((d) => d.outcome === 'REJECTED') || run.findings.some((f) => f.severity === 'ERROR')
  const stockGroups = [...run.stockGroups.values()].sort((a, b) => cmp(a.key, b.key) || cmp(a.warehouseCode, b.warehouseCode))
  const totals = {
    lotQty: sum(stockGroups.map((g) => g.lotQty)),
    lotTotal: sum(stockGroups.map((g) => g.lotTotal)),
    collapsed: sum(stockGroups.map((g) => g.collapsedTotal)),
    residual: sum(stockGroups.map((g) => g.residual)),
    openingQty: sum(stockGroups.map((g) => g.openingQty)),
    openingValue: sum(stockGroups.map((g) => g.average.mul(g.openingQty))),
  }
  const byCode = new Map<string, number>()
  for (const d of run.disp) byCode.set(`${d.dataset}\u0000${d.outcome}\u0000${d.code}`, (byCode.get(`${d.dataset}\u0000${d.outcome}\u0000${d.code}`) ?? 0) + 1)
  const notSupplied = (Object.keys(DATASETS) as DatasetName[]).filter((name) => !input.datasets[name])

  const checks: PrepareReport['checks'] = [
    { check: 'row accounting identity', status: 'RAN', note: 'every record read has exactly one disposition' },
    split ? { check: 'zero on-hand versus missing from extract', status: 'RAN', note: 'stock-lots and products supplied' } : { check: 'zero on-hand versus missing from extract', status: 'NOT RUN', note: 'needs the products and stock-lots datasets' },
    coverage ? { check: 'R14 four-way SKU coverage', status: 'RAN', note: `sides supplied: ${['products', 'wms', 'woo', 'ims'].filter((s) => (s === 'products' ? run.has('products') : s === 'wms' ? run.has('wms-products') || run.has('wms-stock') : s === 'woo' ? run.has('woo-products') : run.has('ims-skus'))).join(', ')}` } : { check: 'R14 four-way SKU coverage', status: 'NOT RUN', note: 'needs the products dataset' },
    run.has('suppliers') ? (run.has('ims-tax-rates') ? { check: 'supplier purchase tax type versus IMS tax rates', status: 'RAN', note: 'each type resolves to exactly one active purchase-capable IMS rate' } : { check: 'supplier purchase tax type versus IMS tax rates', status: 'NOT RUN', note: 'no ims-tax-rates list supplied: the resolution to one IMS rate is NOT checked here (apply-time rail tax-rates, check supplier-tax-rate)' }) : { check: 'supplier purchase tax type versus IMS tax rates', status: 'NOT RUN', note: 'suppliers not supplied' },
    run.has('ims-suppliers') ? { check: 'new supplier names versus suppliers already in IMS', status: 'RAN', note: 'under both importer matching rules' } : { check: 'new supplier names versus suppliers already in IMS', status: 'NOT RUN', note: 'no ims-suppliers list supplied: a collision with an existing IMS supplier is NOT checked (apply-time check lookup-keys-unique-in-ims)' },
    run.has('variant-parents') ? { check: 'variants joined to WooCommerce parents by exact SKU', status: 'RAN', note: 'the parent is the one WooCommerce gives the variation; a SKU stem is only compared, never used' } : { check: 'variants joined to WooCommerce parents by exact SKU', status: 'NOT RUN', note: 'variant-parents not supplied: every Qoblex variant is rejected as VARIANT_WITHOUT_PARENT' },
    run.has('recipe-lines') ? { check: 'recipe graph is acyclic', status: 'RAN', note: 'detectBomItemCycleInEdges over every valid recipe line' } : { check: 'recipe graph is acyclic', status: 'NOT RUN', note: 'recipe-lines not supplied' },
    run.has('stock-lots') ? { check: 'multi-lot collapse to one weighted average', status: 'RAN', note: 'exact decimal arithmetic, rounded once to 6 dp' } : { check: 'multi-lot collapse to one weighted average', status: 'NOT RUN', note: 'stock-lots not supplied' },
    run.has('transfers') ? { check: 'in-transit quantity counted once', status: 'RAN', note: `convention ${config.inTransitConvention}` } : { check: 'in-transit quantity counted once', status: 'NOT RUN', note: 'transfers not supplied' },
    run.has('purchase-order-lines') ? { check: 'open purchase orders reduced to outstanding quantity', status: 'RAN', note: 'ordered minus received, never negative' } : { check: 'open purchase orders reduced to outstanding quantity', status: 'NOT RUN', note: 'purchase-order-lines not supplied' },
  ]

  const finalOutputs = blocking || run.selfCheck.length > 0 ? [] : outputs
  const report: PrepareReport = {
    tool: 'first-load-prepare',
    formatVersion: 2,
    runId: config.runId,
    verdict: blocking || run.selfCheck.length > 0 ? 'BLOCKED' : 'PASS',
    config: {
      baseCurrency: config.baseCurrency,
      asOf: config.asOf,
      inTransitConvention: config.inTransitConvention,
      purchaseOrderKeyPrefix: config.purchaseOrderKeyPrefix,
      transferKeyPrefix: config.transferKeyPrefix,
      maxPurchaseTaxRate: config.maxPurchaseTaxRate,
      maxRowsPerFile: limits.maxRows,
      maxBytesPerFile: limits.maxBytes,
    },
    inputs: (Object.keys(DATASETS) as DatasetName[])
      .filter((name) => input.datasets[name])
      .map((name) => {
        const d = input.datasets[name]!
        return { dataset: name, file: d.file, sha256: d.sha256, bytes: d.bytes, hadBom: d.hadBom, blankRows: d.blankRows, recordsRead: d.recordsRead, rowsSkipped: Object.values(d.rowsSkipped).reduce((a, b) => a + b, 0), parts: d.parts, unmappedHeaders: d.unmappedHeaders }
      }),
    notSupplied,
    checks,
    accounting,
    accountingByCode: [...byCode.entries()]
      .map(([k, count]) => {
        const [dataset, outcome, code] = k.split('\u0000')
        return { dataset, outcome: outcome as Outcome, code, count }
      })
      .sort((a, b) => cmp(a.dataset, b.dataset) || cmp(a.outcome, b.outcome) || cmp(a.code, b.code)),
    accountingBalanced: accounting.every((row) => row.unaccounted === 0) && anomalies.length === 0,
    outputs: finalOutputs.map((file) => ({ name: file.name, target: file.target, chunk: file.chunk, chunks: file.chunks, rows: file.rows, bytes: file.bytes, sha256: file.sha256 })),
    plannedOutputRows: emittedByTarget,
    findings: [...run.findings].sort((a, b) => SEVERITY_RANK[a.severity] - SEVERITY_RANK[b.severity] || cmp(a.code, b.code) || cmp(a.message, b.message)),
    dispositions: run.disp
      .filter((d) => d.outcome !== 'EMITTED')
      .sort((a, b) => cmp(a.dataset, b.dataset) || cmp(a.outcome, b.outcome) || cmp(a.code, b.code) || cmp(a.key, b.key) || cmp(a.reason, b.reason) || a.line - b.line),
    stock: {
      groups: stockGroups.map((g) => ({
        sku: g.sku,
        warehouseCode: g.warehouseCode,
        lots: g.lots,
        lotQty: fmt(g.lotQty),
        lotTotalBase: fmt(g.lotTotal),
        averageUnitCostBase: fmtFixed(g.average, AVERAGE_COST_DP),
        collapsedTotalBase: fmt(g.collapsedTotal),
        roundingResidualBase: fmt(g.residual),
        inTransitQty: fmt(g.inTransit),
        openingQty: fmt(g.openingQty),
      })),
      totals: {
        lotQty: fmt(totals.lotQty),
        lotTotalBase: fmt(totals.lotTotal),
        collapsedTotalBase: fmt(totals.collapsed),
        roundingResidualBase: fmt(totals.residual),
        openingQty: fmt(totals.openingQty),
        openingValueBase: fmt(totals.openingValue),
      },
      lots: stockGroups.flatMap((g) => g.evidence).sort((a, b) => cmp(a.sku, b.sku) || cmp(a.warehouseCode, b.warehouseCode) || cmp(a.lotRef, b.lotRef) || cmp(a.receivedDate, b.receivedDate) || cmp(a.currency, b.currency) || cmp(a.qty, b.qty) || cmp(a.unitCostForeign, b.unitCostForeign)),
      zeroOnHand: split?.zero ?? [],
      missingFromExtract: split?.missing ?? [],
    },
    coverage: {
      patterns: coverage?.patterns ?? [],
      notLoadedAndNotExcluded: coverage?.notLoaded ?? [],
      excludedAccepted: coverage?.excludedAccepted ?? [],
    },
    recipes: { cycles: run.recipeCycles },
    variantParents: run.variantParentSummary,
    wooProductStatus: run.productStatusSummary,
    purchaseOrders: { orders: run.poOutputs.length, ordersNothingOutstanding: run.poOrdersNothingOutstanding, linesEmitted: emittedByTarget['purchase-orders'] },
    transfers: { transfers: run.transferOutputs.length, linesEmitted: emittedByTarget.transfers },
    warehouseCodesUsed: [...run.warehouses].sort(cmp),
    applyTimeChecks: APPLY_TIME_CHECKS.map((c) => ({ ...c })),
    selfCheckFailures: run.selfCheck,
  }
  const fromWoo = new Set(run.lifecycleFromWoo.map((c) => c.key))
  const catalogue: CatalogueEntry[] = [...run.cat.values()]
    .map((e) => ({ sku: e.sku, name: e.name, type: e.type, parentSku: e.parentSku, lifecycle: e.lifecycle, lifecycleSource: run.decidedKeys.has(e.key) ? 'decision' as const : fromWoo.has(e.key) ? 'woo' as const : 'qoblex' as const }))
    .sort((a, b) => cmp(a.sku, b.sku))
  return { outputs: finalOutputs, report, blocking: blocking || run.selfCheck.length > 0, catalogue, skuRenames: run.acceptedRenames }
}
