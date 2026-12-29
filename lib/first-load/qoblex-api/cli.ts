/**
 * `first-load:qoblex-snapshot`: reads the incumbent Qoblex through its public API (GET requests only) and writes the four native export files the first load
 * has always been fed by hand, the column maps that read them, a `first-load:prepare` run manifest and a provenance record. It is the Qoblex counterpart of
 * `first-load:woo-snapshot`: a separate, read-only command that only writes input files. It writes nothing to Qoblex, to IMS or to any setting.
 *
 * CREDENTIALS come from the environment (QOBLEX_API_KEY, QOBLEX_API_URL), never from the command line, and are never printed, logged or written. The key is sent only
 * to an ALLOWLISTED origin (https://api.qoblex.com unless `--allow-origin` names another), checked before the first request.
 *
 * The files are native-shaped on purpose: every closed-list rule and refusal of the CSV path then applies to the API path unchanged, because it is the same reader
 * (see ./native.ts). The CSV exports remain a supported fallback and need none of this.
 */
import { createHash } from 'node:crypto'
import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { CsvFormatError, parseCsvStrict } from '../csv'
import { parseSku } from '../validate'
import { QOBLEX_NATIVE_MAP_FILES } from './native-maps'
import { lineStillOpen, renderNative, exportDateText, productTypeText, decimalText, type ApiLocation, type ApiPurchaseOrder, type ApiProduct, type ApiSupplier, type ApiTaxClass, type ApiVariant, type QoblexPull } from './native'
import { orderTotalForeign } from './custom-lines'
import type { QxUnit, QxUnitsResponse } from './units'
import { QOBLEX_REFERENCE_PREFIX } from './reference-prefix'
import { QoblexApiError, QoblexInconsistentError, QoblexReadOnlyError, createQoblexClient, normaliseBaseUrl, type QoblexClient, type QoblexTransport } from './client'

export interface CliIo {
  stdout: (text: string) => void
  stderr: (text: string) => void
}

export interface QoblexSnapshotDeps {
  env?: Record<string, string | undefined>
  transport?: QoblexTransport
  sleep?: (ms: number) => Promise<void>
  now?: () => number
  minIntervalMs?: number
}

export const QOBLEX_ENV_KEYS = { url: 'QOBLEX_API_URL', key: 'QOBLEX_API_KEY' } as const
export const DEFAULT_QOBLEX_ORIGIN = 'https://api.qoblex.com'
export const PROVENANCE_FILE = 'qoblex-snapshot.json'
export const MANIFEST_FILE = 'first-load.manifest.json'
export const PROVENANCE_FORMAT_VERSION = 1
export const NATIVE_FILE_NAMES = { 'stock-on-hand': 'stock-on-hand.csv', bundles: 'bundles.csv', 'incoming-stock': 'incoming-stock.csv', contacts: 'contacts.csv' } as const

export const QOBLEX_SNAPSHOT_EXIT_CODES = { OK: 0, REFUSED: 1, USAGE: 2, CREDENTIALS: 3, OUTPUT_FAILED: 4, INTERNAL: 5 } as const
export const QOBLEX_SNAPSHOT_EXIT_CODE_TABLE: ReadonlyArray<{ code: number; name: keyof typeof QOBLEX_SNAPSHOT_EXIT_CODES; meaning: string }> = [
  { code: 0, name: 'OK', meaning: 'The snapshot was read completely and written (or --verify found every file as recorded).' },
  { code: 1, name: 'REFUSED', meaning: 'Qoblex refused a request, or the pull cannot be trusted: a list missed, repeated or reordered a record or its count moved, the variant list disagrees with the product overview, or something in Qoblex changed during the pull; or --verify found a file that differs from the record. Nothing was written (or, with --verify, nothing is trusted).' },
  { code: 2, name: 'USAGE', meaning: 'Bad command line. Nothing was requested.' },
  { code: 3, name: 'CREDENTIALS', meaning: 'QOBLEX_API_KEY or QOBLEX_API_URL is missing or unusable, or the origin is not on the allowlist. Nothing was requested.' },
  { code: 4, name: 'OUTPUT_FAILED', meaning: 'The output directory is unusable (it exists and is not empty, or a write failed). Files this run had created were removed again.' },
  { code: 5, name: 'INTERNAL', meaning: 'A defect in this tool. Nothing was written.' },
]

class UsageError extends Error {}
class CredentialsError extends Error {}

