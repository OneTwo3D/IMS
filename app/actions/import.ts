'use server'

import { findKitComponentRefusal } from '@/lib/products/kit-component-policy'
import { parseComponentsCell } from '@/lib/domain/import/component-recipe-cell'
import { parseTransferDispatchedAt } from '@/lib/domain/import/transfer-dispatch-date'
import { revalidatePath } from 'next/cache'
import { db } from '@/lib/db'
import { retryOnceOnDeadlock } from '@/lib/db/retry-deadlock'
import { lockTargetCategories, movePrimaryCategories, readPrimaryCategories } from '@/lib/products/primary-category-link'
import { csvDiagnosticsErrors, parseCsvDiagnosed, parseCsvValidated } from '@/lib/csv'
import { ProductType, type Prisma, type ProductLifecycleStatus } from '@/app/generated/prisma/client'
import { logActivity } from '@/lib/activity-log'
import { requirePermission } from '@/lib/auth/server'
import { hasPermission } from '@/lib/permissions'
import { giftCardMarkForNewVariation, UNMARKED_GIFT_CARD_VARIATION } from '@/lib/domain/sales/gift-card-product'
import { applyCustomFieldValues, loadActiveDefinitions } from '@/lib/custom-fields/values-service'
import { CUSTOM_FIELD_CSV_PREFIX, parseCustomFieldValue } from '@/lib/custom-fields/values'
import {
  SYSTEM_IMPORT,
  withSystemActor,
  withSystemOutcome,
  type SystemImportContext,
} from '@/lib/first-load/apply/system-import-capability'
import { enqueueStockSync, pushProductMetadata } from '@/lib/shopping'
import { deriveLegacyActiveFromLifecycleStatus, deriveLifecycleStatusFromLegacyActive } from '@/lib/products/lifecycle'
import { validateProductStructureChange } from '@/lib/products/type-transforms'
import { lifecycleFields, lifecycleFieldsFor, lockProductStatus, ownStatusOf, rederiveChildren, type StatusChange } from '@/lib/products/status-inheritance'
import { runStatusChangeSideEffects } from '@/lib/products/status-change-effects'
import { kickShopStatusSync, queueShopStatusSync } from '@/lib/products/shop-status'
import { queueWmsDiscontinueSync } from '@/lib/domain/wms/product-discontinue'
import { detectComponentCycle } from '@/lib/products/component-cycle'
import { normalizeCsvCountryOfOrigin } from '@/lib/products/country-of-origin'
import {
  cleanProductCategoryName,
  normalizeProductCategoryName,
  PRODUCT_CATEGORY_NAME_MAX_LENGTH,
  resolveProductCategoryIdByName,
} from '@/lib/products/categories'
import type { Permission } from '@/lib/auth/server'
import { getBaseCurrencyCode } from '@/lib/base-currency'
import { recordComponentRowFailure, type ComponentPassRow } from '@/lib/products/import-row-accounting'
import { endOfBusinessDateUtc } from '@/lib/currencies/fx-select'
import { resolvePurchaseOrderFxRateToBase } from '@/lib/domain/purchasing/purchase-order-fx'
import { isAvailableForPurchaseOrders, restrictedDestinationMessage, warehouseLabel } from '@/lib/domain/purchasing/po-warehouse-eligibility'
import { isMissingFxRateError } from '@/lib/currencies/fx-lookup'
import { FxTableBusyError, FxTableLockLostError, withFxTableHeldStill, type FxTableGuard } from '@/lib/currencies/fx-table-lock'
import { lockProductSkusForWrite } from '@/lib/products/sku-write-lock'
import { barcodeTwinMessage, findBarcodeTwin, lockProductBarcodes, type BarcodeTwin } from '@/lib/products/barcode-lock'
import { barcodeVariants } from '@/lib/products/scan-code'
import { COMPONENT_GRAPH_WRITE_LOCK_KEY } from '@/lib/db/advisory-locks'
import {
  bumpFulfillmentGraphVersions,
  componentGraphMutationAffectsFulfillment,
  findComponentGraphEditBlockers,
} from '@/lib/products/component-graph-edit-guard'
import {
  PLANNING_REACHABLE_BOM_EDGES,
  describeBomRecipeRefusal,
  detectBomItemCycleAfterReplacement,
  reconcileBomRecipeForProductType,
  syncBomRecipeFromProductComponents,
} from '@/lib/products/bom-recipe'

/**
 * A BOM recipe the component pass refused because it closes a cycle in the `bom_items` graph
 * (o3d-zjsb5.9). Thrown rather than returned so the whole transaction — including the
 * `ProductComponent` write that precedes it — rolls back.
 */
class BomRecipeCycleError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'BomRecipeCycleError'
  }
}

/**
 * Product types that can own ProductComponent rows. The CSV import queues a row for the
 * component pass on the type it read BEFORE the row's lock, so the pass re-checks against
 * this under its own lock (o3d-w998).
 */
const COMPONENT_BEARING_TYPES = new Set<string>(['KIT', 'BOM'])
import {
  createCsvImportExecutionResult,
  createCsvImportPreviewResult,
  getCsvImportMode,
  isCsvImportDryRunMode,
  withCsvCommentRowsNotice,
  type CsvImportActionResult,
  type CsvImportExecutionResult,
} from '@/lib/csv-import'
import { matchPurchaseUnit } from '@/lib/domain/purchasing/purchase-unit-match'
import { roundQuantity, toDecimal } from '@/lib/domain/math/decimal'

export type ImportResult = CsvImportExecutionResult

// Hard caps on CSV imports to prevent memory blow-up / DoS via giant files.
const MAX_IMPORT_BYTES = 10 * 1024 * 1024 // 10 MB
const MAX_IMPORT_ROWS = 10_000

async function validateImportFile(
  formData: FormData,
  permission: Permission,
  system?: SystemImportContext,
): Promise<{ file: File } | { error: string }> {
  // A system-actor context (the first-load apply runner, a CLI with no session) replaces the session check.
  // Anything that is not the real capability falls through to the permission check, so a forged argument fails closed.
  if (system?.systemImportToken !== SYSTEM_IMPORT) await requirePermission(permission)
  const file = formData.get('file') as File | null
  if (!file) return { error: 'No file provided' }
  if (file.size > MAX_IMPORT_BYTES) {
    return { error: `File exceeds maximum size (${MAX_IMPORT_BYTES / (1024 * 1024)} MB)` }
  }
  // A damaged or hand-made file must not turn into quietly different rows: a short row padded with blanks, an extra cell dropped, a stray quote
  // swallowing the next cells. Refuse the whole file, naming the lines, before any row is read as data.
  const damage = csvDiagnosticsErrors(parseCsvDiagnosed(await file.text()).diagnostics)
  if (damage.length > 0) return { error: `The file is not a well-formed CSV and nothing was imported. ${damage.join('; ')}` }
  return { file }
}

function capRows<T>(rows: T[], limit: number = MAX_IMPORT_ROWS): { rows: T[]; dropped: number; droppedRows: T[] } {
  if (rows.length <= limit) return { rows, dropped: 0, droppedRows: [] }
  return { rows: rows.slice(0, limit), dropped: rows.length - limit, droppedRows: rows.slice(limit) }
}

function buildImportPreviewResult(
  totalRows: number,
  result: { created: number; updated: number; skipped: number; componentsFailed?: number; errors: string[] },
  dropped: number,
  error?: string,
) {
  return createCsvImportPreviewResult({
    componentsFailed: result.componentsFailed,
    totalRows,
    created: result.created,
    updated: result.updated,
    errorCount: result.skipped + dropped,
    errors: result.errors,
    error,
  })
}

function readCsvValue(row: Record<string, string>, ...keys: string[]): string {
  let fallback = ''
  for (const key of keys) {
    const value = row[key]
    if (typeof value === 'string') {
      if (value.trim()) return value
      if (!fallback) fallback = value
    }
  }
  return fallback
}

function hasCsvValue(row: Record<string, string>, ...keys: string[]): boolean {
  return keys.some((key) => typeof row[key] === 'string' && row[key].trim().length > 0)
}

function parseOptionalNumber(value: string): number | null {
  const trimmed = value.trim()
  if (!trimmed) return null
  const parsed = Number(trimmed)
  return Number.isFinite(parsed) ? parsed : null
}

function parseCsvBoolean(value: string): boolean {
  const normalized = value.trim().toLowerCase()
  return normalized === '1' || normalized === 'true' || normalized === 'yes' || normalized === 'y'
}

/** A tax-rate cell: a number, with one optional trailing '%'. Blank gives value null; anything unreadable gives NaN (the caller refuses it). `percent` says the cell carried a '%'. */
function parseTaxRateCell(raw: string): { value: number | null; percent: boolean } {
  const trimmed = raw.trim()
  if (trimmed === '') return { value: null, percent: false }
  const percent = trimmed.endsWith('%')
  const text = percent ? trimmed.slice(0, -1).trim() : trimmed
  const parsed = text === '' ? null : parseOptionalNumber(text)
  return { value: parsed === null ? Number.NaN : parsed, percent }
}

function normalizeTaxRateValue(value: number | null): number | undefined {
  if (value === null || value <= 0) return undefined
  return value > 1 ? value / 100 : value
}

/** A parsed tax-rate cell as a fraction. A cell with a '%' is always a percent ('1%' is 0.01); without one, a value of 1 or less is read as a fraction. Zero or blank gives undefined (no rate to match). */
function taxRateCellFraction(cell: { value: number | null; percent: boolean }): number | undefined {
  const value = cell.value === null || Number.isNaN(cell.value) ? null : cell.value
  if (cell.percent) return value === null || value <= 0 ? undefined : value / 100
  return normalizeTaxRateValue(value)
}

/**
 * A CSV's fxRateToBase is a CLAIM, never a source (owner ruling 2026-10-25, one rate: the table rate). Blank is fine. A stated value must be a number above zero (FX_RATE_INVALID: it is never
 * read as 1), and must be EXACTLY the central fx_rates rate for the document (FX_RATE_NOT_TABLE_RATE); a currency with no rate refuses (FX_RATE_MISSING: never 1:1). The base currency is 1, so a
 * stated base-currency rate other than 1 is FX_RATE_NOT_TABLE_RATE. Returns the refusal text, or null when the document may be created (createSalesOrder / createPurchaseOrder then store the table rate).
 */
async function checkStatedFxRate(args: { label: string; currency: string; baseCurrency: string; stated: string; asOf: Date }): Promise<{ refusal: string | null; rate: number }> {
  const { label, currency, baseCurrency, stated, asOf } = args
  if (stated !== '') {
    const n = Number(stated)
    if (!Number.isFinite(n) || n <= 0) return { rate: 0, refusal: `${label}: FX_RATE_INVALID: fxRateToBase "${stated}" must be a number above zero (it is never read as 1)` }
  }
  const isBase = currency.trim().toUpperCase() === baseCurrency.trim().toUpperCase()
  let tableRate: number
  try {
    tableRate = await resolvePurchaseOrderFxRateToBase(db, { currency, baseCurrency, asOf })
  } catch (error) {
    if (isMissingFxRateError(error)) return { rate: 0, refusal: `${label}: FX_RATE_MISSING: ${error.message}` }
    throw error
  }
  if (stated !== '' && Number(stated) !== tableRate) {
    return { rate: tableRate, refusal: `${label}: FX_RATE_NOT_TABLE_RATE: the file states fxRateToBase ${stated} for ${currency}, but the fx_rates rate is ${tableRate}${isBase ? '' : ` as of ${asOf.toISOString().slice(0, 10)}`}; a document's rate is always the table rate (leave fxRateToBase blank, or pin an override on Settings, Accounting, FX Rates)` }
  }
  return { refusal: null, rate: tableRate }
}

type TaxRateLookupRow = {
  id: string
  name: string
  rate: number
  usedFor: string
  active: boolean
}

function resolveImportedTaxRateId(
  taxRates: TaxRateLookupRow[],
  usedFor: 'SALES' | 'PURCHASE',
  name: string | undefined,
  rate: number | undefined,
): string | undefined {
  if (!name && rate === undefined) return undefined
  const eligible = taxRates.filter((taxRate) => taxRate.active && (taxRate.usedFor === usedFor || taxRate.usedFor === 'BOTH'))
  const normalizedName = name?.trim().toLowerCase()
  if (normalizedName) {
    const byName = eligible.find((taxRate) => taxRate.name.trim().toLowerCase() === normalizedName)
    if (byName) return byName.id
  }
  if (rate !== undefined) {
    const byRate = eligible.find((taxRate) => Math.abs(taxRate.rate - rate) < 0.00005)
    if (byRate) return byRate.id
  }
  return undefined
}

// ---------------------------------------------------------------------------
// Products CSV import
// ---------------------------------------------------------------------------

const VALID_TYPES = new Set<string>(['SIMPLE', 'VARIABLE', 'VARIANT', 'KIT', 'BOM', 'NON_INVENTORY'])

/**
 * THE FX TABLE LOCK WAS LOST MID-FILE. The importers write each order on its own connection, so a dead lock connection (PostgreSQL then frees the shared lock) does not stop them by itself.
 * They check the lock immediately before every write and after the last. Lost before the first write: nothing is written. Lost later: the orders already saved cannot be safely unwound (a
 * purchase order has no delete, only a cancel that keeps its reference; a sales order's delete is refused once accounting has touched it), so the importer stops, writes no more, and reports
 * precisely which orders were saved and how many groups were not written, under the code FX_TABLE_LOCK_LOST. Re-importing the same file skips the saved orders as duplicates.
 */
function fxLockLostMessage(kind: string, saved: string[], notWritten: number): string {
  if (saved.length === 0) return `FX_TABLE_LOCK_LOST: the exchange-rate table was no longer held still before the first write; the file was refused as a whole and no ${kind} was written.`
  return `FX_TABLE_LOCK_LOST: the exchange-rate table stopped being held still after ${saved.length} ${kind}(s) were saved (${saved.join(', ')}); ${notWritten} further group(s) were NOT written. `
    + 'Those saved were created under the rate checked at the start and are valid; re-import the file to add the rest (saved ones are skipped as duplicates).'
}

async function runWithConcurrency<T>(
  items: T[],
  limit: number,
  worker: (item: T) => Promise<void>,
): Promise<void> {
  let cursor = 0
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (cursor < items.length) {
      const item = items[cursor++]
      await worker(item)
    }
  })
  await Promise.all(workers)
}

function scheduleProductImportShoppingSync(
  targets: Array<{ id: string; lifecycleStatus: ProductLifecycleStatus }>,
): void {
  const uniqueTargets = [...new Map(targets.map((entry) => [entry.id, entry])).values()]
  if (uniqueTargets.length === 0) return

  setTimeout(() => {
    void (async () => {
      try {
        await runWithConcurrency(uniqueTargets, 5, async (target) => {
          const result = await pushProductMetadata(target.id)
          if (!result.success && result.error) console.error(result.error)
        })

        const archivedIds = uniqueTargets
          .filter((target) => target.lifecycleStatus === 'ARCHIVED')
          .map((target) => target.id)
        const activeIds = uniqueTargets
          .filter((target) => target.lifecycleStatus !== 'ARCHIVED')
          .map((target) => target.id)

        if (activeIds.length > 0) {
          await enqueueStockSync(activeIds, 'IMS_CHANGE')
        }
        if (archivedIds.length > 0) {
          await enqueueStockSync(archivedIds, 'IMS_CHANGE', { force: true })
        }
      } catch (syncError) {
        console.error(syncError)
      }
    })()
  }, 0)
}

export async function importProductsCsv(formData: FormData, system?: SystemImportContext): Promise<CsvImportActionResult> {
  return withCsvCommentRowsNotice(formData, await importProductsCsvInner(formData, system))
}

