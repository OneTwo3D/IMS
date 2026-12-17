/**
 * THE QOBLEX SOURCE: an operator-supplied EXPORT DIRECTORY, read once per run, for items R2, R5, R7, R8 and R14.
 *
 * Qoblex is the incumbent system and has no API the pack may call (plan F7): the owner supplies a weekly export as files (owner decision
 * D9). This module decides what a read of those files PROVES. A part of the export (the stock, the products) is returned only when every
 * condition below holds; any other state is a closed reason and NO rows at all (a partial list is never handed to a comparison):
 *
 *   - THE DIRECTORY AND EVERY FILE ARE TRUSTED: the directory and each ancestor are real directories only root or the running account can
 *     modify, and each file is a regular file (a symlink is never followed) owned by root or the running account and not writable by group
 *     or others (lib/ops/published-report.ts, the policy every other input of the pack is read under). A file name in the manifest is a
 *     plain name inside the directory: no path, no leading dot.
 *   - EVERY FILE IS READ ONCE, and its sha256 is taken on the same bytes that are parsed. The manifest DECLARES each file's sha256 and a
 *     file whose bytes hash to anything else (a copy still in progress, an edited file) is unreadable. The digests are held in the result
 *     (`files`); the pack's report format has no field for them, so they are not published (stated limit).
 *   - THE MANIFEST IS CLOSED: an unknown key anywhere, a missing key, a repeated file or location, a name that is not a plain token, or a
 *     version other than 1 is unreadable. It declares `exportedAt` (an instant, UTC), `asOf` (the cycle date the export shows), the base
 *     currency (GBP only) and every LOCATION the export may contain with its IMS warehouse code, its company and whether it is a 3PL's.
 *   - THE COLUMN MAP IS NOT THE OPERATOR'S. A manifest may name a column map only if its bytes are exactly the repository's native Qoblex map
 *     (qoblex-native-map.ts, which lists every transform in it); anything else is COLUMN_MAP_NOT_NATIVE. With no column map the file must
 *     be in the canonical layout, which has no transform at all.
 *   - THE INCOMING REPORT (R7, R8) is a fourth part, `purchaseOrders`: its column map is REQUIRED and is the repository's native incoming-stock map
 *     (the foreign exchange source of the export side is written into it), and it declares the prefix the first load gave the IMS purchase-order
 *     references. Its lines must be open, internally consistent and unique per (order, SKU) (purchaseOrdersOf); an empty report is legal and is
 *     the only part that may be empty.
 *   - EVERY DATA ROW IS ACCOUNTED FOR: a rejected row makes the part unreadable. The native map does skip and drop rows (a Deleted product, a kit or
 *     non-inventory item that holds no stock, a ghost row of a SKU that also has a typed row), and none of it is silent: the ingest counts every
 *     skipped row (rowsSkipped) and notes every ghost row and every blank-read-as-zero row (`evidence`, below), and the items list them. A ghost row
 *     that carries a NON-ZERO quantity makes its part unreadable (QOBLEX_GHOST_STOCK): the pack never discards stock it was shown. Only blank lines
 *     (no cell) are uncounted; zero-quantity rows are kept here and dropped by R2/R5 on both sides.
 *   - THE FIRST LOAD'S SKU RENAMES are an optional fourth input (`skuRenames`, a canonical fromSku,toSku,reason file with a declared digest, the same
 *     list the first load was run with). IMS holds the renamed SKU and the export the source one, so without the list every rename would be a standing
 *     R14 and stock discrepancy. The list is judged by the first load's own rules (lib/first-load/sku-renames.ts) and applied to the stock, products
 *     and incoming parts; a list the rules refuse makes all three unreadable (SKU_RENAMES_REFUSED), and every rename applied is listed in the evidence.
 *   - THE OWNER'S ACCEPTED GHOSTS are an optional input (`acceptedGhosts`, a `sku,cell,quantity,reason` file with a declared digest; accepted-ghosts.ts). A ghost row
 *     that holds stock whose SKU AND quantities all equal the entries listed for that SKU no longer makes the part unreadable: it is listed in the evidence as an
 *     accepted ghost. Any quantity that differs, and any ghost not listed, is QOBLEX_GHOST_STOCK as before. An unusable list is ACCEPTED_GHOSTS_REFUSED on the
 *     stock and products parts.
 *   - THE EXPORT IS PARSED BY THE FIRST-LOAD INGEST (lib/first-load/ingest.ts), not by a parser of its own: a malformed header, a rejected
 *     row, an unknown or repeated location, a SKU that is not a valid SKU, a non-decimal quantity (a negative one is data: an oversold position is compared as it is), a repeated (SKU, location)
 *     that is not told apart by distinct lot references, an empty file: each makes that part unreadable.
 *   - THE EXPORT IS FRESH: for the cycle date of the run (asOf equal to --as-of), exported after that day ended, not in the future, and
 *     no older than the weekly cadence (QOBLEX_EXPORT_STALE otherwise).
 *
 * UNVERIFIED (U10): nothing in a Qoblex file proves when it was exported, so `exportedAt` is the operator's declaration. The pack checks
 * that the declaration is consistent with the run, not that it is true.
 */

import { createHash } from 'node:crypto'
import path from 'node:path'