export function usageText(): string {
  return [
    'Usage: first-load-qoblex-snapshot --out <dir> [--as-of YYYY-MM-DD] [--ims-tax-rates <csv>] [--ims-fx-rates <csv>] [--zero-cost-skus <file>] [--non-stock-skus <csv>] [--sku-exclusions <csv>] [--allow-origin <origin>] [--max-purchase-tax-rate <fraction>]',
    '       first-load-qoblex-snapshot --verify <dir>',
    '',
    'Reads Qoblex through its public API (GET requests only) and writes, into a new directory: stock-on-hand.csv, bundles.csv, incoming-stock.csv and contacts.csv (the native export layouts),',
    'the column maps that read them (maps/), first-load.manifest.json (a first-load:prepare run manifest) and qoblex-snapshot.json (source, pull time, per-endpoint record counts, a sha256 per file).',
    '',
    `  --out <dir>             output directory; must not exist or must be empty. Created with mode 700; files are 600.`,
    '  --as-of <date>          the manifest\'s asOf (default: today in Europe/London)',
    '  --ims-tax-rates <csv>   an ims-tax-rates canonical file to copy into the run and list in the manifest (IMS side; the API does not carry it)',
    '  --ims-fx-rates <csv>    an ims-fx-rates canonical file to copy into the run and list in the manifest (IMS side)',
    '  --non-stock-skus <csv>  a non-stock-skus canonical file (header sku,reason) the owner decided on, e.g. a licence fee; copied into the run and listed in the manifest, so those SKUs load as NON_INVENTORY instead of being refused as Unknown',
    '  --sku-exclusions <csv>  the owner-accepted sku-exclusions canonical file (header sku,reason; e.g. ops/first-load/sku-exclusions.csv); copied into the run and listed in the manifest, so the exclusions are in force when the generated manifest is used unchanged',
    '  --zero-cost-skus <file> SKUs (one per line, # comments) the owner CONFIRMED may load at a cost of zero. Without it a product with stock and no cost gets a blank cost, which the reader refuses (MISSING_UNIT_COST); only listed SKUs are written 0, and the provenance lists them',
    '  --max-purchase-tax-rate <fraction>  the manifest\'s maxPurchaseTaxRate (default 0.25)',
    `  --allow-origin <origin> an API origin other than ${DEFAULT_QOBLEX_ORIGIN} the key may be sent to; repeatable`,
    '  --verify <dir>          offline: recompute the sha256 of every file in a snapshot and compare with qoblex-snapshot.json; no request, no credentials',
    '  --help                  this text',
    '',
    `Environment: ${QOBLEX_ENV_KEYS.url} (default ${DEFAULT_QOBLEX_ORIGIN}), ${QOBLEX_ENV_KEYS.key} (required; a read-scoped key). Neither is ever printed or written.`,
    '',
    'Exit codes:',
    ...QOBLEX_SNAPSHOT_EXIT_CODE_TABLE.map((row) => `  ${row.code}  ${row.name}: ${row.meaning}`),
    '',
  ].join('\n')
}

interface Args {
  out: string | null
  asOf: string | null
  imsTaxRates: string | null
  imsFxRates: string | null
  zeroCostSkus: string | null
  nonStockSkus: string | null
  skuExclusions: string | null
  maxPurchaseTaxRate: string
  allowOrigins: string[]
  verify: string | null
  help: boolean
}

function parseArgs(argv: string[]): Args {
  const args: Args = { out: null, asOf: null, imsTaxRates: null, imsFxRates: null, zeroCostSkus: null, nonStockSkus: null, skuExclusions: null, maxPurchaseTaxRate: '0.25', allowOrigins: [], verify: null, help: false }
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    const value = () => {
      const next = argv[++i]
      if (next === undefined || next.startsWith('--')) throw new UsageError(`${arg} needs a value`)
      return next
    }
    if (arg === '--help' || arg === '-h') args.help = true
    else if (arg === '--out') args.out = value()
    else if (arg === '--as-of') args.asOf = value()
    else if (arg === '--ims-tax-rates') args.imsTaxRates = value()
    else if (arg === '--ims-fx-rates') args.imsFxRates = value()
    else if (arg === '--non-stock-skus') args.nonStockSkus = value()
    else if (arg === '--sku-exclusions') {
      // a repeated flag would silently keep the last file: the owner list is ONE file, so a second one is refused
      if (args.skuExclusions !== null) throw new UsageError('--sku-exclusions may be given only once (the exclusion list is one file)')
      args.skuExclusions = value()
    }
    else if (arg === '--zero-cost-skus') args.zeroCostSkus = value()
    else if (arg === '--max-purchase-tax-rate') args.maxPurchaseTaxRate = value()
    else if (arg === '--allow-origin') args.allowOrigins.push(value())
    else if (arg === '--verify') args.verify = value()
    else throw new UsageError(`unknown argument ${arg.startsWith('--') ? JSON.stringify(arg.split('=')[0]) : `at position ${i + 1} (its value is not echoed)`} (credentials are never accepted on the command line: set ${QOBLEX_ENV_KEYS.key} and ${QOBLEX_ENV_KEYS.url} in the environment)`)
  }
  if (args.help) return args
  if (args.verify !== null) {
    if (args.out !== null || args.asOf !== null || args.imsTaxRates !== null || args.imsFxRates !== null || args.zeroCostSkus !== null || args.nonStockSkus !== null || args.skuExclusions !== null || args.allowOrigins.length > 0) throw new UsageError('--verify reads one directory and takes no other option')
    return args
  }
  if (args.out === null) throw new UsageError('--out <dir> is required')
  if (args.asOf !== null && !/^\d{4}-\d{2}-\d{2}$/.test(args.asOf)) throw new UsageError('--as-of must be YYYY-MM-DD')
  if (!/^0(\.\d+)?$|^1(\.0+)?$/.test(args.maxPurchaseTaxRate)) throw new UsageError('--max-purchase-tax-rate must be a fraction such as 0.25')
  return args
}