async function importProductsCsvInner(formData: FormData, system?: SystemImportContext): Promise<CsvImportActionResult> {
  const mode = getCsvImportMode(formData)
  const preview = isCsvImportDryRunMode(mode)
  const validated = await validateImportFile(formData, 'inventory.edit', system)
  if ('error' in validated) {
    const result = { created: 0, updated: 0, skipped: 0, errors: [validated.error] }
    return preview
      ? buildImportPreviewResult(0, result, 0, validated.error)
      : createCsvImportExecutionResult({ ...result, error: validated.error, success: false })
  }

  const text = await validated.file.text()
  const parsed = parseCsvValidated(text)
  const { rows, dropped } = capRows(parsed)

  // inventory.prices gates every price column. The import runs under inventory.edit, so a user without
  // inventory.prices must not be able to set prices (which push to WooCommerce) through the file; refuse the
  // whole file rather than silently dropping the columns. The system actor has no session and is trusted.
  // Whether variations that follow a changed parent are queued for the warehouse: the system import always, a person
  // only with the sync permission.
  let warehouseSync = system?.systemImportToken === SYSTEM_IMPORT
  // Who may set the Gift card mark, which a new variation copies from a gift card parent: as on the product form, the price permission (or the system import).
  let mayMarkGiftCards = system?.systemImportToken === SYSTEM_IMPORT
  if (system?.systemImportToken !== SYSTEM_IMPORT) {
    const session = await requirePermission('inventory.edit')
    warehouseSync = hasPermission(session.user.role, 'sync')
    mayMarkGiftCards = hasPermission(session.user.role, 'inventory.prices')
    if (!hasPermission(session.user.role, 'inventory.prices') && rows.some((r) => hasCsvValue(
      r, 'salesPriceBase', 'salespricegbp', 'salePriceBase', 'salepricegbp', 'salesPriceTaxInclusive', 'salespricetaxinclusive', 'soldFree', 'soldfree',
    ))) {
      const error = 'Price columns need the inventory.prices permission. Remove the price columns from the file and re-upload.'
      const denied = { created: 0, updated: 0, skipped: 0, errors: [error] }
      return preview
        ? buildImportPreviewResult(0, denied, 0, error)
        : createCsvImportExecutionResult({ ...denied, error, success: false })
    }
  }

  const result: ImportResult = { created: 0, updated: 0, skipped: 0, errors: [] }
  if (dropped > 0) {
    result.errors.push(`File has more than ${MAX_IMPORT_ROWS} rows — ${dropped} row(s) skipped`)
  }

  // Build parent lookup: sku → id
  const allProducts = await db.product.findMany({
    select: { id: true, sku: true, barcode: true, mpn: true, type: true, parentId: true, categoryId: true, lifecycleStatus: true, ownLifecycleStatus: true },
  })
  const skuToId = new Map(allProducts.map((p) => [p.sku, p.id]))
  const productById = new Map(allProducts.map((p) => [p.id, p]))
  const barcodeToId = new Map(
    allProducts
      .filter((product) => product.barcode)
      .map((product) => [product.barcode as string, product.id]),
  )
  const productIdToBarcode = new Map(
    allProducts.map((product) => [product.id, product.barcode ?? null]),
  )
  const suppliers = await db.supplier.findMany({ select: { id: true, name: true } })
  const supplierIds = new Set(suppliers.map((supplier) => supplier.id))
  const supplierIdByName = new Map(suppliers.map((supplier) => [supplier.name.trim().toLocaleLowerCase('en-US'), supplier.id]))

  // Custom field columns (`cf:<key>`): matched to the ACTIVE product fields by key, case-insensitively. A column for a key that is not an
  // active product field is reported once and ignored. A blank cell means "leave this value unchanged", like every other column; it never clears.
  const customFieldDefinitions = await loadActiveDefinitions(db, 'PRODUCT')
  const customFieldByHeader = new Map<string, (typeof customFieldDefinitions)[number]>()
  const unknownCustomFieldHeaders = new Set<string>()
  for (const header of new Set(rows.flatMap((row) => Object.keys(row)))) {
    if (!header.toLowerCase().startsWith(CUSTOM_FIELD_CSV_PREFIX)) continue
    const definition = customFieldDefinitions.find((d) => d.key === header.slice(CUSTOM_FIELD_CSV_PREFIX.length).trim().toLowerCase())
    if (definition) customFieldByHeader.set(header, definition)
    else unknownCustomFieldHeaders.add(header)
  }
  for (const header of unknownCustomFieldHeaders) {
    result.errors.push(`Column "${header}" is not a custom field that is switched on for products, so it was ignored.`)
  }
  const customFieldRows: { lineNum: number; sku: string; productId: string; cells: Record<string, string> }[] = []

  // Track rows with components to process in second pass
  // o3d-w998: the immutable product id is captured AT ENQUEUE, not resolved from `skuToId`
  // during pass 2. That map is mutated by every rename in pass 1, so a SKU freed by one row
  // and reassigned to a different product by a later row resolved to the WRONG product —
  // which then passed both the sku and type checks, and had its component list replaced.
  const componentRows: ComponentPassRow[] = []
  const touchedProducts: Array<{ id: string; lifecycleStatus: ProductLifecycleStatus }> = []
  const createdProductIds = new Set<string>()
  /** Variations whose shown status changed because a row changed their parent's. */
  const followedParent: StatusChange[] = []
  /** Shop status writes queued by rows; a system-actor import queues none, like its other vendor effects. */
  const shopQueued: string[] = []
  const queuesShop = system?.systemImportToken !== SYSTEM_IMPORT
  const updatedProductIds = new Set<string>()
  const categoryIdCache = new Map<string, string>()
  type ProductCategoryResolverClient = Pick<Prisma.TransactionClient, 'productCategory'> | Pick<typeof db, 'productCategory'>

  async function resolveImportedCategoryId(
    categoryName: string | null,
    client?: ProductCategoryResolverClient,
  ): Promise<string | null> {
    if (!categoryName) return null
    const key = normalizeProductCategoryName(categoryName)
    const cached = categoryIdCache.get(key)
    if (cached) return cached
    const id = await resolveProductCategoryIdByName(categoryName, { client, dryRun: preview })
    if (id && preview) categoryIdCache.set(key, id)
    return id
  }

  function rememberImportedCategoryId(categoryName: string | null, categoryId: string | null) {
    if (!categoryName || !categoryId) return
    categoryIdCache.set(normalizeProductCategoryName(categoryName), categoryId)
  }

  // Pass 1: Create/update non-VARIANT products first, then VARIANTs
  // Sort rows so parents come before children
  const sorted = rows.map((row, index) => ({ row, lineNum: index + 2 })).sort((a, b) => {
    const typeOrder: Record<string, number> = { VARIABLE: 0, SIMPLE: 1, NON_INVENTORY: 1, KIT: 2, BOM: 2, VARIANT: 3 }
    const aType = (a.row['type'] ?? '').trim().toUpperCase()
    const bType = (b.row['type'] ?? '').trim().toUpperCase()
    return (typeOrder[aType] ?? 1) - (typeOrder[bType] ?? 1)
  })

  for (let i = 0; i < sorted.length; i++) {
    const { row, lineNum } = sorted[i]
    // Which counter this row landed in (set where created++/updated++ happen); pass 2 needs it to move the row, not add it again.
    let rowOutcome: 'created' | 'updated' = 'updated'

    const productIdFromRow = readCsvValue(row, 'productId', 'productid').trim() || null
    const sku = row['sku']?.trim()
    const existingId = productIdFromRow
      ? (productById.get(productIdFromRow)?.id ?? null)
      : (sku ? (skuToId.get(sku) ?? null) : null)
    const existingProduct = existingId ? productById.get(existingId) ?? null : null
    const name = row['name']?.trim()
    const rawType = row['type']?.trim().toUpperCase()
    const type = rawType || existingProduct?.type || 'SIMPLE'

    if (productIdFromRow && !existingProduct) { result.errors.push(`Row ${lineNum}: productId "${productIdFromRow}" not found`); result.skipped++; continue }
    if (!sku) { result.errors.push(`Row ${lineNum}: missing sku`); result.skipped++; continue }
    if (!name && !existingProduct) { result.errors.push(`Row ${lineNum}: missing name`); result.skipped++; continue }
    if (!VALID_TYPES.has(type)) {
      result.errors.push(`Row ${lineNum}: invalid type "${rawType ?? type}"`)
      result.skipped++
      continue
    }

    // Resolve parent for VARIANTs
    const parentSku = row['parentSku']?.trim() || row['parentsku']?.trim() || null
    const parentProductId = readCsvValue(row, 'parentProductId', 'parentproductid').trim() || null
    let parentId: string | null = existingProduct?.parentId ?? null
    if (parentProductId) {
      parentId = productById.get(parentProductId)?.id ?? null
      if (!parentId) {
        result.errors.push(`Row ${lineNum}: parent productId "${parentProductId}" not found`)
        result.skipped++
        continue
      }
    } else if (parentSku) {
      parentId = skuToId.get(parentSku) ?? null
      if (!parentId) {
        result.errors.push(`Row ${lineNum}: parent SKU "${parentSku}" not found — ensure the VARIABLE parent is listed before its child products`)
        result.skipped++
        continue
      }
    }

    // bhdm.7: parse the CSV origin once. A nonblank cell that normalises to null is unrecognised — warned (not
    // silently dropped) in the create/update branch that actually imports the row.
    const csvOriginRaw = hasCsvValue(row, 'countryOfOrigin', 'countryoforigin')
      ? readCsvValue(row, 'countryOfOrigin', 'countryoforigin').trim()
      : ''
    const csvOriginIso = csvOriginRaw ? normalizeCsvCountryOfOrigin(csvOriginRaw) : null

    const lifecycleStatusRaw = row['lifecycleStatus']?.trim() || row['lifecyclestatus']?.trim() || null
    // o3d-w998: an UNRECOGNISED lifecycle cell used to fall through to the PRE-LOCK snapshot
    // value — and because `lifecycleStatusRaw` is truthy, the write guard below then wrote
    // it. So a malformed cell silently overwrote a concurrent archive with a stale status,
    // and the bad value itself was never reported. It is now an error for that field: the
    // row keeps importing, but its lifecycle is left alone rather than reset from a snapshot.
    const lifecycleStatusValid = lifecycleStatusRaw === null
      || lifecycleStatusRaw === 'DRAFT' || lifecycleStatusRaw === 'ACTIVE'
      || lifecycleStatusRaw === 'EOL' || lifecycleStatusRaw === 'ARCHIVED' || lifecycleStatusRaw === 'COMPONENT'
    if (!lifecycleStatusValid) {
      result.errors.push(
        `Row ${lineNum} (${sku}): unrecognised lifecycleStatus "${lifecycleStatusRaw}" — the product's current `
        + 'lifecycle was left unchanged',
      )
    }
    const lifecycleStatus = lifecycleStatusValid && lifecycleStatusRaw !== null
      ? lifecycleStatusRaw as ProductLifecycleStatus
      : hasCsvValue(row, 'active')
        ? deriveLifecycleStatusFromLegacyActive((row['active'] ?? 'TRUE').trim().toUpperCase() !== 'FALSE')
        : existingProduct ? ownStatusOf(existingProduct) : deriveLifecycleStatusFromLegacyActive(true)
    const preferredSupplierIdRaw = readCsvValue(row, 'preferredSupplierId', 'preferredsupplierid').trim()
    const preferredSupplierNameRaw = readCsvValue(row, 'preferredSupplierName', 'preferredsuppliername', 'supplier').trim()
    let preferredSupplierId: string | null | undefined
    if (preferredSupplierIdRaw) {
      if (!supplierIds.has(preferredSupplierIdRaw)) {
        result.errors.push(`Row ${lineNum} (${sku}): preferredSupplierId "${preferredSupplierIdRaw}" not found`)
        result.skipped++
        continue
      }
      preferredSupplierId = preferredSupplierIdRaw
    } else if (preferredSupplierNameRaw) {
      preferredSupplierId = supplierIdByName.get(preferredSupplierNameRaw.toLocaleLowerCase('en-US'))
      if (!preferredSupplierId) {
        result.errors.push(`Row ${lineNum} (${sku}): preferred supplier "${preferredSupplierNameRaw}" not found`)
        result.skipped++
        continue
      }
    } else if (hasCsvValue(row, 'preferredSupplierId', 'preferredsupplierid', 'preferredSupplierName', 'preferredsuppliername', 'supplier')) {
      preferredSupplierId = null
    }
    // The marks "webshop pre-order" and "sold free of charge": only a cell that reads as yes or no sets one. An unreadable one is reported: a stored
    // value stays, a new product is not marked.
    const readMark = (column: string, lower: string): boolean | undefined => {
      const raw = readCsvValue(row, column, lower).trim()
      const value = /^(?:1|true|yes|y)$/i.test(raw) ? true : /^(?:0|false|no|n)$/i.test(raw) ? false : undefined
      if (raw && value === undefined) {
        result.errors.push(`Row ${lineNum} (${sku}): ${column} "${raw}" is not TRUE or FALSE — ${existingProduct ? 'left unchanged' : 'not marked'}`)
      }
      return value
    }
    const webshopPreorder = readMark('webshopPreorder', 'webshoppreorder')
    const soldFree = readMark('soldFree', 'soldfree')
    const preferredSupplierLocked = hasCsvValue(row, 'preferredSupplierLocked', 'preferredsupplierlocked')
      ? parseCsvBoolean(readCsvValue(row, 'preferredSupplierLocked', 'preferredsupplierlocked'))
      : undefined
    const categoryName = cleanProductCategoryName(readCsvValue(row, 'category', 'productCategory', 'productcategory'))
    if (categoryName && categoryName.length > PRODUCT_CATEGORY_NAME_MAX_LENGTH) {
      result.errors.push(`Row ${lineNum} (${sku}): category must be ${PRODUCT_CATEGORY_NAME_MAX_LENGTH} characters or fewer`)
      result.skipped++
      continue
    }

      try {
        const barcode = hasCsvValue(row, 'barcode') ? row['barcode']!.trim() : undefined
        const mpn = hasCsvValue(row, 'mpn', 'MPN') ? readCsvValue(row, 'mpn', 'MPN').trim() : undefined
      if (barcode) {
        // A product keeping its own barcode is not judged; a new one is refused in either spelling.
        const spellings = existingId && productIdToBarcode.get(existingId) === barcode ? [barcode] : barcodeVariants(barcode)
        if (spellings.some((spelling) => (barcodeToId.get(spelling) ?? existingId) !== existingId)) {
          result.errors.push(`Row ${lineNum} (${sku}): barcode "${barcode}" is already in use`)
          result.skipped++
          continue
        }
      }

      if (existingProduct) {
        const updateData: Record<string, unknown> = {}
        if (name) updateData.name = name
        if (hasCsvValue(row, 'description')) updateData.description = row['description']!.trim()
        if (rawType) updateData.type = type as ProductType
        if (parentProductId || parentSku) updateData.parentId = parentId
        if (barcode) updateData.barcode = barcode
        if (mpn !== undefined) updateData.mpn = mpn
        if (hasCsvValue(row, 'weight')) updateData.weight = row['weight']!.trim()
        // bhdm.7: update origin only when the CSV supplies a VALID country — a blank/invalid cell never clears
        // an existing origin; a nonblank unrecognised value is warned.
        if (csvOriginIso) updateData.countryOfOrigin = csvOriginIso
        else if (csvOriginRaw) result.errors.push(`Row ${lineNum} (${sku}): unrecognised countryOfOrigin "${csvOriginRaw}" — existing origin left unchanged`)
        if (hasCsvValue(row, 'widthCm', 'widthcm')) updateData.widthCm = readCsvValue(row, 'widthCm', 'widthcm').trim()
        if (hasCsvValue(row, 'heightCm', 'heightcm')) updateData.heightCm = readCsvValue(row, 'heightCm', 'heightcm').trim()
        if (hasCsvValue(row, 'depthCm', 'depthcm')) updateData.depthCm = readCsvValue(row, 'depthCm', 'depthcm').trim()
        if (hasCsvValue(row, 'salesPriceBase', 'salespricegbp')) updateData.salesPriceBase = readCsvValue(row, 'salesPriceBase', 'salespricegbp').trim()
        if (hasCsvValue(row, 'salePriceBase', 'salepricegbp')) updateData.salePriceBase = readCsvValue(row, 'salePriceBase', 'salepricegbp').trim()
        if (hasCsvValue(row, 'salesPriceTaxInclusive', 'salespricetaxinclusive')) updateData.salesPriceTaxInclusive = parseCsvBoolean(readCsvValue(row, 'salesPriceTaxInclusive', 'salespricetaxinclusive'))
        if (hasCsvValue(row, 'stockUnit', 'stockunit')) updateData.stockUnit = readCsvValue(row, 'stockUnit', 'stockunit').trim()
        if (hasCsvValue(row, 'oversellAllowed', 'oversellallowed')) updateData.oversellAllowed = parseCsvBoolean(readCsvValue(row, 'oversellAllowed', 'oversellallowed'))
        if (webshopPreorder !== undefined) updateData.webshopPreorder = webshopPreorder
        if (soldFree !== undefined) updateData.soldFree = soldFree
        if (hasCsvValue(row, 'imageUrl', 'imageurl')) updateData.imageUrl = readCsvValue(row, 'imageUrl', 'imageurl').trim()
        if (preferredSupplierId !== undefined) {
          updateData.preferredSupplierId = preferredSupplierId
          updateData.preferredSupplierUpdatedAt = preferredSupplierId ? new Date() : null
        }
        if (preferredSupplierLocked !== undefined) updateData.preferredSupplierLocked = preferredSupplierLocked
        // An invalid cell no longer counts as "the CSV asked for a lifecycle change" — writing
        // the snapshot value on its behalf is exactly how a concurrent archive got reverted.
        if ((lifecycleStatusRaw && lifecycleStatusValid) || hasCsvValue(row, 'active')) {
          updateData.active = deriveLegacyActiveFromLifecycleStatus(lifecycleStatus)
          updateData.lifecycleStatus = lifecycleStatus
        }

        const requestedParentId = (updateData.parentId as string | null | undefined) ?? existingProduct.parentId
        const previewParent = requestedParentId ? (productById.get(requestedParentId) ?? null) : null
        const structureValidation = preview && requestedParentId && previewParent && previewParent.type === ProductType.VARIABLE
          ? {
              ok: true as const,
              current: existingProduct,
              normalizedParentId: requestedParentId,
              clearComponents: existingProduct.type === ProductType.KIT || existingProduct.type === ProductType.BOM
                ? !(((updateData.type as ProductType | undefined) ?? existingProduct.type) === ProductType.KIT || ((updateData.type as ProductType | undefined) ?? existingProduct.type) === ProductType.BOM)
                : false,
              clearExternalMapping: existingProduct.type !== (((updateData.type as ProductType | undefined) ?? existingProduct.type))
                || existingProduct.parentId !== requestedParentId,
            }
          : await validateProductStructureChange({
              productId: existingProduct.id,
              type: (updateData.type as ProductType | undefined) ?? existingProduct.type,
              parentId: requestedParentId,
            })
        if (!structureValidation.ok) {
          result.errors.push(`Row ${lineNum} (${sku}): ${structureValidation.message}`)
          result.skipped++
          continue
        }

        let effectiveCategoryId = existingProduct.categoryId
        if (categoryName && preview) {
          effectiveCategoryId = await resolveImportedCategoryId(categoryName)
          updateData.categoryId = effectiveCategoryId
        }

        // Declared out here because the in-run cache below reads it, outside this block.
        // Carried as the transaction's RETURN value rather than a closure assignment, which
        // TypeScript cannot narrow through.
        type EffectiveStructure = { type: ProductType; parentId: string | null }
        type RenameOutcome =
          | { conflict: 'moved' | 'taken' | 'structure' | 'in-flight-sales' }
          | { conflict: 'barcode-twin'; twin: BarcodeTwin }
          | { conflict: null; structure: EffectiveStructure; status: ReturnType<typeof lifecycleFields> | null; followed: StatusChange[] }
        let effectiveStructure: EffectiveStructure | null = null
        let writtenStatus: ReturnType<typeof lifecycleFields> | null = null
        if (!preview) {
          let resolvedCategoryId: string | null = null
          // A row that loses a deadlock is tried once more: nothing of it has happened outside the transaction.
          const outcome: RenameOutcome = await retryOnceOnDeadlock(() => db.$transaction(async (tx): Promise<RenameOutcome> => {
            // o3d-zjsb5.9 round 2: the GRAPH lock FIRST, then the per-SKU locks — the same order
            // pass 2 and the editor use, which is what keeps the two lock families deadlock-free.
            // This transaction now reconciles the BOM recipe on a type change, so it is a
            // component-graph writer and has to join that protocol; taking the per-SKU lock first
            // and the graph lock afterwards would invert the order against pass 2 and deadlock two
            // concurrent imports.
            await tx.$executeRaw`SELECT pg_advisory_xact_lock(${COMPONENT_GRAPH_WRITE_LOCK_KEY})`
            // o3d-42hw: this row can RENAME an existing product, which frees one sku and
            // claims another, so it belongs in the write protocol exactly as the create does.
            // Both skus are locked; the helper collapses them when the sku is unchanged.
            await lockProductSkusForWrite(tx, [sku, existingProduct.sku])
            if (barcode) await lockProductBarcodes(tx, [barcode])

            // Re-read under the locks. `existingProduct` is a PRE-LOCK snapshot, and this row
            // depends on it twice over: to choose the lock set, and — because an omitted CSV
            // column means "preserve current" — to supply the defaults below.
            const current = await tx.product.findUnique({
              where: { id: existingProduct.id },
              select: { sku: true, type: true, parentId: true, barcode: true },
            })
            if (!current) return { conflict: 'moved' as const }

            if (barcode && current.barcode !== barcode) {
              const twin = await findBarcodeTwin(tx, barcode, existingProduct.id)
              if (twin) return { conflict: 'barcode-twin' as const, twin }
            }

            // The lock set was chosen for the snapshot's sku. It still covers this product
            // when a concurrent writer merely performed the rename this row wanted anyway —
            // both skus are held either way — so that case proceeds rather than dropping the
            // row's other updates. Any other move means the locks are against the wrong thing.
            if (current.sku !== existingProduct.sku && current.sku !== sku) return { conflict: 'moved' as const }

            // The destination sku may have been taken since the pre-transaction check.
            if (sku !== existingProduct.sku) {
              const taken = await tx.product.findFirst({
                where: { sku, NOT: { id: existingProduct.id } },
                select: { id: true },
              })
              if (taken) return { conflict: 'taken' as const }
            }

            // Re-validated under the locks, against tx: `structureValidation` was decided
            // before this transaction, and type/parentId are written unconditionally below.
            //
            // The DEFAULTS come from `current`, not the snapshot. An omitted column means
            // "preserve what the product has", so defaulting to a stale value models a
            // transformation the row never asked for: a product that went SIMPLE -> KIT
            // before these locks were taken would be validated as a KIT -> SIMPLE conversion,
            // and since updateData omits `type` the write leaves it KIT while the resulting
            // clearComponents / clearExternalMapping delete its components and drop its
            // external mapping (Codex review, r2).
            const revalidated = await validateProductStructureChange({
              productId: existingProduct.id,
              type: (updateData.type as ProductType | undefined) ?? current.type,
              parentId: (updateData.parentId as string | null | undefined) ?? current.parentId,
              client: tx,
            })
            if (!revalidated.ok) return { conflict: 'structure' as const }

            // o3d-4kfh r5 (Codex finding 1): the KIT-ness guard runs BEFORE the type is written,
            // and on EVERY KIT-ness change — not only the `clearComponents` ones. KIT <-> BOM keeps
            // components (so clearComponents is false) while flipping whether fulfilment expands
            // them, which is exactly the reinterpretation this refuses. Same reasoning as the
            // editor; see app/actions/products.ts and the guard module for why this is best-effort
            // rather than atomic (o3d-57b0).
            const kitnessMutation = {
              kind: 'kitness' as const,
              currentType: current.type,
              nextType: (updateData.type as ProductType | undefined) ?? current.type,
            }
            if (componentGraphMutationAffectsFulfillment(kitnessMutation)) {
              const inFlight = await findComponentGraphEditBlockers(tx, existingProduct.id, kitnessMutation)
              if (inFlight.length > 0) return { conflict: 'in-flight-sales' as const }
            }

            if (categoryName) {
              resolvedCategoryId = await resolveImportedCategoryId(categoryName, tx)
            }
            // Lock order: the target category first (primary-category-link), then the parent product and this one (status-inheritance).
            if (categoryName && resolvedCategoryId) await lockTargetCategories(tx, [resolvedCategoryId])
            // The status columns: the file's cell is the product's OWN status (export writes the own one), and a change of
            // parent re-derives the shown one. Parent row first, then this one.
            const statusRequested = updateData.lifecycleStatus as ProductLifecycleStatus | undefined
            let status: ReturnType<typeof lifecycleFields> | null = null
            let shownBefore: ProductLifecycleStatus | null = null
            let ownBefore: ProductLifecycleStatus | null = null
            if (statusRequested !== undefined || (current.parentId ?? null) !== revalidated.normalizedParentId) {
              const parentStatus = await lockProductStatus(tx, revalidated.normalizedParentId)
              shownBefore = await lockProductStatus(tx, existingProduct.id)
              const stored = await tx.product.findUniqueOrThrow({
                where: { id: existingProduct.id },
                select: { lifecycleStatus: true, ownLifecycleStatus: true },
              })
              status = lifecycleFields(statusRequested ?? ownStatusOf(stored), parentStatus)
              ownBefore = ownStatusOf(stored)
            }

            const primaryBefore = categoryName && resolvedCategoryId ? await readPrimaryCategories(tx, [existingProduct.id], [resolvedCategoryId]) : []
            await tx.product.update({
              where: { id: existingProduct.id },
              data: {
                ...updateData,
                ...(status ?? {}),
                ...(categoryName ? { categoryId: resolvedCategoryId } : {}),
                ...(sku !== existingProduct.sku ? { sku } : {}),
                parentId: revalidated.normalizedParentId,
                ...(revalidated.clearExternalMapping ? { externalProductId: null } : {}),
              },
            })
            await movePrimaryCategories(tx, primaryBefore)
            if (revalidated.clearComponents) {
              // Losing KIT-ness was already refused above, before the type moved. BOM -> SIMPLE
              // reaches here unguarded on purpose: fulfilment never expanded that BOM's components.
              await tx.productComponent.deleteMany({ where: { productId: existingProduct.id } })
            }
            // o3d-4kfh r6: bump the graph version for this product and every KIT above it, in the
            // same transaction as the type write. An allocation that read the OLD recipe stamped the
            // old version, so commitment and dispatch now refuse it even when the guard above saw an
            // empty blocker set because that allocation's transaction was still open.
            await bumpFulfillmentGraphVersions(tx, existingProduct.id, kitnessMutation)

            // o3d-zjsb5.9 round 2, finding 1b: the clearComponents delete left `BomItem` BEHIND. Placed
            // AFTER the fulfilment-graph bump deliberately: that bump must stay adjacent to the write it
            // describes (tests/products/component-graph-edit-guard.test.ts asserts the proximity), and the
            // manufacturing mirror is separate bookkeeping that depends on neither. Reconciling
            // on the type this transaction just wrote covers all four directions, which
            // `clearComponents` alone cannot — it is FALSE for KIT -> BOM, where the components are
            // kept and the product now needs a claimed Bom or planning has no recipe for it.
            //
            // This transaction holds the GRAPH lock (taken first, above) and the per-SKU locks, so
            // the reconcile runs under the same protection as pass 2's component write.
            const importReconcile = await reconcileBomRecipeForProductType(tx, {
              productId: existingProduct.id,
              sku,
              type: (updateData.type as string | undefined) ?? current.type,
            })
            if (importReconcile.kind === 'cycle') {
              throw new BomRecipeCycleError(
                `Row ${lineNum} (${sku}): changing this product's type would make the manufacturing BOM graph `
                + `circular (${importReconcile.path.join(' -> ')}) — the row was not written`,
              )
            }
            if (importReconcile.kind === 'claim-contended') {
              throw new BomRecipeCycleError(
                `Row ${lineNum} (${sku}): another writer claimed this product's manufacturing BOM while the import `
                + 'was running — the row was not written, re-run to pick it up',
              )
            }
            // EXHAUSTIVE (round 8), for the same reason as the component pass: this listed the kinds it
            // knew, so round 8's `active-duplicates` would have fallen through and committed the type
            // write with a recipe planning double-counts. Anything that is not a success refuses.
            if (importReconcile.kind !== 'synced' && importReconcile.kind !== 'retired') {
              throw new BomRecipeCycleError(
                `Row ${lineNum} (${sku}): ${describeBomRecipeRefusal(importReconcile)}`,
              )
            }
            // The structure this row ACTUALLY committed, for the in-run cache below. The
            // locked defaults can preserve a concurrent type/parent, so the pre-lock values
            // no longer describe the row (Codex review, r3).
            const followed = status && status.lifecycleStatus !== shownBefore ? await rederiveChildren(tx, existingProduct.id) : []
            if (queuesShop && status && (status.lifecycleStatus !== shownBefore || status.ownLifecycleStatus !== ownBefore)) {
              shopQueued.push(...await queueShopStatusSync(tx, [existingProduct.id]))
              await queueWmsDiscontinueSync(tx, [existingProduct.id], { warehouse: warehouseSync })
            }
            return {
              conflict: null,
              status,
              followed,
              structure: {
                type: (updateData.type as ProductType | undefined) ?? current.type,
                parentId: revalidated.normalizedParentId,
              },
            }
          }))
          // Returned, not thrown, so that each says in its own words what happened (a throw ends only its row: the catch at the end of the loop).
          if (outcome.conflict === 'in-flight-sales') {
            result.errors.push(
              `Row ${lineNum} (${sku}): this product's type could not be changed because sales orders are `
              + 'still in flight against its component graph (holding allocations, or picking/packed '
              + 'shipments) — changing whether it is a kit changes what those orders are deemed to require, '
              + 'so the row was skipped. Dispatch, deallocate or cancel those orders and re-run; already '
              + 'shipped, completed, delivered or cancelled orders do not block',
            )
            result.skipped++
            continue
          }
          if (outcome.conflict === 'barcode-twin') {
            result.errors.push(`Row ${lineNum} (${sku}): ${barcodeTwinMessage(barcode!, outcome.twin)} — the row was not written`)
            result.skipped++
            continue
          }
          if (outcome.conflict) {
            result.errors.push(
              `Row ${lineNum} (${sku}): another writer changed this product while the import was running `
              + `(${outcome.conflict}) — re-run to pick it up`,
            )
            result.skipped++
            continue
          }
          effectiveStructure = outcome.structure
          writtenStatus = outcome.status
          followedParent.push(...outcome.followed)
          rememberImportedCategoryId(categoryName, resolvedCategoryId)
          if (categoryName) effectiveCategoryId = resolvedCategoryId
        }
        if (existingProduct.sku !== sku) {
          skuToId.delete(existingProduct.sku)
          skuToId.set(sku, existingProduct.id)
        }
        const previousBarcode = productIdToBarcode.get(existingProduct.id) ?? null
        if (previousBarcode && previousBarcode !== barcode) {
          barcodeToId.delete(previousBarcode)
        }
        if (barcode) {
          barcodeToId.set(barcode, existingProduct.id)
        }
        productIdToBarcode.set(existingProduct.id, barcode ?? previousBarcode)
        productById.set(existingProduct.id, {
          ...existingProduct,
          sku,
          barcode: barcode ?? previousBarcode,
          mpn: mpn ?? existingProduct.mpn,
          // Prefer what the locked transaction actually committed. Caching the pre-lock
          // values let a LATER row for this same product preflight against structure that
          // was never written (Codex review, r3). Preview has no transaction, so it keeps
          // the projected values.
          type: effectiveStructure?.type ?? ((updateData.type as ProductType | undefined) ?? existingProduct.type),
          parentId: effectiveStructure ? effectiveStructure.parentId : structureValidation.normalizedParentId,
          categoryId: effectiveCategoryId,
          lifecycleStatus: writtenStatus?.lifecycleStatus ?? existingProduct.lifecycleStatus,
          ownLifecycleStatus: writtenStatus?.ownLifecycleStatus ?? existingProduct.ownLifecycleStatus,
        })
        touchedProducts.push({ id: existingProduct.id, lifecycleStatus: writtenStatus?.lifecycleStatus ?? existingProduct.lifecycleStatus })
        updatedProductIds.add(existingProduct.id)
        result.updated++
        rowOutcome = 'updated'
      } else {
        const createData = {
          sku,
          name,
          description: hasCsvValue(row, 'description') ? row['description']!.trim() : null,
          type: type as ProductType,
          parentId,
          barcode: barcode ?? null,
          mpn: mpn ?? null,
          weight: hasCsvValue(row, 'weight') ? row['weight']!.trim() : null,
          widthCm: hasCsvValue(row, 'widthCm', 'widthcm') ? readCsvValue(row, 'widthCm', 'widthcm').trim() : null,
          heightCm: hasCsvValue(row, 'heightCm', 'heightcm') ? readCsvValue(row, 'heightCm', 'heightcm').trim() : null,
          depthCm: hasCsvValue(row, 'depthCm', 'depthcm') ? readCsvValue(row, 'depthCm', 'depthcm').trim() : null,
          salesPriceBase: hasCsvValue(row, 'salesPriceBase', 'salespricegbp') ? readCsvValue(row, 'salesPriceBase', 'salespricegbp').trim() : null,
          salePriceBase: hasCsvValue(row, 'salePriceBase', 'salepricegbp') ? readCsvValue(row, 'salePriceBase', 'salepricegbp').trim() : null,
          salesPriceTaxInclusive: hasCsvValue(row, 'salesPriceTaxInclusive', 'salespricetaxinclusive') ? parseCsvBoolean(readCsvValue(row, 'salesPriceTaxInclusive', 'salespricetaxinclusive')) : false,
          stockUnit: hasCsvValue(row, 'stockUnit', 'stockunit') ? readCsvValue(row, 'stockUnit', 'stockunit').trim() : 'pcs',
          oversellAllowed: hasCsvValue(row, 'oversellAllowed', 'oversellallowed') ? parseCsvBoolean(readCsvValue(row, 'oversellAllowed', 'oversellallowed')) : true,
          webshopPreorder: webshopPreorder ?? false,
          soldFree: soldFree ?? false,
          imageUrl: hasCsvValue(row, 'imageUrl', 'imageurl') ? readCsvValue(row, 'imageUrl', 'imageurl').trim() : null,
          preferredSupplierId: preferredSupplierId ?? null,
          preferredSupplierLocked: preferredSupplierLocked ?? false,
          preferredSupplierUpdatedAt: preferredSupplierId ? new Date() : null,
          active: deriveLegacyActiveFromLifecycleStatus(lifecycleStatus),
          lifecycleStatus,
          // bhdm.7: import origin from the CSV when present + valid (else null). Additive operator-supplied
          // data — never defaulted, so it cannot silently relabel a product.
          countryOfOrigin: csvOriginIso,
        }
        const previewParent = createData.parentId ? (productById.get(createData.parentId) ?? null) : null
        const structureValidation = preview && createData.parentId && previewParent
          ? previewParent.type === ProductType.VARIABLE
            ? {
                ok: true as const,
                current: null,
                normalizedParentId: createData.parentId,
                clearComponents: false,
                clearExternalMapping: false,
              }
            : {
                ok: false as const,
                fieldErrors: { parentId: ['Parent product must be an existing variable product'] },
                message: 'Parent product must be an existing variable product',
              }
          : await validateProductStructureChange({
              type: createData.type,
              parentId: createData.parentId,
            })
        if (!structureValidation.ok) {
          result.errors.push(`Row ${lineNum} (${sku}): ${structureValidation.message}`)
          result.skipped++
          continue
        }

        let giftCardLeftUnmarked = false
        if (preview) giftCardLeftUnmarked = (await giftCardMarkForNewVariation(db, structureValidation.normalizedParentId, mayMarkGiftCards)).unmarked
        const created = preview
          ? {
              id: `preview-product:${sku}`,
              sku,
              barcode: barcode ?? null,
              mpn: mpn ?? null,
              type: createData.type,
              parentId: structureValidation.normalizedParentId,
              categoryId: await resolveImportedCategoryId(categoryName),
              lifecycleStatus,
              ownLifecycleStatus: lifecycleStatus,
            }
          : await db.$transaction(async (tx) => {
              // o3d-42hw: join the per-SKU write protocol. The uniqueness decision that led
              // here was made against a snapshot taken before this transaction, so a
              // WooCommerce import or a manual create landing in between raised a P2002 that
              // aborted the row — and, inside an interactive transaction, the transaction
              // with it (o3d-md4q).
              // o3d-1a84: the PARENT's sku too. The structure validation above ran before this
              // transaction and only the new child was locked, so the WooCommerce sync could
              // change the parent from VARIABLE to SIMPLE in between and this would commit a
              // child pointing at a parent that can no longer have children. Both skus go
              // through the one helper so they are acquired in the single ascending id order.
              //
              // THIS CLOSES ONE ORDERING, NOT BOTH. If the CSV wins the lock and commits the
              // child, the WooCommerce sync then acquires the same lock and writes type=SIMPLE
              // without checking for existing children, recreating the same forbidden state
              // from the other side. The lock makes the two writers serialize; it cannot make
              // the second one care. That half needs the WC sync to consult the editor's
              // transform blockers, which it currently bypasses entirely — o3d-0hhu.
              const parentIdToWrite = structureValidation.normalizedParentId
              const parentSkuToLock = parentIdToWrite ? productById.get(parentIdToWrite)?.sku ?? null : null
              await lockProductSkusForWrite(tx, parentSkuToLock ? [sku, parentSkuToLock] : [sku])

              const taken = await tx.product.findUnique({ where: { sku }, select: { id: true } })
              // Returned, not thrown, so that the row is reported in words of its own.
              if (taken) return null

              if (barcode) {
                await lockProductBarcodes(tx, [barcode])
                const twin = await findBarcodeTwin(tx, barcode, null)
                if (twin) return { twin }
              }

              if (parentIdToWrite) {
                const parent = await tx.product.findUnique({
                  where: { id: parentIdToWrite },
                  select: { sku: true, type: true },
                })
                // The lock set was chosen from a pre-transaction snapshot of the parent, so a
                // rename since then means we hold the lock for a sku it no longer has.
                if (!parent || parent.sku !== parentSkuToLock) return 'parent-moved' as const
                if (parent.type !== ProductType.VARIABLE) return 'parent-not-variable' as const
              }

              const createCategoryId = await resolveImportedCategoryId(categoryName, tx)
              // The category before the parent row, as in every writer of both.
              await lockTargetCategories(tx, [createCategoryId])
              const parentMark = await giftCardMarkForNewVariation(tx, structureValidation.normalizedParentId, mayMarkGiftCards)
              giftCardLeftUnmarked = parentMark.unmarked
              const row = await tx.product.create({
                data: {
                  ...createData,
                  countryOfOriginStandIn: csvOriginIso ? false : null,
                  ...parentMark.data,
                  categoryId: createCategoryId,
                  parentId: structureValidation.normalizedParentId,
                  ...await lifecycleFieldsFor(tx, structureValidation.normalizedParentId, lifecycleStatus),
                },
              })
              if (queuesShop) shopQueued.push(...await queueShopStatusSync(tx, [row.id]))
              return row
            })
        if (created === 'parent-moved' || created === 'parent-not-variable') {
          result.errors.push(
            created === 'parent-not-variable'
              ? `Row ${lineNum} (${sku}): its parent stopped being a variable product while the import was running — not created`
              : `Row ${lineNum} (${sku}): its parent was renamed while the import was running — re-run to pick it up`,
          )
          result.skipped++
          continue
        }
        if (created && 'twin' in created) {
          result.errors.push(`Row ${lineNum} (${sku}): ${barcodeTwinMessage(barcode!, created.twin)} — not created`)
          result.skipped++
          continue
        }
        if (!created) {
          result.errors.push(
            `Row ${lineNum} (${sku}): another writer created this SKU while the import was running — re-run to pick it up`,
          )
          result.skipped++
          continue
        }
        rememberImportedCategoryId(categoryName, created.categoryId)
        skuToId.set(sku, created.id)
        if (barcode) {
          barcodeToId.set(barcode, created.id)
        }
        productIdToBarcode.set(created.id, barcode ?? null)
        productById.set(created.id, {
          id: created.id,
          sku: created.sku,
          barcode: created.barcode,
          mpn: created.mpn,
          type: created.type,
          parentId: created.parentId,
          categoryId: created.categoryId,
          lifecycleStatus: created.lifecycleStatus,
          ownLifecycleStatus: created.ownLifecycleStatus,
        })
        if (giftCardLeftUnmarked) result.errors.push(`Row ${lineNum} (${sku}): ${UNMARKED_GIFT_CARD_VARIATION}`)
        // bhdm.7: a nonblank origin that did not resolve to a valid country is imported as unset + warned.
        if (csvOriginRaw && !csvOriginIso) {
          result.errors.push(`Row ${lineNum} (${sku}): unrecognised countryOfOrigin "${csvOriginRaw}" — imported without an origin`)
        }
        touchedProducts.push({ id: created.id, lifecycleStatus: created.lifecycleStatus })
        createdProductIds.add(created.id)
        result.created++
        rowOutcome = 'created'
      }

      // Track components for second pass
      const componentsStr = (row['components'] ?? '').trim()
      // Gated on the COMMITTED type, which the locked transaction has just written into
      // productById, rather than the pre-lock `type`. Pass 2 re-checks under its own lock
      // regardless, so this is not what makes it safe — it stops the common case queueing a
      // row only to reject it later with a conflict the operator did not cause (o3d-w998).
      const committedType = productById.get(skuToId.get(sku) ?? '')?.type ?? type
      if (componentsStr && COMPONENT_BEARING_TYPES.has(committedType)) {
        const componentProductId = skuToId.get(sku)
        if (componentProductId) {
          componentRows.push({ lineNum, sku, productId: componentProductId, components: componentsStr, rowOutcome, componentFailureCounted: false })
        }
      }

      // Custom field cells, applied after the product rows (third pass). Blank cells are skipped: they mean "unchanged".
      if (customFieldByHeader.size > 0) {
        const cells: Record<string, string> = {}
        for (const [header, definition] of customFieldByHeader) {
          const cell = row[header]
          if (typeof cell === 'string' && cell.trim() !== '') cells[definition.id] = cell
        }
        const customFieldProductId = skuToId.get(sku)
        if (Object.keys(cells).length > 0 && customFieldProductId) customFieldRows.push({ lineNum, sku, productId: customFieldProductId, cells })
      }
    } catch (e: unknown) {
      const msg = e instanceof Error ? e.message : String(e)
      result.errors.push(`Row ${lineNum} (${sku}): ${msg}`)
      result.skipped++
    }
  }

  // Pass 2: Set up components for KIT/BOM products
  for (const cr of componentRows) {
    const productId = cr.productId

    // Parse "SKU1:qty;SKU2:qty" format
    const components: { componentId: string; qty: number }[] = []
    let hasComponentError = false

    for (const part of parseComponentsCell(cr.components)) {
      if (!part.ok) {
        result.errors.push(`Row ${cr.lineNum}: invalid component "${part.sku}": ${part.reason}`)
        hasComponentError = true
        continue
      }
      const componentId = skuToId.get(part.sku)
      if (!componentId) {
        result.errors.push(`Row ${cr.lineNum}: component SKU "${part.sku}" not found`)
        hasComponentError = true
        continue
      }
      components.push({ componentId, qty: part.qty })
    }

    if (hasComponentError) {
      result.errors.push(`Row ${cr.lineNum}: ${cr.sku} components were not updated because one or more component values were invalid`)
      recordComponentRowFailure(result, cr)
      continue
    }

    if (components.length > 0) {
      // Preflight only. The authoritative check runs under the graph lock inside the write
      // transaction below — this one reads a graph another writer may change before we commit.
      const preflight = await detectComponentCycle(productId, components.map((c) => c.componentId))
      if (preflight.kind === 'self') {
        result.errors.push(`Row ${cr.lineNum}: ${cr.sku} cannot be a component of itself`)
        recordComponentRowFailure(result, cr)
        continue
      }
      if (preflight.kind === 'cycle') {
        result.errors.push(`Row ${cr.lineNum}: circular BOM reference detected for ${cr.sku}`)
        recordComponentRowFailure(result, cr)
        continue
      }

      // o3d-zjsb5.9: the same question about the OTHER graph — `bom_items` — so that a DRY RUN can
      // report the refusal that execute will make. `detectComponentCycle` above cannot answer it:
      // its recursive CTE names `product_components` and nothing else. This is a preflight in
      // exactly the sense the one above is: it reads a graph another writer may change, and the
      // authoritative check runs after the write inside the transaction that holds the graph lock.
      if (productById.get(productId)?.type === 'BOM') {
        const bomEdges = await db.bomItem.findMany({
          // See PLANNING_REACHABLE_BOM_EDGES: one shared definition, so this preflight and the
          // authoritative in-transaction walk cannot disagree about what the graph is (round 6).
          where: PLANNING_REACHABLE_BOM_EDGES,
          select: { parentProductId: true, componentProductId: true },
        })
        const bomCycle = detectBomItemCycleAfterReplacement(
          bomEdges,
          productId,
          components.map((component) => component.componentId),
        )
        if (bomCycle) {
          result.errors.push(
            `Row ${cr.lineNum}: ${cr.sku} would make the manufacturing BOM graph circular `
            + `(${bomCycle.join(' -> ')}) — neither the component list nor the BOM recipe was written`,
          )
          recordComponentRowFailure(result, cr)
          continue
        }
      }

      // o3d-hqvrp.105: the preview reports the kit-component refusal the real run will make.
      if (preview && productById.get(productId)?.type === 'KIT') {
        const componentTypes = await db.product.findMany({
          where: { id: { in: components.map((c) => c.componentId) } },
          select: { sku: true, type: true },
        })
        const refusal = findKitComponentRefusal(componentTypes)
        if (refusal) {
          result.errors.push(`Row ${cr.lineNum}: ${cr.sku} — ${refusal} Components were not written.`)
          recordComponentRowFailure(result, cr)
          continue
        }
      }

      try {
        if (!preview) {
          // o3d-w998: this pass runs LONG after the row that queued it, in its own
          // transaction, and the decision to queue it was made on `type` — which falls back
          // to the PRE-LOCK snapshot when the CSV omits the column (`rawType ||
          // existingProduct?.type`). A product converted KIT/BOM -> SIMPLE in between would
          // have had its components deleted and rewritten here even though it no longer
          // accepts any.
          //
          // So the lock is taken HERE and the type re-read under it. Same protocol and
          // namespace as every other Product writer (o3d-42hw), so this contends with the
          // editor and the WooCommerce sync rather than racing them.
          const wrote = await db.$transaction(async (tx) => {
            // o3d-t0zq: the GRAPH lock, before the per-SKU one. A cycle is a property of the
            // graph rather than of any product, so a per-product lock cannot serialize the
            // writers that form one — two writers adding B->C and D->A hold disjoint per-SKU
            // sets, never block, and together close A->B->C->D->A with both cycle checks
            // having passed. Fixed order relative to the per-SKU lock below keeps the two
            // families deadlock-free.
            await tx.$executeRaw`SELECT pg_advisory_xact_lock(${COMPONENT_GRAPH_WRITE_LOCK_KEY})`
            await lockProductSkusForWrite(tx, [cr.sku])
            const current = await tx.product.findUnique({
              where: { id: productId },
              select: { sku: true, type: true },
            })
            // The lock is on cr.sku, but the product is addressed by the id `skuToId` held at
            // the END of pass 1 — a rename since then means we hold the lock for a sku this
            // product no longer has, so it protects nothing. Same lock-set verification the
            // rename path needs (o3d-42hw).
            if (!current || current.sku !== cr.sku) return false
            if (!COMPONENT_BEARING_TYPES.has(current.type)) return false

            // Re-checked under the graph lock, against tx. The preflight above proved nothing
            // about the graph this transaction is committing into.
            const cycle = await detectComponentCycle(productId, components.map((c) => c.componentId), tx)
            if (cycle.kind !== 'ok') return false

            // o3d-hqvrp.105: same kit-component rule as the editor (no variable parent, not all non-inventory).
            if (current.type === 'KIT') {
              const componentTypes = await tx.product.findMany({
                where: { id: { in: components.map((c) => c.componentId) } },
                select: { sku: true, type: true },
              })
              const refusal = findKitComponentRefusal(componentTypes)
              if (refusal) return { refused: refusal }
            }

            // o3d-4kfh r5: same in-flight sales refusal as the editor. A bulk CSV pass is not a
            // licence to retroactively rewrite what an already-allocated or already-picking order
            // requires — the corruption it produces (an incomplete kit dispatched, credited as a
            // partial kit, reported by nothing) is identical however the graph was edited. Reported
            // per row rather than aborting the import, so the remaining rows still land.
            //
            // `kind: 'components'` with the type read under the lock: on a BOM this is a no-op, so a
            // CSV that maintains manufacturing recipes is no longer refused for a sales reason.
            const componentMutation = {
              kind: 'components' as const,
              currentType: current.type,
            }
            const inFlight = await findComponentGraphEditBlockers(tx, productId, componentMutation)
            if (inFlight.length > 0) return 'in-flight-sales' as const

            await tx.productComponent.deleteMany({ where: { productId } })
            await tx.productComponent.createMany({
              data: components.map((c, i) => ({
                productId,
                componentId: c.componentId,
                qty: c.qty,
                sortOrder: i,
              })),
            })
            // o3d-4kfh r6: the CAS half of the same protection — see the kitness path above. A no-op
            // on a BOM, whose component list no sales line expands.
            await bumpFulfillmentGraphVersions(tx, productId, componentMutation)

            // o3d-zjsb5.9: THE SECOND REPRESENTATION. `ProductComponent` is what fulfilment and
            // production-order consumption read; `Bom`/`BomItem` is what PLANNING reads
            // (replenishment component explosion, reorder-MO generation, manufacturing
            // analytics). Nothing wrote the second one from any importer, so a Qoblex BOM loaded
            // through this CSV was sellable and invisible to planning, with no guard, constraint
            // or log saying so.
            //
            // It is written HERE — same transaction, same advisory lock, same parsed component
            // list — rather than by a second importer or a seeding script, so the two
            // representations cannot be written from two different sources at two different
            // times. That is what makes drift unrepresentable for anything this code wrote,
            // instead of merely checked afterwards. `findBomRecipeDrift` covers the rows this
            // code did NOT write.
            //
            // BOM ONLY. A KIT is consumed at sale, never manufactured: it has no production
            // order, so a Bom for it would be a recipe with no reader. Its recipe is the
            // ProductComponent list and nothing else.
            if (current.type === 'BOM') {
              const bomOutcome = await syncBomRecipeFromProductComponents(tx, {
                productId,
                sku: current.sku,
                components: components.map((component) => ({
                  componentProductId: component.componentId,
                  qty: component.qty,
                })),
              })
              if (bomOutcome.kind === 'cycle') {
                // THROWN, not returned: the `ProductComponent` write above has already happened
                // in this transaction and must not commit either. Landing one representation of a
                // recipe the other refuses is the exact split this change exists to prevent.
                throw new BomRecipeCycleError(
                  `Row ${cr.lineNum}: ${cr.sku} would make the manufacturing BOM graph circular `
                  + `(${bomOutcome.path.join(' -> ')}) — neither the component list nor the BOM recipe was `
                  + 'written. This can happen when an older BOM recipe for a DIFFERENT product still lists '
                  + 'this one as its parent; re-import that product\'s recipe too, or clear it',
                )
              }
              // EXHAUSTIVE, not a list of the kinds I happened to think of (round 6, finding 3).
              // `claim-contended` was previously ignored, and ignoring it returned `true` and
              // COMMITTED the `ProductComponent` write with no claimed Bom -- the sellable-but-
              // unmanufacturable state this whole change exists to remove, reintroduced by the very
              // compare-and-set added to prevent a different form of it. A type conversion by a
              // concurrent editor does NOT take the graph lock, so losing the CAS is reachable here.
              //
              // Written as `!== 'written'` so a future outcome kind cannot be silently dropped: a
              // new kind fails closed, loudly, instead of committing half a recipe.
              if (bomOutcome.kind !== 'written') {
                throw new BomRecipeCycleError(
                  `Row ${cr.lineNum}: ${cr.sku} — ${describeBomRecipeRefusal(bomOutcome)}. Neither the `
                  + 'component list nor the BOM recipe was written for this row.',
                )
              }
            }
            return true
          })
          if (typeof wrote === 'object' && wrote !== null) {
            result.errors.push(`Row ${cr.lineNum}: ${cr.sku} — ${wrote.refused} Components were not written.`)
            recordComponentRowFailure(result, cr)
            continue
          }
          if (wrote === 'in-flight-sales') {
            result.errors.push(
              `Row ${cr.lineNum}: ${cr.sku} has sales orders still in flight against its component graph `
              + '(holding allocations, or picking/packed shipments) — components were not written, because '
              + 'changing them would retroactively change what those orders require. Dispatch, deallocate '
              + 'or cancel those orders and re-run; already shipped, completed, delivered or cancelled '
              + 'orders do not block',
            )
            recordComponentRowFailure(result, cr)
            continue
          }
          if (!wrote) {
            // Reported, not silent: the operator supplied components for this row and none
            // were written. Returning rather than throwing keeps the remaining rows going.
            result.errors.push(
              `Row ${cr.lineNum}: ${cr.sku} no longer accepts components (its type changed while the import `
              + 'was running) — components were not written',
            )
            recordComponentRowFailure(result, cr)
            continue
          }
          const product = touchedProducts.find((entry) => entry.id === productId)
          if (!product) {
            const lifecycleRow = await db.product.findUnique({
              where: { id: productId },
              select: { lifecycleStatus: true },
            })
            if (lifecycleRow) {
              touchedProducts.push({ id: productId, lifecycleStatus: lifecycleRow.lifecycleStatus })
            }
          }
        }
      } catch (e: unknown) {
        // o3d-zjsb5.9: reported with its own message, and counted as a SKIPPED row. The generic
        // branch below prefixes "Components for <sku>:" and leaves `skipped` untouched, which for
        // a refusal (as opposed to an unexpected fault) would under-report the row count in the
        // dry-run preview the operator decides on.
        if (e instanceof BomRecipeCycleError) {
          result.errors.push(e.message)
          recordComponentRowFailure(result, cr)
          continue
        }
        const msg = e instanceof Error ? e.message : String(e)
        result.errors.push(`Components for ${cr.sku}: ${msg}`)
        recordComponentRowFailure(result, cr)
      }
    }
  }

  // Pass 3: custom field values. A value that does not parse (or is not one of a dropdown's choices) is reported for its row; the product
  // itself has already been created or updated and keeps its other values. A preview only validates.
  // The acting user for the audit rows is read only when there is something to write (a system-actor import has no session).
  const customFieldActorId = !preview && customFieldRows.length > 0 && system?.systemImportToken !== SYSTEM_IMPORT
    ? ((await (await import('@/lib/auth')).auth())?.user?.id ?? null)
    : null
  for (const cf of customFieldRows) {
    try {
      if (preview) {
        for (const [definitionId, cell] of Object.entries(cf.cells)) {
          const definition = customFieldDefinitions.find((d) => d.id === definitionId)!
          const parsed = parseCustomFieldValue(definition, cell)
          if (!parsed.ok) result.errors.push(`Row ${cf.lineNum} (${cf.sku}): ${parsed.error} The custom fields on this row were not changed.`)
        }
        continue
      }
      const applied = await db.$transaction(
        (tx) => applyCustomFieldValues(tx, { entity: 'PRODUCT', entityId: cf.productId, changes: cf.cells, userId: customFieldActorId, source: 'csv' }),
        { maxWait: 5000, timeout: 20000 },
      )
      if (!applied.ok) result.errors.push(`Row ${cf.lineNum} (${cf.sku}): ${applied.error} The custom fields on this row were not changed.`)
    } catch (e: unknown) {
      result.errors.push(`Row ${cf.lineNum} (${cf.sku}): custom fields: ${e instanceof Error ? e.message : String(e)}`)
    }
  }

  if (preview) {
    return buildImportPreviewResult(rows.length + dropped, result, dropped)
  }

  // The web path queues the WooCommerce push and stock sync and revalidates the page. A system-actor import does
  // none of that: it reports the products those effects would have covered and leaves them unqueued.
  if (system?.systemImportToken !== SYSTEM_IMPORT) {
    scheduleProductImportShoppingSync(touchedProducts)
    await runStatusChangeSideEffects(followedParent, { warehouse: warehouseSync })
    await kickShopStatusSync(shopQueued)
    revalidatePath('/inventory')
  }
  if (result.errors.length > 0 && result.created === 0 && result.updated === 0) {
    await logActivity(withSystemActor({ entityType: 'IMPORT', tag: 'import', action: 'imported', level: 'ERROR', description: `Failed to import products from CSV: ${result.errors[0]}` }, system))
  } else {
    await logActivity(withSystemActor({ entityType: 'IMPORT', tag: 'import', action: 'imported', description: `Imported ${result.created} products, updated ${result.updated} from CSV` }, system))
  }
  const touchedProductIds = [...new Set(touchedProducts.map((entry) => entry.id))]
  return withSystemOutcome(createCsvImportExecutionResult(result), system, {
    created: [...createdProductIds],
    updated: [...updatedProductIds],
    shoppingMetadataPush: touchedProductIds,
    stockSync: touchedProductIds,
  })
}