import { ingestDataset, InputError, parseColumnMap, type DatasetMapping, type IngestedDataset } from '@/lib/first-load/ingest'
import { planSkuRenames, type SkuRenamePlan } from '@/lib/first-load/sku-renames'
import { parseCsvStrict } from '@/lib/first-load/csv'
import { PRODUCT_TYPES } from '@/lib/first-load/spec'
import { idToken, parseSku } from '@/lib/first-load/validate'
import { QOBLEX_NATIVE_COLUMN_MAP, QOBLEX_NATIVE_PO_API_COLUMN_MAP, QOBLEX_NATIVE_PO_COLUMN_MAP } from '@/lib/reconciliation-pack/qoblex-native-map'
import { DuplicateMemberError, parseJsonNoDuplicates } from '@/lib/ops/strict-json'
import { checkAncestors, readTrustedRegularFileBytes } from '@/lib/ops/published-report'
import { parseDecimalStrict } from '@/lib/reconciliation-pack/compare'
import { AcceptedGhostsRefused, emptyAcceptedGhosts, matchAcceptedGhost, parseAcceptedGhosts, type AcceptedGhostList, type GhostCell } from '@/lib/reconciliation-pack/accepted-ghosts'
import {
  PACK_CADENCE_MAX_AGE_MS,
  QOBLEX_BASE_CURRENCY,
  QOBLEX_FILE_NAME_RE,
  QOBLEX_MANIFEST_FILE,
  QOBLEX_MANIFEST_VERSION,
  QOBLEX_MAX_FILE_BYTES,
  QOBLEX_MAX_LOCATIONS,
  QOBLEX_NAME_RE,
  QOBLEX_PO_KEY_PREFIX_RE,
  QOBLEX_PO_NUMBER_RE,
  type PackReasonCode,
} from '@/lib/reconciliation-pack/constants'

export type QoblexLocation = { code: string; company: string; threePl: boolean }
/** One stock row of the export (a lot, or the one row of a SKU in a location). Quantities and costs are plain decimals as written. */
export type QoblexLot = { sku: string; location: string; qty: string; unitCost: string | null; currency: string; fxRateToBase: string; lotRef: string }
export type QoblexProduct = { sku: string; type: string }
/**
 * One line of the export's Incoming (open purchase order) report, as written: the Qoblex order number, the SKU, the supplier, and the
 * quantities and the unit price in the order's own currency. The report carries no currency or rate: the currency is the one IMS recorded on
 * the matched purchase order and the rate is the central fx_rates row (purchase-order-items.ts).
 */
export type QoblexPoLine = { orderKey: string; sku: string; supplier: string; qtyOrdered: string; qtyReceived: string; unitCostForeign: string; /** The per-line Discount (%) as a plain decimal in 0-100; blank is '0'. Judged only on a line with a quantity outstanding. */ lineDiscountPercent: string }
/** `keyPrefix` is what the first load put in front of a Qoblex order number to make the IMS purchase-order reference (the manifest's declaration; it only maps identities and never narrows a population). */
export type QoblexPurchaseOrders = { keyPrefix: string; lines: QoblexPoLine[] }
/** What one read of a native report did that changes or hides a row: the counts and the SKUs, never silently. */
export type QoblexDatasetEvidence = {
  /** Rows the native map's closed skip lists left out, by the value that skipped them (`ghost row dropped` included). */
  rowsSkipped: Record<string, number>
  /** Ghost rows dropped, with their quantity cell as written. One that holds stock and is not `accepted` makes the part unreadable (QOBLEX_GHOST_STOCK), so a listed one is zero, blank or accepted. */
  ghostRows: Array<{ sku: string; quantity: string; /** present only on a ghost holding stock that the owner's accepted-ghost list covers, exactly: the non-zero quantities accepted (`TOTAL` or a warehouse code) */ accepted?: GhostCell[]; /** the non-blank warehouse cells as written (`CODE=value; ...`) */ cells: string; /** total AND every warehouse cell blank or zero */ zero: boolean }>
  /** SKUs read as 0 on hand because the total was blank and every warehouse cell was blank or zero (BLANK_STOCK_AS_ZERO). */
  blankAsZero: string[]
}
export type QoblexReadEvidence = {
  stock: QoblexDatasetEvidence
  products: QoblexDatasetEvidence
  /** The first load's SKU renames applied to this read: `cells` is how many SKU cells they changed across the three parts; a rename that changed none is `unused`. */
  skuRenames: Array<{ from: string; to: string; cells: number }>
  /** The digest of the renames list the manifest names (checked against the bytes read); absent/null when the manifest names none. R14 compares it with the one the first load recorded at apply. */
  skuRenamesSha256?: string | null
  /** The digest of the accepted-ghost list the manifest names (checked against the bytes read); absent/null when it names none. */
  acceptedGhostsSha256?: string | null
  /** SKUs of the accepted-ghost list that matched no ghost row of the stock or products part (stale or mistyped entries, or a quantity that changed): reported, never judged. */
  acceptedGhostsUnused?: string[]
}
export const emptyQoblexEvidence = (): QoblexReadEvidence => ({ stock: { rowsSkipped: {}, ghostRows: [], blankAsZero: [] }, products: { rowsSkipped: {}, ghostRows: [], blankAsZero: [] }, skuRenames: [] })
export type QoblexPart<T> = { ok: true; value: T } | { ok: false; reason: PackReasonCode }
export type QoblexExport = {
  exportedAt: string
  asOf: string
  locations: QoblexLocation[]
  stock: QoblexPart<QoblexLot[]>
  products: QoblexPart<QoblexProduct[]>
  purchaseOrders: QoblexPart<QoblexPurchaseOrders>
  /** Every file read, once, with the sha256 of the bytes that were parsed. */
  files: Array<{ name: string; sha256: string }>
  /** What the read skipped, dropped, read as zero or renamed: listed by the items, never silent. */
  evidence: QoblexReadEvidence
}
export type QoblexRead = { ok: true; value: QoblexExport } | { ok: false; reason: PackReasonCode }

/** What R2, R5, R7, R8 and R14 hold: one read per run, shared. */
export interface QoblexSource { read(): Promise<QoblexRead> }

class Unreadable extends Error {
  constructor(readonly reason: PackReasonCode) { super(reason) }
}
const bad = (reason: PackReasonCode = 'SOURCE_UNREADABLE'): never => { throw new Unreadable(reason) }