export const sha256Hex = (data: string | Buffer): string => createHash('sha256').update(data).digest('hex')

function originOf(raw: string): string {
  try {
    return new URL(raw).origin
  } catch {
    throw new UsageError('--allow-origin is not an origin (its value is not echoed)')
  }
}

interface EndpointRecord { path: string; records: number; pages: number; requests: number }

/** Reads everything the four exports carry. Every call is a GET through the read-only client. */
export async function pullQoblex(client: QoblexClient): Promise<{ pull: QoblexPull; endpoints: EndpointRecord[]; deletedVariantsNotListed: number }> {
  const endpoints: EndpointRecord[] = []
  const measure = async <T>(label: string, run: () => Promise<{ records: T[]; pages: number }>): Promise<T[]> => {
    const before = client.requestCount()
    const result = await run()
    endpoints.push({ path: label, records: result.records.length, pages: result.pages, requests: client.requestCount() - before })
    return result.records
  }
  const list = async <T>(label: string, pathName: string): Promise<T[]> => measure<T>(label, async () => {
    const body = await client.get<unknown>(pathName)
    if (!Array.isArray(body)) throw new QoblexApiError(`GET ${pathName}: the response is not a list`, 200, pathName)
    return { records: body as T[], pages: 1 }
  })
  const locations = await list<ApiLocation>('/v1/account/locations', '/v1/account/locations')
  const units = await measure<QxUnit>('/v1/account/units_of_measure', async () => {
    const body = await client.get<QxUnitsResponse>('/v1/account/units_of_measure')
    if (!Array.isArray(body?.units)) throw new QoblexApiError('GET /v1/account/units_of_measure: the response has no list of units', 200, '/v1/account/units_of_measure')
    return { records: body.units, pages: 1 }
  })
  const taxClasses = await list<ApiTaxClass>('/v1/tax_classes', '/v1/tax_classes')
  const products = await measure<ApiProduct>('/v1/products', () => client.getPaged<ApiProduct>('/v1/products', 'products', {}, { sortBy: null }))
  // The unfiltered variant count includes soft-deleted variants no page returns (the real account: 2215 against 2175, and `is_deleted==true` counts exactly those 40, listing none), so the
  // walk asks for `is_deleted==false`, whose count is exact. Deleted variants are not loaded (the export's Deleted state is skipped): the count is recorded and printed.
  const variants = await measure<ApiVariant>('/v1/variants', () => client.getPaged<ApiVariant>('/v1/variants', 'variants', { expand: 'locations,components', filters: 'is_deleted==false' }))
  const deletedProbe = await client.get<{ count?: unknown; variants?: unknown }>('/v1/variants', { filters: 'is_deleted==true', page: 0 })
  if (typeof deletedProbe.count !== 'number') throw new QoblexApiError('GET /v1/variants: the deleted-variant probe has no count', 200, '/v1/variants')
  const deletedVariantsNotListed = deletedProbe.count
  const overview = await measure<{ id: number; variants_count?: number | null }>('/v1/products/overview', () => client.getOffsetPaged<{ id: number; variants_count?: number | null }>('/v1/products/overview'))
  assertVariantsComplete(products, variants, overview)
  const purchaseOrders = await measure<ApiPurchaseOrder>('/v1/purchase_orders', () => client.getPaged<ApiPurchaseOrder>('/v1/purchase_orders', 'lines', { expand: 'supplier' }))
  const listed = await measure<ApiSupplier>('/v1/suppliers', () => client.getPaged<ApiSupplier>('/v1/suppliers', 'lines'))
  const before = client.requestCount()
  const suppliers: ApiSupplier[] = []
  for (const entry of listed) {
    if (entry.is_deleted === true) { suppliers.push(entry); continue }
    const detail = await client.get<ApiSupplier>(`/v1/suppliers/${encodeURIComponent(String(entry.id))}`)
    // The list carries the fields the profile has too; the profile adds addresses, tax number, notes and the business type.
    suppliers.push({ ...entry, ...detail })
  }
  endpoints.push({ path: '/v1/suppliers/{id}', records: suppliers.filter((s) => s.is_deleted !== true).length, pages: 0, requests: client.requestCount() - before })
  assertOpenOrdersHaveLines(purchaseOrders)
  return { pull: { locations, taxClasses, products, variants, suppliers, purchaseOrders, units }, endpoints, deletedVariantsNotListed }
}

/** An open order that is not fully received but lists no line cannot be told from a list that lost them: refused, never loaded as an order with nothing to receive. */
export function assertOpenOrdersHaveLines(orders: ApiPurchaseOrder[]): void {
  const bad = orders.filter((o) => o.status === 'Open' && o.type !== 'FreightPO' && o.type !== 'DropShipPo' && o.receiving_status !== 'FullyReceived' && (o.line_items ?? []).length === 0).length
  if (bad > 0) throw new QoblexInconsistentError(`${bad} open purchase order(s) that are not fully received list no line items, so their lines may have been lost. Nothing was used; run it again`)
}

/**
 * The variant list is proved complete PER PRODUCT: the product overview states each product's variant count, and the variants the list returned must add up to exactly
 * that, for exactly the same products. (Checked on the real account: the overview's counts sum to the 2175 variants the pages hold, while the list's own `count` says 2215.)
 */