// ---------------------------------------------------------------------------
// Adjustments CSV import
// ---------------------------------------------------------------------------

export async function importAdjustmentsCsv(formData: FormData): Promise<CsvImportActionResult> {
  return withCsvCommentRowsNotice(formData, await importAdjustmentsCsvInner(formData))
}

async function importAdjustmentsCsvInner(formData: FormData): Promise<CsvImportActionResult> {
  const mode = getCsvImportMode(formData)
  const preview = isCsvImportDryRunMode(mode)
  const validated = await validateImportFile(formData, 'stock_control.adjust')
  if ('error' in validated) {
    const result = { created: 0, updated: 0, skipped: 0, errors: [validated.error] }
    return preview
      ? buildImportPreviewResult(0, result, 0, validated.error)
      : createCsvImportExecutionResult({ ...result, error: validated.error, success: false })
  }

  const text = await validated.file.text()
  const parsed = parseCsvValidated(text)
  const { rows, dropped } = capRows(parsed)

  const result: ImportResult = { created: 0, updated: 0, skipped: 0, errors: [] }
  if (dropped > 0) {
    result.errors.push(`File has more than ${MAX_IMPORT_ROWS} rows — ${dropped} row(s) skipped`)
  }

  // Build lookup maps
  const products = await db.product.findMany({ select: { id: true, sku: true, name: true } })
  const skuToId = new Map(products.map((p) => [p.sku, p.id]))

  const warehouses = await db.warehouse.findMany({ select: { id: true, code: true } })
  const codeToWarehouseId = new Map(warehouses.map((w) => [w.code.toUpperCase(), w.id]))
  const { applyStockAdjustment } = await import('@/lib/domain/inventory/stock-adjustment-apply')
  // o3d-0ypv9 (switch `stock_adjustment_reason_cost_required`, off by default): every row needs a `reason` column naming an active
  // adjustment reason (by name, or its id). Off: the column is not read, exactly as before.
  const { matchAdjustmentReason, readStockAdjustmentReasonCostRequired } = await import('@/lib/domain/inventory/stock-adjustment-policy')
  const reasonRequired = await readStockAdjustmentReasonCostRequired(db)
  const activeReasons = reasonRequired
    ? await db.adjustmentReason.findMany({ where: { active: true }, select: { id: true, name: true } })
    : []

  for (let i = 0; i < rows.length; i++) {
    const row = rows[i]
    const lineNum = i + 2

    const sku = row['sku']?.trim()
    const warehouseCode = row['warehouseCode']?.trim().toUpperCase()
    const qtyStr = row['qty']?.trim()
    const note = row['note']?.trim() || null
    // Optional unit-cost column: required for a positive adjustment of a product
    // with no existing cost basis (cogs-audit scjz.2); otherwise the row errors
    // rather than booking £0 stock. Blank uses the derived average.
    const unitCostStr = row['unitCost']?.trim()

    if (!sku) { result.errors.push(`Row ${lineNum}: missing sku`); result.skipped++; continue }
    if (!warehouseCode) { result.errors.push(`Row ${lineNum}: missing warehouseCode`); result.skipped++; continue }
    if (!qtyStr || isNaN(Number(qtyStr)) || Number(qtyStr) === 0) {
      result.errors.push(`Row ${lineNum}: invalid or zero qty`)
      result.skipped++
      continue
    }

    const productId = skuToId.get(sku)
    if (!productId) { result.errors.push(`Row ${lineNum}: SKU "${sku}" not found`); result.skipped++; continue }

    const warehouseId = codeToWarehouseId.get(warehouseCode)
    if (!warehouseId) { result.errors.push(`Row ${lineNum}: warehouse "${warehouseCode}" not found`); result.skipped++; continue }

    const qty = Number(qtyStr)
    if (unitCostStr != null && unitCostStr !== '' && (isNaN(Number(unitCostStr)) || Number(unitCostStr) < 0)) {
      result.errors.push(`Row ${lineNum}: invalid unitCost`)
      result.skipped++
      continue
    }
    const unitCostBase = unitCostStr != null && unitCostStr !== '' ? Number(unitCostStr) : undefined

    let reasonId: string | undefined
    if (reasonRequired) {
      const match = matchAdjustmentReason(row['reason'], activeReasons)
      if (!match.ok) { result.errors.push(`Row ${lineNum}: ${match.message}`); result.skipped++; continue }
      reasonId = match.reasonId
    }

    try {
      if (!preview) {
        await db.$transaction(async (tx) => {
          await applyStockAdjustment({
            tx,
            productId,
            warehouseId,
            qty,
            note,
            unitCostBase,
            ...(reasonId ? { reasonId } : {}),
          })
        })
      }
      result.created++
    } catch (e: unknown) {
      const msg = e instanceof Error ? e.message : String(e)
      result.errors.push(`Row ${lineNum} (${sku}): ${msg}`)
      result.skipped++
    }
  }

  if (preview) {
    return buildImportPreviewResult(rows.length + dropped, result, dropped)
  }

  revalidatePath('/stock-control')
  revalidatePath('/inventory')
  if (result.created > 0) {
    await logActivity({ entityType: 'IMPORT', tag: 'import', action: 'imported', description: `Imported ${result.created} stock adjustments from CSV` })
  } else if (result.errors.length > 0) {
    await logActivity({ entityType: 'IMPORT', tag: 'import', action: 'imported', level: 'ERROR', description: `Failed to import stock adjustments from CSV: ${result.errors[0]}` })
  }
  return createCsvImportExecutionResult(result)
}