const SHA256_RE = /^[0-9a-f]{64}$/
const ISO_UTC_RE = /^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}(?:\.[0-9]{1,3})?Z$/
const DATE_RE = /^[0-9]{4}-[0-9]{2}-[0-9]{2}$/
const DAY_MS = 86_400_000

const NATIVE_MAP_SHA256 = createHash('sha256').update(QOBLEX_NATIVE_COLUMN_MAP).digest('hex')
const NATIVE_PO_MAP_SHA256 = createHash('sha256').update(QOBLEX_NATIVE_PO_COLUMN_MAP).digest('hex')
const NATIVE_PO_API_MAP_SHA256 = createHash('sha256').update(QOBLEX_NATIVE_PO_API_COLUMN_MAP).digest('hex')

type Reference = { file: string; sha256: string }
type PartSpec = { file: string; sha256: string; columnMap: Reference | null }
type PoSpec = PartSpec & { keyPrefix: string }
type Manifest = { exportedAt: string; asOf: string; locations: QoblexLocation[]; stock: PartSpec | null; products: PartSpec | null; purchaseOrders: PoSpec | null; skuRenames: Reference | null; acceptedGhosts: Reference | null }

function record(value: unknown, keys: readonly string[], required: readonly string[]): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value) || Object.getPrototypeOf(value) !== Object.prototype) return bad()
  const r = value as Record<string, unknown>
  for (const key of Object.keys(r)) if (!keys.includes(key)) return bad()
  for (const key of required) if (!Object.prototype.hasOwnProperty.call(r, key)) return bad()
  return r
}

function reference(value: unknown): Reference {
  const r = record(value, ['file', 'sha256'], ['file', 'sha256'])
  if (typeof r.file !== 'string' || !QOBLEX_FILE_NAME_RE.test(r.file) || r.file === QOBLEX_MANIFEST_FILE) return bad()
  if (typeof r.sha256 !== 'string' || !SHA256_RE.test(r.sha256)) return bad()
  return { file: r.file, sha256: r.sha256 }
}

function partSpec(value: unknown): PartSpec {
  const r = record(value, ['file', 'sha256', 'columnMap'], ['file', 'sha256'])
  const data = reference({ file: r.file, sha256: r.sha256 })
  return { ...data, columnMap: r.columnMap === undefined ? null : reference(r.columnMap) }
}

/** The purchase-order part: a data file, the native map (required: the foreign exchange source is in it) and the prefix the first load gave the IMS references. */
function poSpec(value: unknown): PoSpec {
  const r = record(value, ['file', 'sha256', 'columnMap', 'keyPrefix'], ['file', 'sha256', 'columnMap', 'keyPrefix'])
  if (typeof r.keyPrefix !== 'string' || !QOBLEX_PO_KEY_PREFIX_RE.test(r.keyPrefix)) return bad('NO_POPULATION_RECORD')
  return { ...partSpec({ file: r.file, sha256: r.sha256, columnMap: r.columnMap }), keyPrefix: r.keyPrefix }
}