export function assertVariantsComplete(products: ApiProduct[], variants: ApiVariant[], overview: Array<{ id: number; variants_count?: number | null }>): void {
  const listed = new Map<number, number>()
  for (const v of variants) if (typeof v.product_id === 'number') listed.set(v.product_id, (listed.get(v.product_id) ?? 0) + 1)
  const overviewIds = new Set(overview.map((o) => o.id))
  const problems: string[] = []
  if (products.length !== overview.length || products.some((p) => !overviewIds.has(p.id))) problems.push('the product list and the product overview hold different products')
  const wrong = overview.filter((o) => (o.variants_count ?? 0) !== (listed.get(o.id) ?? 0)).length
  if (wrong > 0) problems.push(`${wrong} product(s) have a different number of variants in the variant list than the overview states`)
  const orphan = variants.filter((v) => typeof v.product_id !== 'number' || !overviewIds.has(v.product_id)).length
  if (orphan > 0) problems.push(`${orphan} variant(s) belong to no listed product`)
  if (problems.length > 0) throw new QoblexInconsistentError(`the variant list is not complete or not consistent (${problems.join('; ')}). Nothing was used; run it again`)
}

const HAS_ZONE = /(?:Z|[+-]\d{2}:?\d{2})$/i

/**
 * Something in Qoblex changed after the pull began: a variant's stock or data, or a purchase order. A snapshot is a point in time, so it is refused rather than used.
 * A timestamp that is present but cannot be read (not a date, or no zone) cannot be compared and is counted as `invalid`; `variantsWithTimestamp` lets the caller refuse a pull
 * in which no variant carries any timestamp at all (the check would then be vacuous).
 */
export function changedDuringPull(pull: QoblexPull, pulledAtMs: number): { variants: number; purchaseOrders: number; invalid: number; variantsWithTimestamp: number } {
  let invalid = 0
  const present = (iso: string | null | undefined) => iso !== null && iso !== undefined && iso !== ''
  const late = (iso: string | null | undefined): boolean => {
    if (!present(iso)) return false
    if (typeof iso !== 'string' || Number.isNaN(Date.parse(iso)) || !HAS_ZONE.test(iso)) { invalid++; return false }
    return Date.parse(iso) >= pulledAtMs
  }
  const variants = pull.variants.filter((v) => { const a = late(v.stock_changed_at); const b = late(v.last_updated_time); return a || b }).length
  const purchaseOrders = pull.purchaseOrders.filter((o) => late(o.last_updated_at)).length
  const variantsWithTimestamp = pull.variants.filter((v) => present(v.stock_changed_at) || present(v.last_updated_time)).length
  return { variants, purchaseOrders, invalid, variantsWithTimestamp }
}

/** What the pulled lists say about each other: a truncated variant walk would leave products with no variant. Recorded, not judged (the readers judge what they read). */
export function crossChecks(pull: QoblexPull, zeroCostSkus: ReadonlySet<string> = new Set()): { productsWithoutListedVariant: number; variantsWithoutProduct: number; unknownProductTypeSkus: string[]; untrackedVariants: number; blankCostWithStock: number; zeroCostSkusApplied: string[]; zeroCostSkusUnused: string[]; fullyReceivedVariantNotListed: number; fullyReceivedCostNotValid: number; openOrdersWithoutTotal: number } {
  const productIds = new Set(pull.products.map((p) => p.id))
  const variantProducts = new Set(pull.variants.map((v) => v.product_id))
  const noCostWithStock = pull.variants.filter((v) => v.type !== 'bundle' && v.is_tracked !== false && (v.moving_average_cost === null || v.moving_average_cost === undefined || v.moving_average_cost === 0) && (v.quantity ?? 0) !== 0)
  // Fully received lines of open orders are set aside by the reader whatever their SKU or price; these two counts keep the ones it would otherwise have refused visible.
  const variantIds = new Set(pull.variants.map((v) => v.id))
  const received = pull.purchaseOrders.filter((o) => o.status === 'Open' && o.type !== 'FreightPO' && o.type !== 'DropShipPo').flatMap((o) => (o.line_items ?? []).filter((l) => !lineStillOpen(l)))
  const fullyReceivedVariantNotListed = received.filter((l) => !(l.product_variant?.sku) && !variantIds.has(l.product_variant?.id ?? -1)).length
  const fullyReceivedCostNotValid = received.filter((l) => typeof l.price === 'number' && (decimalText(l.price).split('.')[1] ?? '').length > 6).length
  const applied = noCostWithStock.filter((v) => zeroCostSkus.has(v.sku ?? '')).map((v) => v.sku ?? '').sort()
  return {
    productsWithoutListedVariant: pull.products.filter((p) => !variantProducts.has(p.id)).length,
    variantsWithoutProduct: pull.variants.filter((v) => v.product_id === null || v.product_id === undefined || !productIds.has(v.product_id)).length,
    // The products the reader will refuse as an Unknown product type (an owner decision), listed here so the owner has them before the dry run.
    unknownProductTypeSkus: pull.variants.filter((v) => productTypeText(v) === 'Unknown').map((v) => v.sku ?? '').sort(),
    // Variants written as non-inventory because they are untracked (one with no product type stays Unknown, for the owner).
    untrackedVariants: pull.variants.filter((v) => v.is_tracked === false && productTypeText(v) === 'non-inventory').length,
    // Variants with stock and no cost: written with a BLANK cost (the reader refuses them) unless the owner listed the SKU.
    blankCostWithStock: noCostWithStock.length - applied.length,
    zeroCostSkusApplied: applied,
    zeroCostSkusUnused: [...zeroCostSkus].filter((sku) => !applied.includes(sku)).sort(),
    fullyReceivedVariantNotListed,
    fullyReceivedCostNotValid,
    // Open goods orders with something still to receive whose total Qoblex did not give, or gave without the rate to read it: the check of the total against the lines and cost lines was NOT made for these.
    openOrdersWithoutTotal: pull.purchaseOrders.filter((o) => o.status === 'Open' && o.type !== 'FreightPO' && o.type !== 'DropShipPo' && (o.line_items ?? []).some((l) => lineStillOpen(l)) && orderTotalForeign(o) === null).length,
  }
}