// ---------------------------------------------------------------------------
// Opening stock CSV import
// ---------------------------------------------------------------------------

export async function importOpeningStockCsv(formData: FormData, system?: SystemImportContext): Promise<CsvImportActionResult> {
  return withCsvCommentRowsNotice(formData, await importOpeningStockCsvInner(formData, system))
}

async function importOpeningStockCsvInner(formData: FormData, system?: SystemImportContext): Promise<CsvImportActionResult> {
  const mode = getCsvImportMode(formData)
  const preview = isCsvImportDryRunMode(mode)
  const validated = await validateImportFile(formData, 'stock_control.adjust', system)
  if ('error' in validated) {
    const result = { created: 0, updated: 0, skipped: 0, errors: [validated.error] }
    return preview
      ? buildImportPreviewResult(0, result, 0, validated.error)
      : createCsvImportExecutionResult({ ...result, error: validated.error, success: false })
  }

  const text = await validated.file.text()
  const parsed = parseCsvValidated(text)
  const { rows, dropped } = capRows(parsed)

  const result: ImportResult = { created: 0, updated: 0, skipped: 0, errors: [] }
  if (dropped > 0) {
    result.errors.push(`File has more than ${MAX_IMPORT_ROWS} rows — ${dropped} row(s) skipped`)
  }

  const products = await db.product.findMany({
    select: { id: true, sku: true, type: true },
  })
  const skuToProduct = new Map(products.map((product) => [product.sku.toUpperCase(), product]))

  const warehouses = await db.warehouse.findMany({
    select: { id: true, code: true },
  })
  const codeToWarehouseId = new Map(warehouses.map((warehouse) => [warehouse.code.toUpperCase(), warehouse.id]))

  const stagedRows: Array<{
    lineNum: number
    sku: string
    warehouseCode: string
    productId: string
    warehouseId: string
    qty: number
    unitCostBase: number
    note: string | null
  }> = []
  const seenPairs = new Set<string>()

  for (let i = 0; i < rows.length; i++) {
    const row = rows[i]
    const lineNum = i + 2

    const sku = readCsvValue(row, 'sku').trim().toUpperCase()
    const warehouseCode = readCsvValue(row, 'warehouseCode', 'warehouse').trim().toUpperCase()
    const qty = parseOptionalNumber(readCsvValue(row, 'qty', 'quantity'))
    const unitCostBase = parseOptionalNumber(readCsvValue(row, 'unitCostBase', 'avgUnitCostBase', 'averageUnitCostBase'))
    const note = readCsvValue(row, 'note').trim() || null

    if (!sku) { result.errors.push(`Row ${lineNum}: missing sku`); result.skipped++; continue }
    if (!warehouseCode) { result.errors.push(`Row ${lineNum}: missing warehouseCode`); result.skipped++; continue }
    if (qty === null || qty <= 0) { result.errors.push(`Row ${lineNum}: qty must be greater than zero`); result.skipped++; continue }
    if (unitCostBase === null || unitCostBase < 0) {
      result.errors.push(`Row ${lineNum}: unitCostBase must be zero or greater`)
      result.skipped++
      continue
    }

    const product = skuToProduct.get(sku)
    if (!product) { result.errors.push(`Row ${lineNum}: SKU "${sku}" not found`); result.skipped++; continue }
    if (product.type === ProductType.VARIABLE || product.type === ProductType.NON_INVENTORY || product.type === ProductType.KIT) {
      result.errors.push(`Row ${lineNum}: SKU "${sku}" cannot receive opening stock`)
      result.skipped++
      continue
    }

    const warehouseId = codeToWarehouseId.get(warehouseCode)
    if (!warehouseId) { result.errors.push(`Row ${lineNum}: warehouse "${warehouseCode}" not found`); result.skipped++; continue }

    const pairKey = `${product.id}:${warehouseId}`
    if (seenPairs.has(pairKey)) {
      result.errors.push(`Row ${lineNum}: duplicate opening stock row for SKU "${sku}" in warehouse "${warehouseCode}"`)
      result.skipped++
      continue
    }
    seenPairs.add(pairKey)

    stagedRows.push({
      lineNum,
      sku,
      warehouseCode,
      productId: product.id,
      warehouseId,
      qty,
      unitCostBase,
      note,
    })
  }

  const candidateProductIds = Array.from(new Set(stagedRows.map((row) => row.productId)))
  const candidateWarehouseIds = Array.from(new Set(stagedRows.map((row) => row.warehouseId)))

  const [existingStockLevels, existingCostLayers, existingMovements] = candidateProductIds.length > 0 && candidateWarehouseIds.length > 0
    ? await Promise.all([
        db.stockLevel.findMany({
          where: {
            productId: { in: candidateProductIds },
            warehouseId: { in: candidateWarehouseIds },
          },
          select: {
            productId: true,
            warehouseId: true,
            quantity: true,
            reservedQty: true,
          },
        }),
        db.costLayer.findMany({
          where: {
            productId: { in: candidateProductIds },
            warehouseId: { in: candidateWarehouseIds },
          },
          select: {
            productId: true,
            warehouseId: true,
          },
        }),
        db.stockMovement.findMany({
          where: {
            productId: { in: candidateProductIds },
            OR: [
              { toWarehouseId: { in: candidateWarehouseIds } },
              { fromWarehouseId: { in: candidateWarehouseIds } },
            ],
          },
          select: {
            productId: true,
            toWarehouseId: true,
            fromWarehouseId: true,
          },
        }),
      ])
    : [[], [], []]

  const existingStockLevelByPair = new Map<string, { quantity: number; reservedQty: number }>(
    existingStockLevels.map((level) => [
      `${level.productId}:${level.warehouseId}`,
      {
        quantity: Number(level.quantity),
        reservedQty: Number(level.reservedQty),
      },
    ]),
  )
  const existingCostLayerPairs = new Set(
    existingCostLayers.map((layer) => `${layer.productId}:${layer.warehouseId}`),
  )
  const existingMovementPairs = new Set<string>()
  for (const movement of existingMovements) {
    if (movement.toWarehouseId) existingMovementPairs.add(`${movement.productId}:${movement.toWarehouseId}`)
    if (movement.fromWarehouseId) existingMovementPairs.add(`${movement.productId}:${movement.fromWarehouseId}`)
  }

  const touchedProductIds = new Set<string>()
  const { applyOpeningStock } = await import('@/lib/domain/inventory/opening-stock')

  for (const row of stagedRows) {
    const pairKey = `${row.productId}:${row.warehouseId}`
    const existingLevel = existingStockLevelByPair.get(pairKey)
    const hasNonZeroStock = existingLevel
      ? Math.abs(existingLevel.quantity) > 0.0001 || Math.abs(existingLevel.reservedQty) > 0.0001
      : false
    const hasHistory = hasNonZeroStock || existingCostLayerPairs.has(pairKey) || existingMovementPairs.has(pairKey)

    if (hasHistory) {
      result.errors.push(`Row ${row.lineNum} (${row.sku} @ ${row.warehouseCode}): opening stock can only be imported into an empty warehouse record`)
      result.skipped++
      continue
    }

    try {
      if (!preview) {
        await db.$transaction(async (tx) => {
          await applyOpeningStock({
            tx,
            productId: row.productId,
            warehouseId: row.warehouseId,
            qty: row.qty,
            unitCostBase: row.unitCostBase,
            note: row.note,
          })
        })
      }
      result.created++
      touchedProductIds.add(row.productId)
      existingMovementPairs.add(pairKey)
      existingCostLayerPairs.add(pairKey)
      existingStockLevelByPair.set(pairKey, {
        quantity: row.qty,
        reservedQty: 0,
      })
    } catch (e: unknown) {
      const msg = e instanceof Error ? e.message : String(e)
      result.errors.push(`Row ${row.lineNum} (${row.sku}): ${msg}`)
      result.skipped++
    }
  }

  if (preview) {
    return buildImportPreviewResult(rows.length + dropped, result, dropped)
  }

  // A system-actor import neither revalidates nor queues the stock sync: it reports the products the sync would have covered.
  if (system?.systemImportToken !== SYSTEM_IMPORT) {
    revalidatePath('/stock-control')
    revalidatePath('/inventory')
    if (touchedProductIds.size > 0) {
      try {
        await enqueueStockSync(Array.from(touchedProductIds), 'IMS_CHANGE')
      } catch (syncError) {
        console.error(syncError)
      }
    }
  }
  if (result.created > 0) {
    await logActivity(withSystemActor({ entityType: 'IMPORT', tag: 'import', action: 'imported', description: `Imported ${result.created} opening stock row(s) from CSV` }, system))
  } else if (result.errors.length > 0) {
    await logActivity(withSystemActor({ entityType: 'IMPORT', tag: 'import', action: 'imported', level: 'ERROR', description: `Failed to import opening stock from CSV: ${result.errors[0]}` }, system))
  }
  return withSystemOutcome(createCsvImportExecutionResult(result), system, {
    created: Array.from(touchedProductIds),
    updated: [],
    stockSync: Array.from(touchedProductIds),
  })
}