function calendarDate(value: unknown): string {
  if (typeof value !== 'string' || !DATE_RE.test(value)) return bad()
  const parsed = new Date(`${value}T00:00:00.000Z`)
  if (Number.isNaN(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== value) return bad()
  return value
}

/** The manifest, strictly. Total in the sense that anything wrong throws an Unreadable and nothing else. */
export function parseQoblexManifest(text: string): Manifest {
  let raw: unknown
  // A member named twice (two threePl on a location, say) is a manifest that says two things: refused whole (lib/ops/strict-json.ts).
  try { raw = parseJsonNoDuplicates(text) } catch (error) { return bad(error instanceof DuplicateMemberError ? 'MANIFEST_INCONSISTENT' : 'SOURCE_UNREADABLE') }
  const r = record(raw, ['formatVersion', 'exportedAt', 'asOf', 'baseCurrency', 'locations', 'stock', 'products', 'purchaseOrders', 'skuRenames', 'acceptedGhosts'], ['formatVersion', 'exportedAt', 'asOf', 'baseCurrency', 'locations'])
  if (r.formatVersion !== QOBLEX_MANIFEST_VERSION) return bad()
  if (r.baseCurrency !== QOBLEX_BASE_CURRENCY) return bad('CURRENCY_UNKNOWN')
  if (typeof r.exportedAt !== 'string' || !ISO_UTC_RE.test(r.exportedAt) || Number.isNaN(Date.parse(r.exportedAt))) return bad()
  const asOf = calendarDate(r.asOf)
  if (!Array.isArray(r.locations) || r.locations.length === 0 || r.locations.length > QOBLEX_MAX_LOCATIONS) return bad('NO_POPULATION_RECORD')
  const codes = new Set<string>()
  const locations = r.locations.map((entry): QoblexLocation => {
    const e = record(entry, ['code', 'company', 'threePl'], ['code', 'company', 'threePl'])
    if (typeof e.code !== 'string' || !QOBLEX_NAME_RE.test(e.code) || typeof e.company !== 'string' || !QOBLEX_NAME_RE.test(e.company) || typeof e.threePl !== 'boolean') return bad('NO_POPULATION_RECORD')
    if (codes.has(e.code)) return bad('DUPLICATE_KEY')
    codes.add(e.code)
    return { code: e.code, company: e.company, threePl: e.threePl }
  })
  const stock = r.stock === undefined ? null : partSpec(r.stock)
  const products = r.products === undefined ? null : partSpec(r.products)
  const purchaseOrders = r.purchaseOrders === undefined ? null : poSpec(r.purchaseOrders)
  const skuRenames = r.skuRenames === undefined ? null : reference(r.skuRenames)
  const acceptedGhosts = r.acceptedGhosts === undefined ? null : reference(r.acceptedGhosts)
  // `TOTAL` names the total cell in the accepted-ghost list: a location of that name could not be told from it.
  if (acceptedGhosts !== null && locations.some((l) => l.code === 'TOTAL')) return bad('MANIFEST_INCONSISTENT')
  // ONE FILE, ONE CLAIM. Every reference to a file, a data file or a column map, in any part, is gathered. A file name is judged
  // CASE-INSENSITIVELY (two names that differ only in case could be one file on a case-folding file system, so they are refused, not
  // guessed apart); every reference to it must spell it identically and declare the same sha256. A file is never both a data file and a
  // column map. A data file shared by the two parts (the native stock report feeds both datasets) must be shared with the same column map.
  // Any contradiction rejects the WHOLE manifest, so no part is used on a manifest that claims two things about the same bytes.
  const refs: Array<{ file: string; sha256: string; role: 'data' | 'map' }> = []
  for (const part of [stock, products, purchaseOrders]) {
    if (part === null) continue
    refs.push({ file: part.file, sha256: part.sha256, role: 'data' })
    if (part.columnMap) refs.push({ file: part.columnMap.file, sha256: part.columnMap.sha256, role: 'map' })
  }
  // The rename list is its own file: a file that is also a part or a column map would be read as two different things.
  if (skuRenames !== null) {
    if (refs.some((ref) => ref.file.toLowerCase() === skuRenames.file.toLowerCase())) return bad('MANIFEST_INCONSISTENT')
    refs.push({ file: skuRenames.file, sha256: skuRenames.sha256, role: 'data' })
  }
  // The accepted-ghost list is its own file as well.
  if (acceptedGhosts !== null) {
    if (refs.some((ref) => ref.file.toLowerCase() === acceptedGhosts.file.toLowerCase())) return bad('MANIFEST_INCONSISTENT')
    refs.push({ file: acceptedGhosts.file, sha256: acceptedGhosts.sha256, role: 'data' })
  }
  const byName = new Map<string, (typeof refs)[number]>()
  for (const ref of refs) {
    const seen = byName.get(ref.file.toLowerCase())
    if (seen === undefined) { byName.set(ref.file.toLowerCase(), ref); continue }
    if (seen.file !== ref.file || seen.sha256 !== ref.sha256 || seen.role !== ref.role) return bad('MANIFEST_INCONSISTENT')
  }
  if (stock !== null && products !== null && stock.file === products.file) {
    const a = stock.columnMap
    const b = products.columnMap
    if ((a === null) !== (b === null) || (a !== null && b !== null && (a.file !== b.file || a.sha256 !== b.sha256))) return bad('MANIFEST_INCONSISTENT')
  }
  // The incoming report is its own file: sharing the stock report's file would read one set of bytes as two different reports.
  if (purchaseOrders !== null && [stock, products].some((other) => other !== null && other.file.toLowerCase() === purchaseOrders.file.toLowerCase())) return bad('MANIFEST_INCONSISTENT')
  return { exportedAt: r.exportedAt, asOf, locations, stock, products, purchaseOrders, skuRenames, acceptedGhosts }
}

/**
 * Whether the export is usable for THIS run; null when it is. The checks are on the declaration the manifest makes (U10), not on any
 * property of the files.
 */
export function qoblexStaleness(manifest: Pick<Manifest, 'exportedAt' | 'asOf'>, runAsOf: string, now: Date): PackReasonCode | null {
  if (manifest.asOf !== runAsOf) return 'QOBLEX_EXPORT_STALE'
  const exported = Date.parse(manifest.exportedAt)
  const dayEnd = Date.parse(`${runAsOf}T00:00:00.000Z`) + DAY_MS
  if (exported < dayEnd) return 'QOBLEX_EXPORT_STALE'
  const current = now.getTime()
  if (!Number.isFinite(current) || exported > current) return 'QOBLEX_EXPORT_STALE'
  if (current - exported > PACK_CADENCE_MAX_AGE_MS.weekly) return 'QOBLEX_EXPORT_STALE'
  return null
}

type Files = { read(ref: Reference): Buffer; list: Array<{ name: string; sha256: string }> }

/** Reads each named file ONCE (a second request for the same name returns the first bytes), checking its declared digest. */
function fileReader(dir: string): Files {
  const cache = new Map<string, { bytes: Buffer; sha256: string }>()
  const list: Array<{ name: string; sha256: string }> = []
  return {
    list,
    read(ref) {
      const cached = cache.get(ref.file)
      if (cached) {
        if (cached.sha256 !== ref.sha256) return bad()
        return cached.bytes
      }
      let bytes: Buffer
      try { bytes = readTrustedRegularFileBytes(path.join(dir, ref.file), QOBLEX_MAX_FILE_BYTES) } catch { return bad() }
      const sha256 = createHash('sha256').update(bytes).digest('hex')
      if (sha256 !== ref.sha256) return bad()
      cache.set(ref.file, { bytes, sha256 })
      list.push({ name: ref.file, sha256 })
      return bytes
    },
  }
}

/** A cell that is already exactly what the pack will compare: nothing the ingest or parseSku would trim, normalise or refuse. */
const FORBIDDEN_IDENTITY = /[\u0000-\u001f\u007f\u00a0\u200b-\u200d\u2060\ufeff]/
const identityCellIsCanonical = (cell: string): boolean => cell !== '' && cell === cell.trim() && cell === cell.normalize('NFC') && !FORBIDDEN_IDENTITY.test(cell)

/**
 * THE IDENTITIES THE PACK COMPARES ARE THE EXACT TEXT OF THE FILE. The ingest trims and NFC-normalises every cell (and upper-cases a warehouse
 * code), and parseSku does it again, so a SKU written ` A` or in a non-NFC spelling would arrive as `A` and could match a system holding `A`.
 * The same bytes are therefore read again, raw, and EVERY data row's SKU cell (and, in the canonical layout, warehouse code cell) must already
 * be canonical: no outer whitespace, already NFC, no control, zero-width or no-break character, and a warehouse code already upper-case. One
 * that is not makes the part unreadable (IDENTITY_NOT_CANONICAL); nothing is compared in its transformed form. In the native layout the
 * warehouse code is the pinned map's own, never file text. Quantities and costs are the one thing the ingest may normalise: surrounding
 * whitespace is dropped, and the value must then be a plain decimal (no locale formatting, comma, exponent or sign other than a minus), so a
 * padded number has one unambiguous value.
 */
function assertRawIdentities(bytes: Uint8Array, dataset: 'stock-lots' | 'products' | 'purchase-order-lines', mapping: DatasetMapping | null): void {
  let text: string
  try { text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes) } catch { return bad() }
  const parsed = parseCsvStrict(text, mapping?.delimiter ?? ',')
  let header = parsed.header
  let records = parsed.rows
  if (mapping !== null && mapping.rowsAboveHeader === 1) {
    if (records.length === 0) return bad()
    header = records[0]!.cells
    records = records.slice(1)
  }
  header = header.map((name) => name.normalize('NFC').trim())
  const columns: Array<{ index: number; upper: boolean }> = []
  const find = (name: string, upper: boolean): void => {
    const index = header.indexOf(name)
    if (index < 0 || header.lastIndexOf(name) !== index) return bad()
    columns.push({ index, upper })
  }
  find(mapping === null ? 'sku' : mapping.columns.sku ?? '', false)
  // The order number is an identity too (R7 and R8 match purchase orders by it): its cell must already be the exact text the pack compares.
  if (dataset === 'purchase-order-lines') find(mapping === null ? 'orderKey' : mapping.columns.orderKey ?? '', false)
  if (mapping === null && dataset === 'stock-lots') find('warehouseCode', true)
  for (const record of records) {
    if (record.cells.length !== header.length) continue
    if (record.cells.every((cell) => cell.trim() === '')) continue
    for (const { index, upper } of columns) {
      const cell = record.cells[index]!
      if (!identityCellIsCanonical(cell) || (upper && cell !== cell.toUpperCase())) return bad('IDENTITY_NOT_CANONICAL')
    }
  }
}