export interface SnapshotFiles { files: Array<{ name: string; text: string }>; provenance: Record<string, unknown>; manifest: Record<string, unknown> }

/** Pure: the files of a snapshot (everything but the directory handling), so a test can compare them without a filesystem. */
export function buildSnapshot(input: { pull: QoblexPull; endpoints: EndpointRecord[]; pulledAt: string; asOf: string; origin: string; requests: number; maxPurchaseTaxRate: string; deletedVariantsNotListed?: number; zeroCostSkus?: ReadonlySet<string>; zeroCostSkusFileSha256?: string | null; imsFiles: Array<{ dataset: 'ims-tax-rates' | 'ims-fx-rates' | 'non-stock-skus' | 'sku-exclusions'; name: string; text: string }> }): SnapshotFiles {
  const native = renderNative(input.pull, { zeroCostSkus: input.zeroCostSkus })
  const files: Array<{ name: string; text: string }> = []
  for (const entry of Object.values(QOBLEX_NATIVE_MAP_FILES)) files.push({ name: entry.file, text: entry.text })
  for (const key of Object.keys(NATIVE_FILE_NAMES) as Array<keyof typeof NATIVE_FILE_NAMES>) files.push({ name: NATIVE_FILE_NAMES[key], text: native[key].text })
  for (const ims of input.imsFiles) files.push({ name: ims.name, text: ims.text })
  const manifest = {
    formatVersion: 1,
    baseCurrency: 'GBP',
    asOf: input.asOf,
    purchaseOrderKeyPrefix: QOBLEX_REFERENCE_PREFIX,
    maxPurchaseTaxRate: input.maxPurchaseTaxRate,
    inputs: [
      { dataset: 'products', file: NATIVE_FILE_NAMES['stock-on-hand'], columnMap: QOBLEX_NATIVE_MAP_FILES['stock-on-hand'].file },
      { dataset: 'products', file: NATIVE_FILE_NAMES.bundles, columnMap: QOBLEX_NATIVE_MAP_FILES.bundles.file, supersedesEarlier: true },
      { dataset: 'recipe-lines', file: NATIVE_FILE_NAMES.bundles, columnMap: QOBLEX_NATIVE_MAP_FILES.bundles.file },
      { dataset: 'stock-lots', file: NATIVE_FILE_NAMES['stock-on-hand'], columnMap: QOBLEX_NATIVE_MAP_FILES['stock-on-hand'].file },
      { dataset: 'suppliers', file: NATIVE_FILE_NAMES.contacts, columnMap: QOBLEX_NATIVE_MAP_FILES.contacts.file },
      ...input.imsFiles.map((ims) => ({ dataset: ims.dataset, file: ims.name })),
      { dataset: 'purchase-order-lines', file: NATIVE_FILE_NAMES['incoming-stock'], columnMap: QOBLEX_NATIVE_MAP_FILES['incoming-stock'].file },
    ],
  }
  const manifestText = JSON.stringify(manifest, null, 2) + '\n'
  const hashed = [...files, { name: MANIFEST_FILE, text: manifestText }]
  const provenance = {
    formatVersion: PROVENANCE_FORMAT_VERSION,
    source: 'qoblex-api',
    origin: input.origin,
    pulledAt: input.pulledAt,
    asOf: input.asOf,
    readOnly: true,
    requests: input.requests,
    endpoints: input.endpoints,
    records: {
      variants: input.pull.variants.length, products: input.pull.products.length, locations: input.pull.locations.length, suppliers: input.pull.suppliers.length, purchaseOrders: input.pull.purchaseOrders.length,
    },
    crossChecks: crossChecks(input.pull, input.zeroCostSkus),
    zeroCostSkusFileSha256: input.zeroCostSkusFileSha256 ?? null,
    deletedVariantsNotListed: input.deletedVariantsNotListed ?? 0,
    rows: { 'stock-on-hand': native['stock-on-hand'].rows, bundles: native.bundles.rows, 'incoming-stock': native['incoming-stock'].rows, contacts: native.contacts.rows },
    excluded: { 'stock-on-hand': native['stock-on-hand'].excluded, bundles: native.bundles.excluded, 'incoming-stock': native['incoming-stock'].excluded, contacts: native.contacts.excluded },
    files: hashed.map((f) => ({ name: f.name, sha256: sha256Hex(f.text), bytes: Buffer.byteLength(f.text) })),
  }
  return { files: [...hashed], provenance, manifest }
}