// ---------------------------------------------------------------------------
// Warehouse Transfers CSV import
// ---------------------------------------------------------------------------

export async function importTransfersCsv(formData: FormData, system?: SystemImportContext): Promise<CsvImportActionResult> {
  return withCsvCommentRowsNotice(formData, await importTransfersCsvInner(formData, system))
}

async function importTransfersCsvInner(formData: FormData, system?: SystemImportContext): Promise<CsvImportActionResult> {
  const mode = getCsvImportMode(formData)
  const preview = isCsvImportDryRunMode(mode)
  const validated = await validateImportFile(formData, 'stock_control.transfer', system)
  if ('error' in validated) {
    const result = { created: 0, updated: 0, skipped: 0, errors: [validated.error] }
    return preview
      ? buildImportPreviewResult(0, result, 0, validated.error)
      : createCsvImportExecutionResult({ ...result, error: validated.error, success: false })
  }

  // Transfers are built by calling the createTransfer / dispatchTransfer / receiveTransfer Server Actions, which carry their
  // own permission checks and queue stock syncs, and this seam does not reach them. Refuse BEFORE reading a row, so nothing is written.
  if (system?.systemImportToken === SYSTEM_IMPORT && !preview) {
    const error = 'Transfers cannot be imported by the system actor. Nothing was written.'
    return createCsvImportExecutionResult({ created: 0, updated: 0, skipped: 0, errors: [error], error, success: false })
  }

  const parsed = parseCsvValidated(await validated.file.text())
  const { rows, dropped } = capRows(parsed)
  const result: ImportResult = { created: 0, updated: 0, skipped: 0, errors: [] }
  if (dropped > 0) {
    result.errors.push(`File has more than ${MAX_IMPORT_ROWS} rows — ${dropped} row(s) skipped`)
  }

  const products = await db.product.findMany({ select: { id: true, sku: true, name: true } })
  const skuToProduct = new Map(products.map((p) => [p.sku.toUpperCase(), p]))
  const warehouses = await db.warehouse.findMany({ select: { id: true, code: true } })
  const codeToWh = new Map(warehouses.map((w) => [w.code.toUpperCase(), w.id]))
  const { createTransfer, dispatchTransfer, receiveTransfer } = await import('./transfers')

  const groups = new Map<string, {
    fromId: string
    toId: string
    notes: string
    status: 'DRAFT' | 'IN_TRANSIT' | 'RECEIVED'
    importKey?: string
    /** The incumbent's dispatch moment, when the file carries one (IN_TRANSIT and RECEIVED rows only). */
    dispatchedAt?: Date
    invalid: boolean
    lines: { productId: string; sku: string; productName: string; qty: number }[]
  }>()
  const importedAt = new Date()
  // A row that fails validation poisons its WHOLE explicit transferKey group: creating the valid rows alone would build a
  // different transfer from the one the file describes, and a re-run would then skip it as a duplicate. Detected by comparing the
  // skip counter across one row's processing (every refusal in the loop bumps it), so no refusal site can forget to report.
  const invalidTransferKeys = new Map<string, number>()
  let previousRowKey = ''
  let skippedBeforePreviousRow = result.skipped
  let previousLineNum = 0

  for (let i = 0; i < rows.length; i++) {
    if (previousRowKey && result.skipped > skippedBeforePreviousRow && !invalidTransferKeys.has(previousRowKey)) {
      invalidTransferKeys.set(previousRowKey, previousLineNum)
    }
    const row = rows[i]
    const lineNum = i + 2
    skippedBeforePreviousRow = result.skipped
    previousRowKey = readCsvValue(row, 'transferKey', 'transferkey').trim()
    previousLineNum = lineNum
    const fromCode = (row['fromWarehouseCode'] ?? row['fromwarehousecode'] ?? '').trim().toUpperCase()
    const toCode = (row['toWarehouseCode'] ?? row['towarehousecode'] ?? '').trim().toUpperCase()
    const sku = (row['sku'] ?? '').trim()
    const qty = Number(row['qty'] ?? 0)
    const statusRaw = readCsvValue(row, 'status').trim().toUpperCase()
    const transferKey = readCsvValue(row, 'transferKey', 'transferkey').trim()
    const status = (statusRaw || 'DRAFT') as 'DRAFT' | 'IN_TRANSIT' | 'RECEIVED'

    if (!fromCode || !toCode || !sku || qty <= 0) { result.errors.push(`Row ${lineNum}: missing required fields`); result.skipped++; continue }
    if (!['DRAFT', 'IN_TRANSIT', 'RECEIVED'].includes(status)) {
      result.errors.push(`Row ${lineNum}: invalid status "${statusRaw}"`)
      result.skipped++
      continue
    }
    // Optional dispatch moment. Blank = the import time (unchanged). Only a transfer that is dispatched can carry one.
    const dispatchedAtRaw = readCsvValue(row, 'dispatchedAt', 'dispatchedat').trim()
    let dispatchedAt: Date | undefined
    if (dispatchedAtRaw) {
      if (status === 'DRAFT') {
        result.errors.push(`Row ${lineNum}: dispatchedAt is only allowed on IN_TRANSIT or RECEIVED rows`)
        result.skipped++
        continue
      }
      const parsedDispatch = parseTransferDispatchedAt(dispatchedAtRaw, importedAt)
      if (!parsedDispatch.ok) {
        result.errors.push(`Row ${lineNum}: ${parsedDispatch.error}`)
        result.skipped++
        continue
      }
      dispatchedAt = parsedDispatch.value
    }

    const fromId = codeToWh.get(fromCode)
    const toId = codeToWh.get(toCode)
    if (!fromId) { result.errors.push(`Row ${lineNum}: warehouse "${fromCode}" not found`); result.skipped++; continue }
    if (!toId) { result.errors.push(`Row ${lineNum}: warehouse "${toCode}" not found`); result.skipped++; continue }
    const product = skuToProduct.get(sku.toUpperCase())
    if (!product) { result.errors.push(`Row ${lineNum}: SKU "${sku}" not found`); result.skipped++; continue }

    const notes = readCsvValue(row, 'notes')
    const key = transferKey || `${fromId}:${toId}:${notes}`
    const existing = groups.get(key)
    if (!existing) {
      groups.set(key, { fromId, toId, notes, status, importKey: transferKey || undefined, dispatchedAt, invalid: false, lines: [] })
    } else if (
      existing.fromId !== fromId ||
      existing.toId !== toId ||
      existing.notes !== notes ||
      existing.status !== status ||
      existing.dispatchedAt?.getTime() !== dispatchedAt?.getTime()
    ) {
      existing.invalid = true
      result.errors.push(`Row ${lineNum}: grouped transfer "${key}" has inconsistent warehouse, status, dispatchedAt, or notes values`)
      result.skipped++
      continue
    }
    groups.get(key)!.lines.push({ productId: product.id, sku, productName: product.name, qty })
  }
  if (previousRowKey && result.skipped > skippedBeforePreviousRow && !invalidTransferKeys.has(previousRowKey)) {
    invalidTransferKeys.set(previousRowKey, previousLineNum)
  }
  for (const [badKey, firstBadLine] of invalidTransferKeys) {
    const group = groups.get(badKey)
    if (group && !group.invalid) {
      group.invalid = true
      result.errors.push(`Transfer "${badKey}" was not created: row ${firstBadLine} of the same transferKey is invalid, and a transfer is created whole or not at all`)
    }
  }

  const explicitTransferKeys = Array.from(
    new Set(
      Array.from(groups.values())
        .map((group) => group.importKey)
        .filter((key): key is string => typeof key === 'string' && key.length > 0),
    ),
  )
  const existingTransferRefs = explicitTransferKeys.length
    ? new Set(
        (
          await db.stockTransfer.findMany({
            where: { reference: { in: explicitTransferKeys } },
            select: { reference: true },
          })
        ).map((transfer) => transfer.reference),
      )
    : new Set<string>()

  for (const g of groups.values()) {
    if (g.invalid) {
      result.skipped += g.lines.length
      continue
    }
    if (g.importKey && existingTransferRefs.has(g.importKey)) {
      result.errors.push(`Transfer "${g.importKey}" already exists — skipping duplicate import`)
      result.skipped += g.lines.length
      continue
    }
    let transferSaved = false
    try {
      if (!preview) {
        const created = await createTransfer(g.fromId, g.toId, g.lines, g.notes || undefined, g.importKey)
        if (!created.success || !created.transfer) {
          throw new Error(created.message || 'Failed to create transfer')
        }
        // COMMITTED from here: a later status step that fails leaves a saved transfer, which a retry skips as a duplicate. It is counted as created and the step that did not happen is named.
        transferSaved = true
        const label = g.importKey ?? created.transfer.id
        if (g.status === 'IN_TRANSIT' || g.status === 'RECEIVED') {
          const dispatched = await dispatchTransfer(created.transfer.id)
          if (!dispatched.success) {
            result.errors.push(`Transfer "${label}" (id ${created.transfer.id}) WAS CREATED but was NOT dispatched: ${dispatched.message || 'Failed to dispatch transfer'}`)
            result.created += g.lines.length
            if (g.importKey) existingTransferRefs.add(g.importKey)
            continue
          }
          if (g.dispatchedAt) {
            // The dispatch stamp only: stock, FIFO consumption and journals stay at the import time. The action's own
            // transaction has committed; this single UPDATE carries the incumbent's moment onto the stamp the stranded warning reads.
            try {
              await db.stockTransfer.updateMany({ where: { id: created.transfer.id, status: 'IN_TRANSIT' }, data: { dispatchedAt: g.dispatchedAt } })
            } catch (stampError) {
              result.errors.push(`Transfer "${label}" (id ${created.transfer.id}) was dispatched but its dispatchedAt could not be set (${stampError instanceof Error ? stampError.message : String(stampError)}); it carries the import time`)
            }
          }
        }
        if (g.status === 'RECEIVED') {
          const received = await receiveTransfer(created.transfer.id)
          if (!received.success) {
            result.errors.push(`Transfer "${label}" (id ${created.transfer.id}) WAS CREATED and dispatched but was NOT received: ${received.message || 'Failed to receive transfer'}`)
            result.created += g.lines.length
            if (g.importKey) existingTransferRefs.add(g.importKey)
            continue
          }
        }
      }
      result.created += g.lines.length
      if (g.importKey) existingTransferRefs.add(g.importKey)
    } catch (e: unknown) {
      if (transferSaved) {
        result.created += g.lines.length
        if (g.importKey) existingTransferRefs.add(g.importKey)
        result.errors.push(`Transfer "${g.importKey ?? '?'}" WAS CREATED, but a later step failed: ${String(e)}`)
        continue
      }
      result.errors.push(String(e))
      result.skipped += g.lines.length
    }
  }

  if (preview) {
    return buildImportPreviewResult(rows.length + dropped, result, dropped)
  }

  revalidatePath('/stock-control/transfers')
  if (result.created > 0) {
    await logActivity({ entityType: 'IMPORT', tag: 'import', action: 'imported', description: `Imported ${result.created} transfers from CSV` })
  } else if (result.errors.length > 0) {
    await logActivity({ entityType: 'IMPORT', tag: 'import', action: 'imported', level: 'ERROR', description: `Failed to import transfers from CSV: ${result.errors[0]}` })
  }
  return createCsvImportExecutionResult(result)
}