const isZeroQuantity = (quantity: string): boolean => quantity.trim() === '' || (parseDecimalStrict(quantity.trim())?.isZero() ?? false)

/** Reads what a native ingest skipped, dropped or read as zero into the run's evidence (before any later check can refuse the part, so a refused part is still explained). */
function collectEvidence(dataset: 'stock-lots' | 'products', out: IngestedDataset, evidence: QoblexReadEvidence, accepted: AcceptedGhostList, matched: Set<string>): void {
  const consumed = new Set<string>()
  const into = dataset === 'stock-lots' ? evidence.stock : evidence.products
  for (const [kind, count] of Object.entries(out.rowsSkipped)) into.rowsSkipped[kind] = (into.rowsSkipped[kind] ?? 0) + count
  for (const note of out.notes ?? []) {
    if (note.code === 'GHOST_ROW_DROPPED' && note.sku !== undefined) {
      const ghost = { sku: note.sku, quantity: note.quantity ?? '', cells: note.cells ?? '', zero: note.zero ?? isZeroQuantity(note.quantity ?? '') }
      // A ghost that holds stock is accepted only on the owner's exact, per-quantity entry (accepted-ghosts.ts); the products part reads the total alone.
      const covered = ghost.zero ? null : matchAcceptedGhost(accepted, ghost, dataset === 'products', consumed)
      if (covered !== null) matched.add(ghost.sku)
      into.ghostRows.push(covered === null ? ghost : { ...ghost, accepted: covered })
    }
    if (note.code === 'BLANK_STOCK_AS_ZERO' && note.sku !== undefined) into.blankAsZero.push(note.sku)
  }
}

function ingest(dataset: 'stock-lots' | 'products' | 'purchase-order-lines', spec: PartSpec, files: Files, evidence: QoblexReadEvidence, accepted: AcceptedGhostList, matched: Set<string>): IngestedDataset {
  const bytes = files.read({ file: spec.file, sha256: spec.sha256 })
  let mapping = null
  if (dataset === 'purchase-order-lines' && spec.columnMap === null) return bad('COLUMN_MAP_NOT_NATIVE')
  if (spec.columnMap !== null) {
    // The column map is operator input and must not decide what is compared (rename, replace, fix or skip a value): only the repository's own
    // native map is accepted, by the digest of the bytes read, and it is the pack's own copy that is parsed (qoblex-native-map.ts).
    const mapBytes = files.read(spec.columnMap)
    const digest = createHash('sha256').update(mapBytes).digest('hex')
    // The incoming report has two native layouts: the hand export, and the API snapshot's (one more column, `Ship To`, which the pack ignores).
    let pinned = QOBLEX_NATIVE_COLUMN_MAP
    if (dataset === 'purchase-order-lines') {
      if (digest === NATIVE_PO_MAP_SHA256) pinned = QOBLEX_NATIVE_PO_COLUMN_MAP
      else if (digest === NATIVE_PO_API_MAP_SHA256) pinned = QOBLEX_NATIVE_PO_API_COLUMN_MAP
      else return bad('COLUMN_MAP_NOT_NATIVE')
    } else if (digest !== NATIVE_MAP_SHA256) return bad('COLUMN_MAP_NOT_NATIVE')
    mapping = parseColumnMap(pinned, 'native').datasets[dataset] ?? null
    if (mapping === null) return bad()
  }
  const out = ingestDataset(dataset, bytes, spec.file, mapping)
  if (dataset !== 'purchase-order-lines') collectEvidence(dataset, out, evidence, accepted, matched)
  assertRawIdentities(bytes, dataset, mapping)
  // Nothing rejected, nothing set aside unaccounted, and not empty: a file that yields no rows says nothing about the stock.
  // EVERY data row is accounted for: none rejected, and the records read are exactly the rows kept. Every row the native map skips or drops is COUNTED by
  // the ingest (rowsSkipped, notes) and listed in the evidence, never silent. Blank lines are the one thing not counted: a blank line carries no cell, so
  // no stock or product is hidden by it.
  // The incoming report alone may be empty (no order is incoming): the header check of the ingest still proved it is that report, and R7 and R8
  // pass on it only on a named proof that also needs IMS to hold no open order.
  if (out.rejected.length > 0 || out.recordsRead !== out.rows.length || (out.rows.length === 0 && dataset !== 'purchase-order-lines')) return bad()
  // A ghost row is dropped, and the ingest reports its quantity and warehouse cells. A ghost is zero only when the total AND every warehouse cell is
  // blank or zero (a total of 0 over MIL1 +5 / CAMBRIDGE -5 is stock). A ghost holding stock is stock the pack was shown and would discard: the part is
  // inconclusive, never read without it (and first load and pack would otherwise agree on the loss by construction) unless the owner accepted exactly that
  // ghost, SKU and quantities, in the accepted-ghost list (collectEvidence marks it `accepted`).
  if (dataset !== 'purchase-order-lines' && (dataset === 'stock-lots' ? evidence.stock : evidence.products).ghostRows.some((ghost) => !ghost.zero && ghost.accepted === undefined)) return bad('QOBLEX_GHOST_STOCK')
  return out
}