function londonToday(now: number): string {
  const text = exportDateText(new Date(now).toISOString())
  const match = /^\w{3}, (\w{3}) (\d{1,2}) (\d{4})$/.exec(text)
  const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']
  if (!match) return new Date(now).toISOString().slice(0, 10)
  return `${match[3]}-${String(months.indexOf(match[1]) + 1).padStart(2, '0')}-${match[2].padStart(2, '0')}`
}

function runVerify(dir: string, io: CliIo): number {
  let record: { files?: Array<{ name: string; sha256: string }> }
  try {
    record = JSON.parse(readFileSync(path.join(dir, PROVENANCE_FILE), 'utf8'))
  } catch (error) {
    io.stderr(`first-load-qoblex-snapshot: cannot read ${PROVENANCE_FILE} in ${dir}: ${error instanceof Error ? error.message : String(error)}\n`)
    return QOBLEX_SNAPSHOT_EXIT_CODES.REFUSED
  }
  if (!Array.isArray(record.files) || record.files.length === 0) {
    io.stderr(`first-load-qoblex-snapshot: ${PROVENANCE_FILE} lists no files\n`)
    return QOBLEX_SNAPSHOT_EXIT_CODES.REFUSED
  }
  let bad = 0
  for (const file of record.files) {
    let actual: string | null = null
    try {
      const resolved = path.resolve(dir, file.name)
      if (path.relative(path.resolve(dir), resolved).startsWith('..')) throw new Error('outside the directory')
      actual = sha256Hex(readFileSync(resolved))
    } catch {
      actual = null
    }
    if (actual !== file.sha256) {
      bad++
      io.stderr(`first-load-qoblex-snapshot: ${file.name} ${actual === null ? 'is missing or unreadable' : 'does not match the recorded sha256'}\n`)
    }
  }
  if (bad > 0) return QOBLEX_SNAPSHOT_EXIT_CODES.REFUSED
  io.stdout(`first-load-qoblex-snapshot: ${record.files.length} files match ${PROVENANCE_FILE}\n`)
  return QOBLEX_SNAPSHOT_EXIT_CODES.OK
}

/**
 * The exclusion list is checked when it is SNAPSHOTTED, not only when the run is prepared: a malformed file (wrong header, a bad SKU, a missing reason, one SKU with two
 * different reasons) is refused here, before the copy is made. The same rules as prepare's `loadExclusions`.
 */
export function validateSkuExclusionsText(text: string, where: string): void {
  let parsed
  try { parsed = parseCsvStrict(text) } catch (error) {
    if (error instanceof CsvFormatError) throw new UsageError(`${where} is not a readable CSV: ${error.message}`)
    throw error
  }
  // Either column order is accepted (as prepare's loader does). The header is read exactly as prepare reads it: the CSV reader's own trim and nothing else (no NFC folding), so a header
  // this validator accepts is accepted by prepare and the other way round.
  const header = parsed.header
  const skuAt = header.indexOf('sku')
  const reasonAt = header.indexOf('reason')
  if (header.length !== 2 || skuAt < 0 || reasonAt < 0) throw new UsageError(`${where} must have the header sku,reason (either order)`)
  const reasons = new Map<string, { sku: string; reason: string }>()
  for (const row of parsed.rows) {
    if (row.cells.length !== 2) throw new UsageError(`${where} line ${row.line}: expected 2 cells (sku, reason)`)
    const sku = parseSku(row.cells[skuAt])
    if (!sku.ok) throw new UsageError(`${where} line ${row.line}: ${sku.reason}`)
    const reason = row.cells[reasonAt].normalize('NFC').replace(/\r\n?/g, '\n').trim()
    if (reason === '') throw new UsageError(`${where} line ${row.line}: an exclusion needs a written reason`)
    const seen = reasons.get(sku.key)
    if (seen !== undefined && (seen.reason !== reason || seen.sku !== sku.sku)) throw new UsageError(`${where} line ${row.line}: the same SKU is listed with different reasons or different letter case`)
    reasons.set(sku.key, { sku: sku.sku, reason })
  }
}

/** Reads an operator-supplied file as prepare decodes it: strictly (fatal UTF-8, BOM kept), so invalid UTF-8 is refused here instead of being snapshotted as U+FFFD and failing later in prepare. */
export function readStrictUtf8File(file: string): string {
  let stat
  try { stat = lstatSync(file) } catch (error) { throw new UsageError(`cannot read ${file}: ${error instanceof Error ? error.message : String(error)}`) }
  if (!stat.isFile()) throw new UsageError(`${file} is not a regular file`)
  try {
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(readFileSync(file))
  } catch (error) { throw new UsageError(`cannot read ${file}: ${error instanceof TypeError ? 'it is not valid UTF-8' : error instanceof Error ? error.message : String(error)}`) }
}