// ---------------------------------------------------------------------------
// Sales Orders CSV import
// ---------------------------------------------------------------------------

export async function importSalesOrdersCsv(formData: FormData): Promise<CsvImportActionResult> {
  return withCsvCommentRowsNotice(formData, await importSalesOrdersCsvInner(formData))
}

async function importSalesOrdersCsvInner(formData: FormData): Promise<CsvImportActionResult> {
  await requirePermission('sales.create')
  // The exchange-rate table is held still (shared lock) from the first rate check to the last write, so a rate cannot change mid-file and half the file is never saved.
  // A rate writer (fx refresh, a manual override, a base-currency change) waits for this import to finish. See lib/currencies/fx-table-lock.ts.
  try {
    return await withFxTableHeldStill((guard) => importSalesOrdersCsvLocked(formData, guard))
  } catch (error) {
    if (error instanceof FxTableBusyError) {
      const result = { created: 0, updated: 0, skipped: 0, errors: [error.message] }
      return isCsvImportDryRunMode(getCsvImportMode(formData))
        ? buildImportPreviewResult(0, result, 0, error.message)
        : createCsvImportExecutionResult({ ...result, error: error.message, success: false })
    }
    throw error
  }
}

async function importSalesOrdersCsvLocked(formData: FormData, fxGuard: FxTableGuard): Promise<CsvImportActionResult> {
  const mode = getCsvImportMode(formData)
  const preview = isCsvImportDryRunMode(mode)
  const validated = await validateImportFile(formData, 'sales.create')
  if ('error' in validated) {
    const result = { created: 0, updated: 0, skipped: 0, errors: [validated.error] }
    return preview
      ? buildImportPreviewResult(0, result, 0, validated.error)
      : createCsvImportExecutionResult({ ...result, error: validated.error, success: false })
  }
  const baseCurrency = await getBaseCurrencyCode()

  const parsed = parseCsvValidated(await validated.file.text())
  const { rows, dropped } = capRows(parsed)
  const result: ImportResult = { created: 0, updated: 0, skipped: 0, errors: [] }
  if (dropped > 0) {
    result.errors.push(`File has more than ${MAX_IMPORT_ROWS} rows — ${dropped} row(s) skipped`)
  }

  const products = await db.product.findMany({ select: { id: true, sku: true, name: true } })
  const skuMap = new Map(products.map((p) => [p.sku.toUpperCase(), p]))
  const warehouses = await db.warehouse.findMany({ select: { id: true, code: true } })
  const warehouseCodeToId = new Map(warehouses.map((w) => [w.code.toUpperCase(), w.id]))
  const taxRates = (await db.taxRate.findMany({
    select: { id: true, name: true, rate: true, usedFor: true, active: true },
  })).map((taxRate) => ({
    ...taxRate,
    rate: Number(taxRate.rate),
  }))
  const { createSalesOrder, checkSalesOrderDraft } = await import('./sales')
  const { autoAllocateOrder } = await import('./allocation')

  const groups = new Map<string, {
    customerName: string
    customerEmail?: string
    importKey?: string
    currency: string
    /** What the file STATES (blank when nothing): a claim checked against fx_rates, never stored. */
    statedFxRate: string
    notes?: string
    shipFromWarehouseId?: string
    expectedDelivery?: string
    salesRep?: string
    shippingService?: string
    shippingForeign?: number
    orderTaxRateName?: string
    orderTaxRateValue?: number
    pricesIncludeVat: boolean
    orderDiscountForeign?: number
    invalid: boolean
    lines: { productId: string; sku: string; description: string; qty: number; unitPriceForeign: number; discountAmount?: number; discountStr?: string; taxRateId?: string }[]
  }>()

  for (let i = 0; i < rows.length; i++) {
    const row = rows[i]
    const lineNum = i + 2
    const customerName = readCsvValue(row, 'customerName', 'customername', 'customer').trim()
    const sku = readCsvValue(row, 'sku').trim()
    const qty = Number(readCsvValue(row, 'qty') || 1)
    const unitPrice = parseOptionalNumber(readCsvValue(row, 'unitPriceForeign', 'unitPrice', 'unitprice', 'price'))

    if (!customerName) { result.errors.push(`Row ${lineNum}: missing customerName`); result.skipped++; continue }
    if (!sku) { result.errors.push(`Row ${lineNum}: missing sku`); result.skipped++; continue }
    if (!Number.isFinite(qty) || qty <= 0) { result.errors.push(`Row ${lineNum}: invalid qty`); result.skipped++; continue }
    if (unitPrice === null || unitPrice < 0) { result.errors.push(`Row ${lineNum}: invalid unitPriceForeign`); result.skipped++; continue }

    const product = skuMap.get(sku.toUpperCase())
    if (!product) { result.errors.push(`Row ${lineNum}: SKU "${sku}" not found`); result.skipped++; continue }

    const currency = readCsvValue(row, 'currency').trim() || baseCurrency
    const statedFxRate = readCsvValue(row, 'fxRateToBase', 'fxRate', 'fxrate').trim()

    const shipFromWarehouseCode = readCsvValue(row, 'shipFromWarehouseCode', 'warehouseCode', 'warehouse').trim().toUpperCase()
    const shipFromWarehouseId = shipFromWarehouseCode ? warehouseCodeToId.get(shipFromWarehouseCode) : undefined
    if (shipFromWarehouseCode && !shipFromWarehouseId) {
      result.errors.push(`Row ${lineNum}: warehouse "${shipFromWarehouseCode}" not found`)
      result.skipped++
      continue
    }

    const explicitKey = readCsvValue(row, 'orderKey', 'orderkey', 'orderNumber', 'ordernumber').trim()
    const key = explicitKey || `row-${lineNum}`
    const lineTaxRateName = readCsvValue(row, 'taxRateName', 'taxrate', 'taxRate').trim() || undefined
    const lineTaxRateValue = normalizeTaxRateValue(parseOptionalNumber(readCsvValue(row, 'taxRateValue', 'taxratevalue')))
    const orderTaxRateName = readCsvValue(row, 'orderTaxRateName', 'ordertaxratename').trim() || lineTaxRateName
    const orderTaxRateValue = normalizeTaxRateValue(parseOptionalNumber(readCsvValue(row, 'orderTaxRateValue', 'ordertaxratevalue')))
      ?? lineTaxRateValue

    const resolvedLineTaxRateId = resolveImportedTaxRateId(taxRates, 'SALES', lineTaxRateName, lineTaxRateValue)
    if ((lineTaxRateName || lineTaxRateValue !== undefined) && !resolvedLineTaxRateId) {
      result.errors.push(`Row ${lineNum}: could not resolve sales tax rate`)
      result.skipped++
      continue
    }

    const groupCandidate = {
      customerName,
      customerEmail: readCsvValue(row, 'customerEmail', 'customeremail').trim() || undefined,
      importKey: explicitKey || undefined,
      currency,
      statedFxRate,
      notes: readCsvValue(row, 'notes').trim() || undefined,
      shipFromWarehouseId,
      expectedDelivery: readCsvValue(row, 'expectedDelivery', 'expecteddelivery').trim() || undefined,
      salesRep: readCsvValue(row, 'salesRep', 'salesrep').trim() || undefined,
      shippingService: readCsvValue(row, 'shippingService', 'shippingservice').trim() || undefined,
      shippingForeign: parseOptionalNumber(readCsvValue(row, 'shippingForeign', 'shipping', 'shippingAmount')) ?? undefined,
      orderTaxRateName,
      orderTaxRateValue,
      pricesIncludeVat: parseCsvBoolean(readCsvValue(row, 'pricesIncludeVat', 'pricesincludevat')),
      orderDiscountForeign: parseOptionalNumber(readCsvValue(row, 'orderDiscountForeign', 'discountAmount', 'orderDiscount')) ?? undefined,
      invalid: false,
      lines: [],
    }

    const existing = groups.get(key)
    if (!existing) {
      groups.set(key, groupCandidate)
    } else if (
      existing.customerName !== groupCandidate.customerName ||
      existing.customerEmail !== groupCandidate.customerEmail ||
      existing.currency !== groupCandidate.currency ||
      existing.statedFxRate !== groupCandidate.statedFxRate ||
      existing.notes !== groupCandidate.notes ||
      existing.shipFromWarehouseId !== groupCandidate.shipFromWarehouseId ||
      existing.expectedDelivery !== groupCandidate.expectedDelivery ||
      existing.salesRep !== groupCandidate.salesRep ||
      existing.shippingService !== groupCandidate.shippingService ||
      existing.shippingForeign !== groupCandidate.shippingForeign ||
      existing.orderTaxRateName !== groupCandidate.orderTaxRateName ||
      existing.orderTaxRateValue !== groupCandidate.orderTaxRateValue ||
      existing.pricesIncludeVat !== groupCandidate.pricesIncludeVat ||
      existing.orderDiscountForeign !== groupCandidate.orderDiscountForeign
    ) {
      existing.invalid = true
      result.errors.push(`Row ${lineNum}: grouped sales order "${key}" has inconsistent order-level fields`)
      result.skipped++
      continue
    }

    groups.get(key)!.lines.push({
      productId: product.id,
      sku: product.sku,
      description: product.name,
      qty,
      unitPriceForeign: unitPrice,
      discountAmount: parseOptionalNumber(readCsvValue(row, 'lineDiscountForeign', 'discountAmount', 'lineDiscountAmount')) ?? undefined,
      discountStr: readCsvValue(row, 'lineDiscountStr', 'discountStr', 'linediscountstr').trim() || undefined,
      taxRateId: resolvedLineTaxRateId,
    })
  }

  const explicitSalesKeys = Array.from(
    new Set(
      Array.from(groups.entries())
        .map(([groupKey, group]) => group.importKey ?? groupKey)
        .filter((key) => !key.startsWith('row-')),
    ),
  )
  const existingSalesOrderKeys = explicitSalesKeys.length
    ? new Set(
        (
          await db.salesOrder.findMany({
            where: { externalOrderNumber: { in: explicitSalesKeys } },
            select: { externalOrderNumber: true },
          })
        )
          .map((order) => order.externalOrderNumber)
          .filter((value): value is string => typeof value === 'string' && value.length > 0),
      )
    : new Set<string>()

  // FIRST PASS, BEFORE ANY WRITE: every group that would be created is rate-checked here, once. If ANY fails, the WHOLE file is refused, nothing is written (dry run and apply alike) and
  // every FX error is reported together, so a retry never meets half the file already saved. The rate checked here is handed to createSalesOrder, which refuses (writes nothing) if the table
  // rate it resolves at write time is not this one. (Other row errors keep the importer's existing rule: valid groups import, bad ones are reported and skipped.)
  const salesFxRates = new Map<string, number>()
  const salesFxErrors: string[] = []
  for (const [groupKey, g] of groups.entries()) {
    if (g.invalid) continue
    const key = g.importKey ?? (groupKey.startsWith('row-') ? undefined : groupKey)
    if (key && existingSalesOrderKeys.has(key)) continue
    const checked = await checkStatedFxRate({ label: `Sales order "${key ?? groupKey}"`, currency: g.currency, baseCurrency, stated: g.statedFxRate, asOf: new Date() })
    if (checked.refusal) salesFxErrors.push(checked.refusal)
    else salesFxRates.set(groupKey, checked.rate)
  }
  const salesFileRefused = salesFxErrors.length > 0
  if (salesFileRefused) result.errors.push(...salesFxErrors, 'The file was refused as a whole because of the FX errors above: no sales order was written.')

  const savedSalesOrders: string[] = []
  let salesLockLost = false
  const salesGroups = [...groups.entries()]
  for (const [groupIndex, [groupKey, g]] of salesGroups.entries()) {
    if (salesFileRefused) {
      result.skipped += g.lines.length
      continue
    }
    if (g.invalid) {
      result.skipped += g.lines.length
      continue
    }
    const importKey = g.importKey ?? (groupKey.startsWith('row-') ? undefined : groupKey)
    if (importKey && existingSalesOrderKeys.has(importKey)) {
      result.errors.push(`Sales order "${importKey}" already exists — skipping duplicate import`)
      result.skipped += g.lines.length
      continue
    }
    let currentSaved = false
    try {
      const draft = {
        externalOrderNumber: importKey,
        customerName: g.customerName,
        customerEmail: g.customerEmail,
        currency: g.currency,
        expectedFxRate: salesFxRates.get(groupKey),
        shipFromWarehouseId: g.shipFromWarehouseId,
        expectedDelivery: g.expectedDelivery,
        salesRep: g.salesRep,
        notes: g.notes,
        shippingService: g.shippingService,
        shippingForeign: g.shippingForeign ?? 0,
        taxRateName: g.orderTaxRateName,
        taxRateValue: g.orderTaxRateValue,
        pricesIncludeVat: g.pricesIncludeVat,
        orderDiscountForeign: g.orderDiscountForeign ?? 0,
        lines: g.lines,
        isDraft: true,
      }
      if (preview) {
        // The dry run reports what saving would refuse (shipping with no VAT rate to take, say). Writes nothing.
        const checked = await checkSalesOrderDraft(draft)
        if (checked.error) throw new Error(checked.error)
      } else {
        // The lock is checked IMMEDIATELY before every write (a dead lock connection frees the lock; the writes below use other connections).
        fxGuard.assertHeld('writing a sales order')
        const created = await createSalesOrder(draft)
        if (!created.success || !created.order) {
          throw new Error(created.error || 'Failed to create sales order')
        }
        // From here the order is COMMITTED: it is counted, its id is listed, and nothing below may turn it into a skipped group (a retry would then skip it as a duplicate with no record of it).
        savedSalesOrders.push(importKey ?? created.order.id)
        currentSaved = true
        const warnings = [...(created.postCommitWarnings ?? [])]
        try {
          // The order is a DRAFT, and allocation declines a draft (it is allocated, and its invoice queued, when it is finalised); this
          // only ever acts for a caller that created the order live.
          await autoAllocateOrder(created.order.id)
        } catch (allocationError) {
          warnings.push(`stock was NOT allocated to the order (${String(allocationError)})`)
        }
        if (warnings.length > 0) result.errors.push(`Sales order "${importKey ?? created.order.id}" (id ${created.order.id}) WAS CREATED, but: ${warnings.join('; ')}`)
      }
      result.created += g.lines.length
      if (importKey) existingSalesOrderKeys.add(importKey)
    } catch (e: unknown) {
      if (!preview && (e instanceof FxTableLockLostError || fxGuard.lost)) {
        // A guard failure after the lock died is the lock's fault, not the group's: stop, write nothing more, report exactly what was saved.
        salesLockLost = true
        const firstUnwritten = groupIndex + (currentSaved ? 1 : 0)
        if (currentSaved) result.created += g.lines.length
        result.errors.push(fxLockLostMessage('sales order', savedSalesOrders, salesGroups.length - firstUnwritten))
        for (const [, rest] of salesGroups.slice(firstUnwritten)) result.skipped += rest.lines.length
        break
      }
      if (currentSaved) {
        // committed before the failure: still created, never skipped
        result.created += g.lines.length
        if (importKey) existingSalesOrderKeys.add(importKey)
        result.errors.push(`Sales order "${importKey ?? '?'}" WAS CREATED, but a later step failed: ${String(e)}`)
        continue
      }
      result.errors.push(String(e))
      result.skipped += g.lines.length
    }
  }
  if (!preview && !salesLockLost && !salesFileRefused) {
    // and once more after the last write: a lock lost during the final order is reported, never silently accepted.
    try { fxGuard.assertHeld('finishing the sales order import') } catch (e) {
      if (!(e instanceof FxTableLockLostError)) throw e
      result.errors.push(fxLockLostMessage('sales order', savedSalesOrders, 0))
    }
  }

  if (preview) {
    return buildImportPreviewResult(rows.length + dropped, result, dropped)
  }

  revalidatePath('/sales')
  if (result.created > 0) {
    await logActivity({ entityType: 'IMPORT', tag: 'import', action: 'imported', description: `Imported ${result.created} sales orders from CSV` })
  } else if (result.errors.length > 0) {
    await logActivity({ entityType: 'IMPORT', tag: 'import', action: 'imported', level: 'ERROR', description: `Failed to import sales orders from CSV: ${result.errors[0]}` })
  }
  return createCsvImportExecutionResult(result)
}