/** The owner's accepted-ghost list, read once with its digest checked on the bytes read; a list that is not exactly the layout is ACCEPTED_GHOSTS_REFUSED. */
function acceptedGhostsOf(reference: Reference, files: Files, evidence: QoblexReadEvidence): AcceptedGhostList {
  const bytes = files.read(reference)
  let list: AcceptedGhostList
  try { list = parseAcceptedGhosts(bytes) } catch (error) { return error instanceof AcceptedGhostsRefused ? bad('ACCEPTED_GHOSTS_REFUSED') : bad() }
  evidence.acceptedGhostsSha256 = reference.sha256
  return list
}

type Settled<T> = { ok: true; value: T } | { ok: false; error: unknown }
const settle = <T>(run: () => T): Settled<T> => { try { return { ok: true, value: run() } } catch (error) { return { ok: false, error } } }
const unsettle = <T>(result: Settled<T>): T => { if (!result.ok) throw result.error; return result.value }

type RawSets = Partial<Record<'stock-lots' | 'products' | 'purchase-order-lines', Settled<IngestedDataset>>>
type Renames = { plan: SkuRenamePlan } | null

/**
 * The first load's SKU renames, judged by the first load's own rules (lib/first-load/sku-renames.ts) against the SKUs the three parts hold. A rename whose
 * fromSku is in none of them is allowed (it may name a SKU only a dataset the pack does not read holds) and is reported as unused; every other refusal
 * (a bad SKU, no reason, a chain, a duplicate, a target that already exists, a header that is not the canonical one) makes the list unusable, and so does any
 * named part that failed to read (the list could not be judged against it). What each rename changed is counted into the evidence.
 */
function renamesOf(reference: Reference, files: Files, raw: RawSets, evidence: QoblexReadEvidence): { plan: SkuRenamePlan } {
  const bytes = files.read(reference)
  // A renames file whose header is not the canonical one is a refused list, not an unreadable file (the closed reason the docs name).
  let list: IngestedDataset
  try { list = ingestDataset('sku-renames', bytes, reference.file, null) } catch (error) { return error instanceof InputError ? bad('SKU_RENAMES_REFUSED') : bad() }
  // The list is judged against what the parts hold, so every named part must have been read: a part that failed holds nothing to judge it against, and a
  // rename whose SKUs sat only in that part would read as unused (cells 0) instead of being refused.
  // The part's own reason is carried (a ghost that holds stock stays QOBLEX_GHOST_STOCK), not a misleading SKU_RENAMES_REFUSED.
  for (const result of Object.values(raw)) {
    if (!result.ok) return bad(result.error instanceof Unreadable ? result.error.reason : 'SOURCE_UNREADABLE')
  }
  if (list.rejected.length > 0 || list.recordsRead !== list.rows.length) return bad('SKU_RENAMES_REFUSED')
  const present = new Map<string, Set<string>>()
  const readSets = (Object.entries(raw) as Array<['stock-lots' | 'products' | 'purchase-order-lines', Settled<IngestedDataset>]>).flatMap(([name, result]) => (result.ok ? [[name, result.value] as const] : []))
  for (const [name, data] of readSets) {
    for (const row of data.rows) {
      const parsed = parseSku(row.values.sku ?? '')
      if (parsed.ok) present.set(parsed.key, (present.get(parsed.key) ?? new Set<string>()).add(name))
    }
  }
  const plan = planSkuRenames(list.rows, present, { fromMayBeAbsent: true })
  if (plan.refusals.length > 0) return bad('SKU_RENAMES_REFUSED')
  const cells = new Map<string, number>()
  for (const [, data] of readSets) {
    for (const row of data.rows) {
      const parsed = parseSku(row.values.sku ?? '')
      if (parsed.ok && plan.accepted.has(parsed.key)) cells.set(parsed.key, (cells.get(parsed.key) ?? 0) + 1)
    }
  }
  evidence.skuRenamesSha256 = reference.sha256
  for (const item of plan.accepted.values()) evidence.skuRenames.push({ from: item.from, to: item.to, cells: cells.get(item.fromKey) ?? 0 })
  return { plan }
}