export function readImsFile(file: string, dataset: 'ims-tax-rates' | 'ims-fx-rates' | 'non-stock-skus' | 'sku-exclusions'): { dataset: 'ims-tax-rates' | 'ims-fx-rates' | 'non-stock-skus' | 'sku-exclusions'; name: string; text: string } {
  return { dataset, name: `${dataset}.csv`, text: readStrictUtf8File(file) }
}

export async function runQoblexSnapshotCli(argv: string[], io: CliIo, deps: QoblexSnapshotDeps = {}): Promise<number> {
  let args: Args
  try {
    args = parseArgs(argv)
  } catch (error) {
    if (error instanceof UsageError) {
      io.stderr(`first-load-qoblex-snapshot: ${error.message}\n\n${usageText()}`)
      return QOBLEX_SNAPSHOT_EXIT_CODES.USAGE
    }
    throw error
  }
  if (args.help) {
    io.stdout(usageText())
    return QOBLEX_SNAPSHOT_EXIT_CODES.OK
  }
  if (args.verify !== null) return runVerify(args.verify, io)

  const env = deps.env ?? process.env
  const now = deps.now ?? (() => Date.now())
  const out = path.resolve(args.out!)
  let imsFiles: Array<{ dataset: 'ims-tax-rates' | 'ims-fx-rates' | 'non-stock-skus' | 'sku-exclusions'; name: string; text: string }>
  let zeroCostSkus = new Set<string>()
  let zeroCostSha: string | null = null
  let baseUrl: string
  let apiKey: string
  try {
    imsFiles = [
      ...(args.imsTaxRates !== null ? [readImsFile(args.imsTaxRates, 'ims-tax-rates')] : []),
      ...(args.imsFxRates !== null ? [readImsFile(args.imsFxRates, 'ims-fx-rates')] : []),
      ...(args.nonStockSkus !== null ? [readImsFile(args.nonStockSkus, 'non-stock-skus')] : []),
      ...(args.skuExclusions !== null ? [(() => { const file = readImsFile(args.skuExclusions, 'sku-exclusions'); validateSkuExclusionsText(file.text, 'the --sku-exclusions file'); return file })()] : []),
    ]
    if (args.zeroCostSkus !== null) {
      // Same strict decode as the IMS files; the sha is of the decoded text, as for every other dataset (sha256Hex(f.text)).
      const raw = readStrictUtf8File(args.zeroCostSkus)
      zeroCostSkus = new Set(raw.split(/\r?\n/).map((l) => l.trim()).filter((l) => l !== '' && !l.startsWith('#')))
      zeroCostSha = sha256Hex(raw)
    }
    apiKey = (env[QOBLEX_ENV_KEYS.key] ?? '').trim()
    if (apiKey === '') throw new CredentialsError(`${QOBLEX_ENV_KEYS.key} is not set`)
    try {
      baseUrl = normaliseBaseUrl(env[QOBLEX_ENV_KEYS.url]?.trim() || DEFAULT_QOBLEX_ORIGIN)
    } catch (error) {
      throw new CredentialsError(error instanceof Error ? error.message : String(error))
    }
    const allowed = new Set([DEFAULT_QOBLEX_ORIGIN, ...args.allowOrigins.map(originOf)])
    const origin = new URL(baseUrl).origin
    if (!allowed.has(origin)) throw new CredentialsError(`the API origin ${origin} is not on the allowlist (${[...allowed].join(', ')}). Nothing was requested. Pass --allow-origin ${origin} if it is the one you mean.`)
  } catch (error) {
    if (error instanceof UsageError) {
      io.stderr(`first-load-qoblex-snapshot: ${error.message}\n`)
      return QOBLEX_SNAPSHOT_EXIT_CODES.USAGE
    }
    if (error instanceof CredentialsError) {
      io.stderr(`first-load-qoblex-snapshot: ${error.message}\n`)
      return QOBLEX_SNAPSHOT_EXIT_CODES.CREDENTIALS
    }
    throw error
  }

  // The output directory is judged BEFORE anything is requested.
  try {
    if (existsSync(out)) {
      if (!lstatSync(out).isDirectory() || readdirSync(out).length > 0) throw new Error('it exists and is not an empty directory')
    }
  } catch (error) {
    io.stderr(`first-load-qoblex-snapshot: the output directory ${out} is unusable (${error instanceof Error ? error.message : String(error)}); nothing was requested\n`)
    return QOBLEX_SNAPSHOT_EXIT_CODES.OUTPUT_FAILED
  }

  const client = createQoblexClient({ baseUrl, apiKey, transport: deps.transport, sleep: deps.sleep, now: deps.now, minIntervalMs: deps.minIntervalMs })
  const pulledAt = new Date(now()).toISOString()
  let pulled
  try {
    pulled = await pullQoblex(client)
  } catch (error) {
    if (error instanceof QoblexApiError || error instanceof QoblexInconsistentError || error instanceof QoblexReadOnlyError) {
      io.stderr(`first-load-qoblex-snapshot: ${error.message}. Nothing was written.\n`)
      return QOBLEX_SNAPSHOT_EXIT_CODES.REFUSED
    }
    throw error
  }

  const changed = changedDuringPull(pulled.pull, Date.parse(pulledAt))
  if (changed.invalid > 0 || (pulled.pull.variants.length > 0 && changed.variantsWithTimestamp === 0)) {
    io.stderr(`first-load-qoblex-snapshot: the point-in-time check cannot be made (${changed.invalid} timestamp(s) are present but unreadable or have no zone; ${changed.variantsWithTimestamp} of ${pulled.pull.variants.length} variants carry a timestamp). Nothing was written.\n`)
    return QOBLEX_SNAPSHOT_EXIT_CODES.REFUSED
  }
  if (changed.variants > 0 || changed.purchaseOrders > 0) {
    io.stderr(`first-load-qoblex-snapshot: Qoblex changed during the pull (${changed.variants} variant(s) with stock or data changed, ${changed.purchaseOrders} purchase order(s) updated after ${pulledAt}). A snapshot is a point in time: keep Qoblex quiet while it runs. Nothing was written.\n`)
    return QOBLEX_SNAPSHOT_EXIT_CODES.REFUSED
  }

  const snapshot = buildSnapshot({
    pull: pulled.pull, endpoints: pulled.endpoints, pulledAt, asOf: args.asOf ?? londonToday(now()), origin: new URL(baseUrl).origin,
    requests: client.requestCount(), maxPurchaseTaxRate: args.maxPurchaseTaxRate, imsFiles, zeroCostSkus, zeroCostSkusFileSha256: zeroCostSha, deletedVariantsNotListed: pulled.deletedVariantsNotListed,
  })
  const written: string[] = []
  try {
    mkdirSync(out, { recursive: true, mode: 0o700 })
    chmodSync(out, 0o700)
    const all = [...snapshot.files, { name: PROVENANCE_FILE, text: JSON.stringify(snapshot.provenance, null, 2) + '\n' }]
    for (const file of all) {
      const target = path.join(out, file.name)
      mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 })
      writeFileSync(target, file.text, { mode: 0o600, flag: 'wx' })
      written.push(target)
    }
  } catch (error) {
    for (const file of written) rmSync(file, { force: true })
    io.stderr(`first-load-qoblex-snapshot: writing ${out} failed (${error instanceof Error ? error.message : String(error)}); the files this run had created were removed\n`)
    return QOBLEX_SNAPSHOT_EXIT_CODES.OUTPUT_FAILED
  }
  const rows = snapshot.provenance.rows as Record<string, number>
  io.stdout(
    `first-load-qoblex-snapshot: wrote ${out}\n` +
    `  requests ${client.requestCount()} (GET only); ` + pulled.endpoints.map((e) => `${e.path} ${e.records}`).join(', ') + '\n' +
    `  rows: ` + Object.entries(rows).map(([k, v]) => `${k} ${v}`).join(', ') + '\n' +
    `  variants with no product type (the reader refuses each as Unknown, for an owner decision): ${(snapshot.provenance.crossChecks as { unknownProductTypeSkus: string[]; blankCostWithStock: number; untrackedVariants: number; zeroCostSkusUnused: string[] }).unknownProductTypeSkus.length}\n` +
    `  tracked variants with stock and no cost, written with a BLANK cost (the reader refuses each unless listed with --zero-cost-skus): ${(snapshot.provenance.crossChecks as { unknownProductTypeSkus: string[]; blankCostWithStock: number; untrackedVariants: number; zeroCostSkusUnused: string[] }).blankCostWithStock}; untracked variants written as non-inventory: ${(snapshot.provenance.crossChecks as { unknownProductTypeSkus: string[]; blankCostWithStock: number; untrackedVariants: number; zeroCostSkusUnused: string[] }).untrackedVariants}\n` +
    `  soft-deleted variants the API counts but never lists (not loaded, like the export's Deleted state): ${pulled.deletedVariantsNotListed}\n` +
    ((snapshot.provenance.crossChecks as { unknownProductTypeSkus: string[]; blankCostWithStock: number; untrackedVariants: number; zeroCostSkusUnused: string[] }).zeroCostSkusUnused.length > 0 ? `  WARNING: ${(snapshot.provenance.crossChecks as { unknownProductTypeSkus: string[]; blankCostWithStock: number; untrackedVariants: number; zeroCostSkusUnused: string[] }).zeroCostSkusUnused.length} SKU(s) in the --zero-cost-skus list matched no variant with stock and no cost: ${(snapshot.provenance.crossChecks as { unknownProductTypeSkus: string[]; blankCostWithStock: number; untrackedVariants: number; zeroCostSkusUnused: string[] }).zeroCostSkusUnused.join(', ')}\n` : '') +
    ((snapshot.provenance.crossChecks as { openOrdersWithoutTotal: number }).openOrdersWithoutTotal > 0 ? `  WARNING: ${(snapshot.provenance.crossChecks as { openOrdersWithoutTotal: number }).openOrdersWithoutTotal} open purchase order(s) have no total or no exchange rate from Qoblex, so their lines and cost lines were NOT checked against it\n` : '') +
    `  next: npm run first-load:prepare -- --manifest ${path.join(out, MANIFEST_FILE)} --dry-run\n`,
  )
  return QOBLEX_SNAPSHOT_EXIT_CODES.OK
}