// ---------------------------------------------------------------------------
// Purchase Orders CSV import
// ---------------------------------------------------------------------------

export async function importPurchaseOrdersCsv(formData: FormData, system?: SystemImportContext): Promise<CsvImportActionResult> {
  return withCsvCommentRowsNotice(formData, await importPurchaseOrdersCsvInner(formData, system))
}

async function importPurchaseOrdersCsvInner(formData: FormData, system?: SystemImportContext): Promise<CsvImportActionResult> {
  if (system?.systemImportToken !== SYSTEM_IMPORT) await requirePermission('purchasing.create')
  // The exchange-rate table is held still (shared lock) from the first rate check to the last write, so a rate cannot change mid-file and half the file is never saved.
  // A rate writer (fx refresh, a manual override, a base-currency change) waits for this import to finish. See lib/currencies/fx-table-lock.ts.
  try {
    return await withFxTableHeldStill((guard) => importPurchaseOrdersCsvLocked(formData, guard, system))
  } catch (error) {
    if (error instanceof FxTableBusyError) {
      const result = { created: 0, updated: 0, skipped: 0, errors: [error.message] }
      return isCsvImportDryRunMode(getCsvImportMode(formData))
        ? buildImportPreviewResult(0, result, 0, error.message)
        : createCsvImportExecutionResult({ ...result, error: error.message, success: false })
    }
    throw error
  }
}