/** One dataset as the pack compares it: ingested, with the first load's renames applied to its SKU cells. */
function datasetOf(name: 'stock-lots' | 'products' | 'purchase-order-lines', raw: RawSets, renames: Settled<Renames>): IngestedDataset {
  const out = unsettle(raw[name] ?? { ok: false, error: new Unreadable('SOURCE_UNREADABLE') })
  const applied = unsettle(renames)
  if (applied === null || applied.plan.accepted.size === 0) return out
  return {
    ...out,
    rows: out.rows.map((row) => {
      const parsed = parseSku(row.values.sku ?? '')
      const item = parsed.ok ? applied.plan.accepted.get(parsed.key) : undefined
      return item === undefined ? row : { ...row, values: { ...row.values, sku: item.to } }
    }),
  }
}

function stockOf(ingested: IngestedDataset, locations: readonly QoblexLocation[]): QoblexLot[] {
  const known = new Set(locations.map((l) => l.code))
  const lots = ingested.rows.map((row): QoblexLot => {
    const v = row.values
    const sku = parseSku(v.sku ?? '')
    if (!sku.ok) return bad('BAD_KEY')
    const location = v.warehouseCode ?? ''
    // A location the manifest does not declare is not guessed at: it is a reason to refuse the whole file.
    if (!known.has(location)) return bad('NO_POPULATION_RECORD')
    const qty = parseDecimalStrict(v.qty)
    if (qty === null) return bad('BAD_VALUE')
    const unitCost = v.unitCost === undefined || v.unitCost === '' ? null : v.unitCost
    if (unitCost !== null && parseDecimalStrict(unitCost) === null) return bad('BAD_VALUE')
    const currency = v.currency ?? ''
    if (!/^[A-Z]{3}$/.test(currency)) return bad('CURRENCY_UNKNOWN')
    return { sku: sku.sku, location, qty: v.qty!, unitCost, currency, fxRateToBase: v.fxRateToBase ?? '', lotRef: v.lotRef ?? '' }
  })
  // One SKU in one location is one row, or several lots told apart by DISTINCT, non-blank references (the loader's own rule). Anything else
  // is a repeated identity, never summed.
  const groups = new Map<string, QoblexLot[]>()
  for (const lot of lots) {
    const id = `${lot.sku}\u0001${lot.location}`
    groups.set(id, [...(groups.get(id) ?? []), lot])
  }
  for (const group of groups.values()) {
    if (group.length < 2) continue
    const refs = group.map((lot) => idToken(lot.lotRef))
    if (refs.some((ref) => ref === '') || new Set(refs).size !== refs.length) return bad('DUPLICATE_KEY')
  }
  return lots
}

function productsOf(ingested: IngestedDataset): QoblexProduct[] {
  const products = ingested.rows.map((row): QoblexProduct => {
    const sku = parseSku(row.values.sku ?? '')
    if (!sku.ok) return bad('BAD_KEY')
    const type = row.values.type ?? ''
    if (!(PRODUCT_TYPES as readonly string[]).includes(type)) return bad()
    return { sku: sku.sku, type }
  })
  const seen = new Set<string>()
  for (const product of products) {
    // Two SKUs that differ only in case are one identity to every importer: never both.
    const id = product.sku.toUpperCase()
    if (seen.has(id)) return bad('DUPLICATE_KEY')
    seen.add(id)
  }
  return products
}

const isNonNegativeDecimal = (value: string): boolean => { const d = parseDecimalStrict(value); return d !== null && !d.isNegative() }

/**
 * The Incoming report as the lines it lists. Every line must be an OPEN one (the native map's statuses are Approved and PartiallyReceived, which are OPEN, and Closed, which is dropped, see below), carry a plain non-negative
 * ordered and received quantity with received not above ordered, and a plain non-negative price in the order's own currency. The lines of one order share one supplier (the importer refuses an order that does not). An order number or SKU is the exact text of the file (assertRawIdentities) and an order number
 * is a plain token (QOBLEX_PO_NUMBER_RE); the same (order, SKU) twice, or two order numbers that differ only in case, is DUPLICATE_KEY (never
 * summed, never picked between). Anything else is a closed reason and no line is returned.
 */
function purchaseOrdersOf(spec: PoSpec, ingested: IngestedDataset): QoblexPurchaseOrders {
  // A CLOSED line (the native map's "Closed" status) is a finished one: R7 and R8 compare only open orders, so it is dropped here, BEFORE the
  // duplicate check below (a closed line repeated in the export must not refuse the whole run). Only the exact mapped value CLOSED is dropped; any
  // other status that is not OPEN is still BAD_VALUE, and a duplicate among OPEN lines is still DUPLICATE_KEY.
  const lines = ingested.rows.filter((row) => (row.values.status ?? '') !== 'CLOSED').map((row): QoblexPoLine => {
    const v = row.values
    const sku = parseSku(v.sku ?? '')
    if (!sku.ok) return bad('BAD_KEY')
    const orderKey = v.orderKey ?? ''
    if (!QOBLEX_PO_NUMBER_RE.test(orderKey)) return bad('BAD_KEY')
    if ((v.status ?? '') !== 'OPEN') return bad('BAD_VALUE')
    const qtyOrdered = v.qtyOrdered ?? ''
    const qtyReceived = v.qtyReceived ?? ''
    const price = v.unitCostForeign ?? ''
    if (!isNonNegativeDecimal(qtyOrdered) || !isNonNegativeDecimal(qtyReceived) || !isNonNegativeDecimal(price)) return bad('BAD_VALUE')
    if (parseDecimalStrict(qtyReceived)!.gt(parseDecimalStrict(qtyOrdered)!)) return bad('BAD_VALUE')
    // The per-line discount: blank is 0; on a line with a quantity outstanding it must be a plain decimal from 0 to 100 (anything else is BAD_VALUE, the pack's
    // counterpart of the first-load tool's BAD_DISCOUNT). A fully received line is not compared, so its discount is never judged (an unreadable one is carried as 0).
    const rawDiscount = (v.lineDiscountPercent ?? '').trim()
    let lineDiscountPercent = rawDiscount === '' ? '0' : rawDiscount
    if (parseDecimalStrict(qtyReceived)!.lt(parseDecimalStrict(qtyOrdered)!)) {
      const parsed = parseDecimalStrict(lineDiscountPercent)
      if (parsed === null || parsed.isNegative() || parsed.gt(100)) return bad('BAD_VALUE')
    } else if (parseDecimalStrict(lineDiscountPercent) === null) lineDiscountPercent = '0'
    return { orderKey, sku: sku.sku, supplier: v.supplierName ?? '', qtyOrdered, qtyReceived, unitCostForeign: price, lineDiscountPercent }
  })
  const lineIds = new Set<string>()
  const orderIds = new Map<string, string>()
  const shape = new Map<string, string>()
  for (const line of lines) {
    const lineId = `${line.orderKey}\u0001${line.sku}`
    if (lineIds.has(lineId)) return bad('DUPLICATE_KEY')
    lineIds.add(lineId)
    const folded = line.orderKey.toUpperCase()
    const spelled = orderIds.get(folded)
    if (spelled !== undefined && spelled !== line.orderKey) return bad('DUPLICATE_KEY')
    orderIds.set(folded, line.orderKey)
    const sig = line.supplier
    const seen = shape.get(line.orderKey)
    if (seen !== undefined && seen !== sig) return bad('EXPORT_INCONSISTENT')
    shape.set(line.orderKey, sig)
  }
  return { keyPrefix: spec.keyPrefix, lines }
}

function part<T>(run: () => T): QoblexPart<T> {
  try { return { ok: true, value: run() } } catch (error) {
    if (error instanceof Unreadable) return { ok: false, reason: error.reason }
    return { ok: false, reason: 'SOURCE_UNREADABLE' }
  }
}

/** One full read of the export directory for the cycle date `asOf`. Total: it returns a closed reason for anything it cannot prove. */
export function readQoblexExport(dir: string, asOf: string, now: Date): QoblexRead {
  try {
    const resolved = path.resolve(dir)
    if (checkAncestors(resolved, 'qoblex export directory') !== null) return { ok: false, reason: 'SOURCE_UNREADABLE' }
    const files = fileReader(resolved)
    let manifestBytes: Buffer
    try { manifestBytes = readTrustedRegularFileBytes(path.join(resolved, QOBLEX_MANIFEST_FILE), QOBLEX_MAX_FILE_BYTES) } catch { return { ok: false, reason: 'SOURCE_UNREADABLE' } }
    let text: string
    try { text = new TextDecoder('utf-8', { fatal: true }).decode(manifestBytes) } catch { return { ok: false, reason: 'SOURCE_UNREADABLE' } }
    const manifest = parseQoblexManifest(text)
    const stale = qoblexStaleness(manifest, asOf, now)
    if (stale !== null) return { ok: false, reason: stale }
    // Every part is ingested once, raw; the first load's renames (when the manifest names them) are then judged against what the parts hold and applied.
    const evidence = emptyQoblexEvidence()
    const raw: RawSets = {}
    // The owner's accepted ghosts are read first (the stock and products parts judge their ghost rows against them); an unusable list refuses those two parts.
    const matched = new Set<string>()
    const accepted: Settled<AcceptedGhostList> = manifest.acceptedGhosts === null ? { ok: true, value: emptyAcceptedGhosts() } : settle(() => acceptedGhostsOf(manifest.acceptedGhosts!, files, evidence))
    if (manifest.stock !== null) raw['stock-lots'] = settle(() => ingest('stock-lots', manifest.stock!, files, evidence, unsettle(accepted), matched))
    if (manifest.products !== null) raw.products = settle(() => ingest('products', manifest.products!, files, evidence, unsettle(accepted), matched))
    if (manifest.purchaseOrders !== null) raw['purchase-order-lines'] = settle(() => ingest('purchase-order-lines', manifest.purchaseOrders!, files, evidence, emptyAcceptedGhosts(), matched))
    if (accepted.ok) evidence.acceptedGhostsUnused = [...accepted.value.bySku.keys()].filter((sku) => !matched.has(sku)).sort()
    const renames: Settled<Renames> = manifest.skuRenames === null ? { ok: true, value: null } : settle(() => renamesOf(manifest.skuRenames!, files, raw, evidence))
    const stock = manifest.stock === null ? ({ ok: false, reason: 'SOURCE_UNREADABLE' } as const) : part(() => stockOf(datasetOf('stock-lots', raw, renames), manifest.locations))
    const products = manifest.products === null ? ({ ok: false, reason: 'SOURCE_UNREADABLE' } as const) : part(() => productsOf(datasetOf('products', raw, renames)))
    const purchaseOrders = manifest.purchaseOrders === null ? ({ ok: false, reason: 'SOURCE_UNREADABLE' } as const) : part(() => purchaseOrdersOf(manifest.purchaseOrders!, datasetOf('purchase-order-lines', raw, renames)))
    return { ok: true, value: { exportedAt: manifest.exportedAt, asOf: manifest.asOf, locations: manifest.locations, stock, products, purchaseOrders, files: files.list, evidence } }
  } catch (error) {
    return { ok: false, reason: error instanceof Unreadable ? error.reason : 'SOURCE_UNREADABLE' }
  }
}

/**
 * The source an item holds: nothing is read until an item asks, and then once for the run (a shared promise), so R2, R5, R7, R8 and R14 see the
 * same bytes. An error from the ingest (InputError) or anything unexpected is an unreadable part, never a throw.
 */
export function createQoblexSource(options: { dir: string; asOf: string; now: () => Date }): QoblexSource {
  let pending: Promise<QoblexRead> | null = null
  return {
    read() {
      pending ??= Promise.resolve().then(() => readQoblexExport(options.dir, options.asOf, options.now())).catch((): QoblexRead => ({ ok: false, reason: 'SOURCE_UNREADABLE' }))
      return pending
    },
  }
}