async function importPurchaseOrdersCsvLocked(formData: FormData, fxGuard: FxTableGuard, system?: SystemImportContext): Promise<CsvImportActionResult> {
  const mode = getCsvImportMode(formData)
  const preview = isCsvImportDryRunMode(mode)
  const validated = await validateImportFile(formData, 'purchasing.create', system)
  if ('error' in validated) {
    const result = { created: 0, updated: 0, skipped: 0, errors: [validated.error] }
    return preview
      ? buildImportPreviewResult(0, result, 0, validated.error)
      : createCsvImportExecutionResult({ ...result, error: validated.error, success: false })
  }
  const baseCurrency = await getBaseCurrencyCode()

  const parsed = parseCsvValidated(await validated.file.text())
  const { rows, dropped, droppedRows } = capRows(parsed)
  const result: ImportResult = { created: 0, updated: 0, skipped: 0, errors: [] }
  if (dropped > 0) {
    result.errors.push(`File has more than ${MAX_IMPORT_ROWS} rows — ${dropped} row(s) skipped`)
  }

  const products = await db.product.findMany({ select: { id: true, sku: true, name: true } })
  const skuMap = new Map(products.map((p) => [p.sku.toUpperCase(), p]))
  const suppliers = await db.supplier.findMany({ select: { id: true, name: true, currency: true } })
  const supplierMap = new Map(suppliers.map((s) => [s.name.toUpperCase(), s]))
  const warehouses = await db.warehouse.findMany({ select: { id: true, code: true, name: true, availableForPurchaseOrders: true } })
  // Read only for a file that names a pack unit on some row.
  const namesUnits = rows.some((row) => readCsvValue(row, 'purchaseUnit', 'purchaseunit').trim() !== '')
  const activeUnits = namesUnits ? await db.purchaseUnit.findMany({ where: { active: true }, select: { id: true, name: true, conversionFactor: true } }) : []
  const warehouseCodeToId = new Map(warehouses.map((w) => [w.code.toUpperCase(), w.id]))
  const warehouseById = new Map(warehouses.map((w) => [w.id, w]))
  const taxRates = (await db.taxRate.findMany({
    select: { id: true, name: true, rate: true, usedFor: true, active: true },
  })).map((taxRate) => ({
    ...taxRate,
    rate: Number(taxRate.rate),
  }))
  const { createPurchaseOrder } = await import('./purchase-orders')

  // Every row-level refusal of a row that carries an explicit order key lands here (key -> first refused row): the whole order is then refused after all rows are read, so an order is created whole or not at all.
  const refusedOrderKeys = new Map<string, number>()
  // An order that straddles the row cap is cut: its dropped rows are never read, so it is refused whole like any other order with a refused row.
  const cutOrderKeys = new Set<string>()
  for (const dropRow of droppedRows) {
    const cutKey = readCsvValue(dropRow, 'orderKey', 'purchaseOrderKey', 'orderkey', 'reference').trim()
    if (cutKey) cutOrderKeys.add(cutKey)
  }
  const groups = new Map<string, {
    importKey?: string
    supplierId: string
    currency: string
    /** The rate the file STATES (blank when it states none). It is a claim to be checked against fx_rates, never a source: see the group loop below. */
    statedFxRate: string
    /** The order's created day (YYYY-MM-DD) or '' : the first load prices an order at the end of this day. */
    createdOn: string
    notes?: string
    supplierRef?: string
    expectedDelivery?: string
    destinationWarehouseId?: string
    pricesIncludeVat: boolean
    orderTaxRateName?: string
    orderTaxRateValue?: number
    orderDiscountForeign?: number
    /** The order's own shipping/discount, net, as one additional cost (blank = none). */
    orderCostForeign?: number
    orderCostDescription?: string
    orderCostKind?: 'SHIPPING'
    invalid: boolean
    lines: { productId: string; sku: string; productName: string; qty: number; unitCostForeign: number; discountAmount?: number; discountStr?: string; taxRateId?: string; expectedDelivery?: string; purchaseUnitId?: string; purchaseUnitQty?: number }[]
  }>()

  for (let i = 0; i < rows.length; i++) {
    const row = rows[i]
    const lineNum = i + 2
    const explicitKey = readCsvValue(row, 'orderKey', 'purchaseOrderKey', 'orderkey', 'reference').trim()
    // A refused row: reported, counted as skipped, and (when it names an order key) its whole order is refused with it.
    const refuseRow = (message: string) => {
      result.errors.push(`Row ${lineNum}: ${message}`)
      result.skipped++
      if (explicitKey && !refusedOrderKeys.has(explicitKey)) refusedOrderKeys.set(explicitKey, lineNum)
    }
    const supplierName = readCsvValue(row, 'supplierName', 'suppliername', 'supplier').trim()
    const sku = readCsvValue(row, 'sku').trim()
    const qty = Number(readCsvValue(row, 'qty') || 1)
    const unitCost = parseOptionalNumber(readCsvValue(row, 'unitCostForeign', 'unitcostforeign', 'unitcost', 'cost'))

    if (!supplierName) { refuseRow(`missing supplierName`); continue }
    if (!sku) { refuseRow(`missing sku`); continue }
    if (!Number.isFinite(qty) || qty <= 0) { refuseRow(`invalid qty`); continue }
    if (unitCost === null || unitCost < 0) { refuseRow(`invalid unitCostForeign`); continue }

    const supplier = supplierMap.get(supplierName.toUpperCase())
    if (!supplier) { refuseRow(`supplier "${supplierName}" not found`); continue }
    const product = skuMap.get(sku.toUpperCase())
    if (!product) { refuseRow(`SKU "${sku}" not found`); continue }

    const currency = readCsvValue(row, 'currency').trim() || supplier.currency || baseCurrency
    // An order's rate is ALWAYS the central fx_rates rate. The file's fxRateToBase is not a source: blank is fine, and a stated rate is checked against the
    // table rate below and the order refused when it differs. createdOn (optional) is the day a SYSTEM import (the first load) prices the order at.
    const statedFxRate = readCsvValue(row, 'fxRateToBase', 'fxRate', 'fxrate').trim()
    const createdOn = readCsvValue(row, 'createdOn', 'createdon').trim()
    if (createdOn !== '') {
      try { endOfBusinessDateUtc(createdOn) } catch {
        refuseRow(`createdOn "${createdOn}" is not a real date (YYYY-MM-DD)`)
        continue
      }
    }

    const destinationWarehouseCode = readCsvValue(row, 'destinationWarehouseCode', 'warehouseCode', 'warehouse').trim().toUpperCase()
    const destinationWarehouseId = destinationWarehouseCode ? warehouseCodeToId.get(destinationWarehouseCode) : undefined
    if (destinationWarehouseCode && !destinationWarehouseId) {
      refuseRow(`warehouse "${destinationWarehouseCode}" not found`)
      continue
    }
    // A warehouse with "Available in purchase orders" off cannot be a PO destination (the form and the server actions refuse it; so does the import).
    const destinationWarehouse = destinationWarehouseId ? warehouseById.get(destinationWarehouseId) : undefined
    if (destinationWarehouse && !isAvailableForPurchaseOrders(destinationWarehouse)) {
      refuseRow(`${restrictedDestinationMessage(warehouseLabel(destinationWarehouse))}`)
      continue
    }

    // Optional per-line delivery date (blank = the line follows the order's expectedDelivery). A date-only value, like the order's.
    const lineExpectedDelivery = readCsvValue(row, 'lineExpectedDelivery', 'lineexpecteddelivery').trim()
    if (lineExpectedDelivery !== '' && !/^\d{4}-\d{2}-\d{2}$/.test(lineExpectedDelivery)) {
      refuseRow(`lineExpectedDelivery "${lineExpectedDelivery}" is not YYYY-MM-DD`)
      continue
    }

    // A row with no key is an order of its own. Group keys are namespaced ('k:' explicit, 'r:' keyless line) so no explicit key, whatever it holds, can equal a keyless row's key.
    const key = explicitKey ? `k:${explicitKey}` : `r:${lineNum}`
    const lineTaxRateName = readCsvValue(row, 'taxRateName', 'taxrate', 'taxRate').trim() || undefined
    const lineTaxCell = parseTaxRateCell(readCsvValue(row, 'taxRateValue', 'taxratevalue'))
    const orderTaxCell = parseTaxRateCell(readCsvValue(row, 'orderTaxRateValue', 'ordertaxratevalue'))
    const lineTaxRateValue = taxRateCellFraction(lineTaxCell)
    const orderTaxRateName = readCsvValue(row, 'orderTaxRateName', 'ordertaxratename').trim() || lineTaxRateName
    const orderTaxRateValue = taxRateCellFraction(orderTaxCell)
      ?? lineTaxRateValue
    // A typed but unreadable number is refused, never read as blank (a typo in a discount cell would create the order at the gross price). Blank stays allowed.
    const badNumber = (['taxRateValue', 'orderTaxRateValue', 'orderDiscountForeign', 'lineDiscountForeign'] as const).find((column) => {
      if (column === 'taxRateValue') return Number.isNaN(lineTaxCell.value)
      if (column === 'orderTaxRateValue') return Number.isNaN(orderTaxCell.value)
      const raw = column === 'orderDiscountForeign' ? readCsvValue(row, 'orderDiscountForeign', 'discountAmount', 'orderDiscount')
        : readCsvValue(row, 'lineDiscountForeign', 'discountAmount', 'lineDiscountAmount')
      return raw.trim() !== '' && parseOptionalNumber(raw) === null
    })
    if (badNumber) {
      const isTax = badNumber === 'taxRateValue' || badNumber === 'orderTaxRateValue'
      refuseRow(`${badNumber} is not a number${isTax ? ' (a number such as 20, or 20%)' : ''}`)
      continue
    }
    // A negative tax rate is never a rate. Zero is accepted but resolves to no tax rate (it is read as blank: the line falls back to the order's or the supplier's default rate).
    const negativeTax = lineTaxCell.value !== null && lineTaxCell.value < 0 ? 'taxRateValue' : orderTaxCell.value !== null && orderTaxCell.value < 0 ? 'orderTaxRateValue' : null
    if (negativeTax) { refuseRow(`${negativeTax} must not be negative`); continue }
    const resolvedLineTaxRateId = resolveImportedTaxRateId(taxRates, 'PURCHASE', lineTaxRateName, lineTaxRateValue)
    if ((lineTaxRateName || lineTaxRateValue !== undefined) && !resolvedLineTaxRateId) {
      refuseRow(`could not resolve purchase tax rate`)
      continue
    }
    // The order's own shipping/discount. A value that cannot be carried is refused, never dropped: the received stock would be valued without it.
    const orderCostCell = readCsvValue(row, 'orderCostForeign', 'ordercostforeign').trim()
    const orderCostForeign = orderCostCell === '' ? undefined : parseOptionalNumber(orderCostCell) ?? Number.NaN
    const orderCostDescription = readCsvValue(row, 'orderCostDescription', 'ordercostdescription').trim() || undefined
    const orderCostKind = readCsvValue(row, 'orderCostKind', 'ordercostkind').trim().toUpperCase()
    if (orderCostForeign !== undefined && !(Number.isFinite(orderCostForeign) && orderCostForeign > 0)) { refuseRow(`orderCostForeign must be a number above zero`); continue }
    if ((orderCostForeign === undefined) !== (orderCostDescription === undefined)) { refuseRow(`orderCostForeign and orderCostDescription go together`); continue }
    if (orderCostKind !== '' && (orderCostKind !== 'SHIPPING' || orderCostForeign === undefined)) { refuseRow(`orderCostKind must be SHIPPING or blank (blank without a cost)`); continue }

    // The pack the line was ordered in. `qty` and the unit cost stay per piece; a unit that cannot be matched exactly is refused, never dropped.
    const unitName = readCsvValue(row, 'purchaseUnit', 'purchaseunit').trim()
    const unitFactorCell = readCsvValue(row, 'purchaseUnitFactor', 'purchaseunitfactor').trim()
    let pack: { purchaseUnitId: string; purchaseUnitQty: number } | undefined
    if (unitName !== '' || unitFactorCell !== '') {
      const factor = unitFactorCell === '' ? null : Number(unitFactorCell)
      if (unitName === '' || (factor !== null && !(Number.isFinite(factor) && factor > 0))) { refuseRow(`purchaseUnitFactor must be a number above zero, beside a purchaseUnit`); continue }
      const match = matchPurchaseUnit(unitName, factor, activeUnits)
      if ('error' in match) { refuseRow(match.error); continue }
      pack = { purchaseUnitId: match.id, purchaseUnitQty: roundQuantity(toDecimal(qty).div(match.factor), 4).toNumber() }
    }

    const groupCandidate = {
      importKey: explicitKey || undefined,
      supplierId: supplier.id,
      currency,
      statedFxRate,
      createdOn,
      notes: readCsvValue(row, 'notes').trim() || undefined,
      supplierRef: readCsvValue(row, 'supplierRef', 'supplierref').trim() || undefined,
      expectedDelivery: readCsvValue(row, 'expectedDelivery', 'expecteddelivery').trim() || undefined,
      destinationWarehouseId,
      pricesIncludeVat: parseCsvBoolean(readCsvValue(row, 'pricesIncludeVat', 'pricesincludevat')),
      orderTaxRateName,
      orderTaxRateValue,
      orderDiscountForeign: parseOptionalNumber(readCsvValue(row, 'orderDiscountForeign', 'discountAmount', 'orderDiscount')) ?? undefined,
      orderCostForeign,
      orderCostDescription,
      orderCostKind: orderCostKind === 'SHIPPING' ? 'SHIPPING' as const : undefined,
      invalid: false,
      lines: [],
    }

    const existing = groups.get(key)
    if (!existing) {
      groups.set(key, groupCandidate)
    } else if (
      existing.supplierId !== groupCandidate.supplierId ||
      existing.currency !== groupCandidate.currency ||
      existing.statedFxRate !== groupCandidate.statedFxRate ||
      existing.createdOn !== groupCandidate.createdOn ||
      existing.notes !== groupCandidate.notes ||
      existing.supplierRef !== groupCandidate.supplierRef ||
      existing.expectedDelivery !== groupCandidate.expectedDelivery ||
      existing.destinationWarehouseId !== groupCandidate.destinationWarehouseId ||
      existing.pricesIncludeVat !== groupCandidate.pricesIncludeVat ||
      existing.orderTaxRateName !== groupCandidate.orderTaxRateName ||
      existing.orderTaxRateValue !== groupCandidate.orderTaxRateValue ||
      existing.orderDiscountForeign !== groupCandidate.orderDiscountForeign ||
      existing.orderCostForeign !== groupCandidate.orderCostForeign ||
      existing.orderCostDescription !== groupCandidate.orderCostDescription ||
      existing.orderCostKind !== groupCandidate.orderCostKind
    ) {
      existing.invalid = true
      refuseRow(`grouped purchase order "${explicitKey}" has inconsistent order-level fields`)
      continue
    }

    groups.get(key)!.lines.push({
      productId: product.id,
      sku: product.sku,
      productName: product.name,
      qty,
      unitCostForeign: unitCost,
      discountAmount: parseOptionalNumber(readCsvValue(row, 'lineDiscountForeign', 'discountAmount', 'lineDiscountAmount')) ?? undefined,
      discountStr: readCsvValue(row, 'lineDiscountStr', 'discountStr', 'linediscountstr').trim() || undefined,
      taxRateId: resolvedLineTaxRateId,
      expectedDelivery: lineExpectedDelivery || undefined,
      ...pack,
    })
  }

  for (const cutKey of cutOrderKeys) {
    const group = groups.get(`k:${cutKey}`)
    if (group && !group.invalid) {
      group.invalid = true
      result.errors.push(`Purchase order "${cutKey}" was not created: the file has more than ${MAX_IMPORT_ROWS} rows and some rows of this order were cut by the row limit, and an order is created whole or not at all`)
    }
  }
  for (const [badKey, firstBadLine] of refusedOrderKeys) {
    const group = groups.get(`k:${badKey}`)
    if (group && !group.invalid) {
      group.invalid = true
      result.errors.push(`Purchase order "${badKey}" was not created: row ${firstBadLine} of the same order key was refused (see its error above), and an order is created whole or not at all`)
    }
  }

  const createdPurchaseOrderIds: string[] = []
  const explicitPoKeys = Array.from(
    new Set(
      Array.from(groups.entries())
        .map(([, group]) => group.importKey)
        .filter((key): key is string => key !== undefined),
    ),
  )
  const existingPoRefs = explicitPoKeys.length
    ? new Set(
        (
          await db.purchaseOrder.findMany({
            where: { reference: { in: explicitPoKeys } },
            select: { reference: true },
          })
        ).map((po) => po.reference),
      )
    : new Set<string>()

  // FIRST PASS, BEFORE ANY WRITE (see the sales importer): every creatable group is rate-checked once, at the instant it will be priced (a system import: the end of its createdOn day);
  // any failure refuses the whole file, all FX errors are reported together, nothing is written, and the checked rate is handed to createPurchaseOrder as the rate it must resolve to.
  const poFxRates = new Map<string, { rate: number; asOf: Date | undefined }>()
  const poFxErrors: string[] = []
  for (const [groupKey, g] of groups.entries()) {
    if (g.invalid) continue
    const key = g.importKey
    if (key && existingPoRefs.has(key)) continue
    let asOf: Date | undefined
    try { asOf = system?.systemImportToken === SYSTEM_IMPORT && g.createdOn !== '' ? endOfBusinessDateUtc(g.createdOn) : undefined } catch { asOf = undefined }
    const checked = await checkStatedFxRate({ label: `Purchase order "${key ?? `row ${groupKey.slice(2)}`}"`, currency: g.currency, baseCurrency, stated: g.statedFxRate, asOf: asOf ?? new Date() })
    if (checked.refusal) poFxErrors.push(checked.refusal)
    else poFxRates.set(groupKey, { rate: checked.rate, asOf })
  }
  const poFileRefused = poFxErrors.length > 0
  if (poFileRefused) result.errors.push(...poFxErrors, 'The file was refused as a whole because of the FX errors above: no purchase order was written.')

  const savedPurchaseOrders: string[] = []
  let poLockLost = false
  const poGroups = [...groups.entries()]
  for (const [groupIndex, [groupKey, g]] of poGroups.entries()) {
    if (poFileRefused) {
      result.skipped += g.lines.length
      continue
    }
    if (g.invalid) {
      result.skipped += g.lines.length
      continue
    }
    const importKey = g.importKey
    if (importKey && existingPoRefs.has(importKey)) {
      result.errors.push(`Purchase order "${importKey}" already exists — skipping duplicate import`)
      result.skipped += g.lines.length
      continue
    }
    try {
      const fxAsOf = poFxRates.get(groupKey)?.asOf
      if (!preview) {
        // The lock is checked IMMEDIATELY before every write (a dead lock connection frees the lock; the writes below use other connections).
        fxGuard.assertHeld('writing a purchase order')
        const created = await createPurchaseOrder({
          reference: importKey,
          supplierId: g.supplierId,
          currency: g.currency,
          fxRateAsOf: fxAsOf,
          expectedFxRate: poFxRates.get(groupKey)?.rate,
          destinationWarehouseId: g.destinationWarehouseId,
          supplierRef: g.supplierRef,
          expectedDelivery: g.expectedDelivery,
          notes: g.notes,
          pricesIncludeVat: g.pricesIncludeVat,
          taxRateName: g.orderTaxRateName,
          taxRateValue: g.orderTaxRateValue,
          orderDiscountForeign: g.orderDiscountForeign,
          ...(g.orderCostForeign !== undefined && {
            additionalCosts: [{ description: g.orderCostDescription as string, amountForeign: g.orderCostForeign, vatable: false, distributionMethod: 'BY_VALUE', kind: g.orderCostKind ?? null }],
          }),
          lines: g.lines.map((line, index) => ({
            ...line,
            sortOrder: index,
          })),
        }, system)
        if (!created.success || !created.po) {
          throw new Error(created.error || 'Failed to create purchase order')
        }
        // From here the order is COMMITTED: counted, its id listed, reported with any post-commit warning; never a skipped group (a retry would skip it as a duplicate with no record of it).
        createdPurchaseOrderIds.push(created.po.id)
        savedPurchaseOrders.push(importKey ?? created.po.id)
        if (created.postCommitWarnings && created.postCommitWarnings.length > 0) {
          result.errors.push(`Purchase order "${importKey ?? created.po.id}" (id ${created.po.id}) WAS CREATED, but: ${created.postCommitWarnings.join('; ')}`)
        }
      }
      result.created += g.lines.length
      if (importKey) existingPoRefs.add(importKey)
    } catch (e: unknown) {
      if (!preview && (e instanceof FxTableLockLostError || fxGuard.lost)) {
        // A guard failure after the lock died is the lock's fault, not the group's: stop, write nothing more, report exactly what was saved.
        poLockLost = true
        result.errors.push(fxLockLostMessage('purchase order', savedPurchaseOrders, poGroups.length - groupIndex))
        for (const [, rest] of poGroups.slice(groupIndex)) result.skipped += rest.lines.length
        break
      }
      result.errors.push(String(e))
      result.skipped += g.lines.length
    }
  }
  if (!preview && !poLockLost && !poFileRefused) {
    // and once more after the last write: a lock lost during the final order is reported, never silently accepted.
    try { fxGuard.assertHeld('finishing the purchase order import') } catch (e) {
      if (!(e instanceof FxTableLockLostError)) throw e
      result.errors.push(fxLockLostMessage('purchase order', savedPurchaseOrders, 0))
    }
  }

  if (preview) {
    return buildImportPreviewResult(rows.length + dropped, result, dropped)
  }

  if (system?.systemImportToken !== SYSTEM_IMPORT) revalidatePath('/purchase-orders')
  if (result.created > 0) {
    await logActivity(withSystemActor({ entityType: 'IMPORT', tag: 'import', action: 'imported', description: `Imported ${result.created} purchase orders from CSV` }, system))
  } else if (result.errors.length > 0) {
    await logActivity(withSystemActor({ entityType: 'IMPORT', tag: 'import', action: 'imported', level: 'ERROR', description: `Failed to import purchase orders from CSV: ${result.errors[0]}` }, system))
  }
  return withSystemOutcome(createCsvImportExecutionResult(result), system, { created: createdPurchaseOrderIds, updated: [] })
}
