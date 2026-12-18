/**
 * LOADING AND VERIFYING A PREPARED RUN. Everything the runner will send to an importer is checked here first, from bytes, with no
 * database: the prepared report is the tool's own PASS verdict, every import file is the file that report names (SHA-256, size, rows,
 * header, chunk numbering), the keys are unique, the cross-file references resolve, and every assertion in the apply manifest is
 * either backed by the files or refused as unbound.
 *
 * It never returns a half-trusted run: either `ok: true` with a run whose every claim was checked, or `ok: false` with the whole list
 * of problems (exit USAGE: nothing was written, because nothing has been).
 */
import { CsvFormatError, importerSilentlySkipsRow, parseCsvStrict } from '../csv'
import { D, fmt, parseDecimal } from '../money'
import { canonicalJson, sha256Hex, verifyWooSnapshotBundle } from '../snapshot'
import {
  IMPORT_TARGETS, MAX_BYTES_PER_FILE, MAX_ROWS_PER_FILE, NUMERIC_LIMITS, STOCK_BEARING_TYPES, SUPPLIER_PURCHASE_TAX_TYPES, type ImporterTarget,
} from '../spec'
import type { PrepareReport } from '../transform'
import {
  PREPARED_REPORT_MARKDOWN_NAME, PREPARED_REPORT_NAME, STEP_TARGET, SUPPORTED_BASE_CURRENCY, TRANSFERS_REFUSAL, type ApplyStepId,
} from './constants'
import { IMPORT_CALL_MAX_ROWS } from './import-calls'
import { componentSkus, keyStep, rowLocation, type KeyedUnit, type StepRow, type StepRows } from './keys'
import { digestableManifest, zeroCostKey, zeroCostPoLineKey, type ApplyManifest } from './manifest'

export interface PreparedStep {
  step: ApplyStepId
  target: ImporterTarget
  files: Array<{ name: string; chunk: number; sha256: string; bytes: number; rows: number }>
  data: StepRows
  units: KeyedUnit[]
}

export interface PreparedRun {
  manifest: ApplyManifest
  report: PrepareReport
  reportSha256: string
  /** The selected steps, in load order. */
  steps: PreparedStep[]
  /** Every output the report names, sorted by name (selected or not): what the digest covers. */
  outputs: Array<{ name: string; sha256: string }>
  /** Targets the prepared run has files for but the manifest did not select. */
  notSelected: ImporterTarget[]
  /** UPPER "SKU@WAREHOUSE" of every opening-stock row with a zero cost. */
  zeroCostPairs: string[]
  /** UPPER warehouse codes the selected steps use. */
  warehouseCodes: string[]
  /** The bound variant-parents file hash (and snapshot payload hash), or null when the run uses no variant parents. */
  variantParents: { csvSha256: string; snapshotPayloadSha256: string } | null
  /** The bound woo-product-status file hash, or null when the run took no lifecycle from it. */
  productStatus: { csvSha256: string; snapshotPayloadSha256: string } | null
  /** SHA-256 over the canonical apply manifest and the prepared files: the identity of THIS load. */
  manifestDigest: string
}

export interface PreparedInput {
  manifest: ApplyManifest
  /** Every regular file of the prepared directory, by name. */
  files: ReadonlyMap<string, Uint8Array>
  /** The bytes of the three snapshot files the manifest names; null where unreadable. */
  woo: { snapshot: Uint8Array | null; provenance: Uint8Array | null; variantParents: Uint8Array | null; productStatus?: Uint8Array | null } | null
}

export type PreparedLoad = { ok: true; run: PreparedRun } | { ok: false; problems: string[] }

const decoder = new TextDecoder('utf-8', { fatal: true })

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** A file name the tool itself writes (`NN-target-00k-of-00n.csv`) or the prepared report: anything else is withheld, because a name comes from a file the runner has not verified yet. */
const KNOWN_NAME = /^(?:\d{2}-[a-z-]{3,30}-\d{3}-of-\d{3}\.csv|validation-report\.(?:json|md))$/
function safeName(name: unknown): string {
  return typeof name === 'string' && KNOWN_NAME.test(name) ? name : '(a file name that is not one this tool writes; withheld)'
}

/** A total from the report is untrusted text: one that is not a decimal is a mismatch, never an exception whose message would quote it. */
function sameDecimal(total: InstanceType<typeof D>, raw: unknown): boolean {
  try {
    return (typeof raw === 'string' || typeof raw === 'number') && fmt(total) === fmt(new D(raw))
  } catch {
    return false
  }
}

interface OutputEntry { name: string; target: ImporterTarget; chunk: number; chunks: number; rows: number; bytes: number; sha256: string }

function outputEntries(report: Record<string, unknown>, problems: string[]): OutputEntry[] {
  const out: OutputEntry[] = []
  if (!Array.isArray(report.outputs)) { problems.push('the prepared report has no outputs list'); return out }
  const targets = Object.keys(IMPORT_TARGETS)
  for (const raw of report.outputs) {
    if (!isRecord(raw)) { problems.push('the prepared report lists an output that is not an object'); continue }
    const { name, target, chunk, chunks, rows, bytes, sha256 } = raw
    if (typeof name !== 'string' || typeof target !== 'string' || !targets.includes(target) || !Number.isInteger(chunk) || !Number.isInteger(chunks) || !Number.isInteger(rows) || !Number.isInteger(bytes) || typeof sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(sha256)) {
      problems.push('the prepared report lists a malformed output')
      continue
    }
    out.push({ name, target: target as ImporterTarget, chunk: chunk as number, chunks: chunks as number, rows: rows as number, bytes: bytes as number, sha256 })
  }
  return out
}

/**
 * THE LOT EVIDENCE, CHECKED AGAINST THE HASHED OPENING-STOCK FILE. The file holds only each SKU and warehouse's quantity and weighted-average base cost; the report's `stock.lots`
 * says which currency, received day, foreign cost and rate EVERY lot behind a row was priced at, so the database rail can compare the foreign ones with the live fx_rates. The
 * report is not trusted for coverage: the list must REPRODUCE THE FILE. For every row of the (hash-verified) opening-stock file the lots named for that SKU and warehouse must be
 * present, and their quantities and costs must collapse to exactly the row's quantity (plus the in-transit quantity the report states, when the row includes it) and average cost
 * (the rounding the prepare step applies). A list that was emptied, lost a lot, gained a fake one or had a cost edited no longer reproduces any row, and is refused; so is a lot that
 * belongs to no row. Each entry is also checked on its own (well formed; base cost is exactly foreign cost over its rate; a base-currency lot has rate 1). Nothing the report says is
 * quoted: it is untrusted text until this returns.
 */
function lotEvidenceProblems(
  report: PrepareReport,
  baseCurrency: string,
  fileRows: ReadonlyArray<{ pair: string; qty: string; cost: string; location: string }>,
): string[] {
  const problems: string[] = []
  const lots = report.stock?.lots
  if (!Array.isArray(lots)) return ['opening-stock: the prepared report has no stock.lots list, so the rates behind the lots cannot be checked against fx_rates (prepare the run again)']
  const base = baseCurrency.toUpperCase()
  const byPair = new Map<string, Array<{ qty: InstanceType<typeof D>; base: InstanceType<typeof D> }>>()
  let bad = 0
  lots.forEach((raw, index) => {
    const at = `opening-stock: lot ${index + 1} of the prepared report`
    const e = raw as unknown as Record<string, unknown>
    const text = (k: string): string | null => (isRecord(e) && typeof e[k] === 'string' ? (e[k] as string) : null)
    const [sku, warehouse, currency, day] = [text('sku'), text('warehouseCode'), text('currency'), text('receivedDate')]
    if (sku === null || warehouse === null || currency === null || day === null || text('lotRef') === null || !/^[A-Z]{3}$/.test(currency)) { bad++; problems.push(`${at}: its SKU, warehouse, currency or received day is missing or malformed`); return }
    const isBase = currency === base
    if (!isBase && (!/^\d{4}-\d{2}-\d{2}$/.test(day) || new Date(`${day}T00:00:00Z`).toISOString().slice(0, 10) !== day)) { bad++; problems.push(`${at}: a foreign lot's received day is missing or malformed`); return }
    let qty: InstanceType<typeof D>, foreign: InstanceType<typeof D>, rate: InstanceType<typeof D>, baseCost: InstanceType<typeof D>
    try {
      qty = new D(text('qty') ?? ''); foreign = new D(text('unitCostForeign') ?? ''); rate = new D(text('fxRateToBase') ?? ''); baseCost = new D(text('unitCostBase') ?? '')
    } catch { bad++; problems.push(`${at}: a quantity, cost or rate is not a number`); return }
    if (!qty.gt(0) || foreign.lt(0) || !rate.gt(0) || baseCost.lt(0)) { bad++; problems.push(`${at}: a quantity or rate is not positive, or a cost is negative`); return }
    if (isBase && !rate.eq(1)) { bad++; problems.push(`${at}: a base-currency lot states a rate other than 1`); return }
    if (!baseCost.eq(foreign.div(rate))) { bad++; problems.push(`${at}: the base cost is not the foreign cost divided by the stated rate`); return }
    const pair = `${sku.toUpperCase()}@${warehouse.toUpperCase()}`
    byPair.set(pair, [...(byPair.get(pair) ?? []), { qty, base: baseCost }])
  })
  if (bad > 0) return problems
  const stated = new Map<string, InstanceType<typeof D>>()
  for (const g of Array.isArray(report.stock?.groups) ? report.stock.groups : []) {
    try { stated.set(`${String(g.sku).toUpperCase()}@${String(g.warehouseCode).toUpperCase()}`, new D(g.inTransitQty)) } catch { /* an unreadable in-transit figure is read as none: the row then has to match without it */ }
  }
  const covered = new Set<string>()
  for (const row of fileRows) {
    covered.add(row.pair)
    const mine = byPair.get(row.pair)
    if (mine === undefined) { problems.push(`${row.location}: no lot evidence in the prepared report reproduces this row (the list is missing the lots behind it)`); continue }
    let fileQty: InstanceType<typeof D>, fileCost: InstanceType<typeof D>
    try { fileQty = new D(row.qty); fileCost = new D(row.cost) } catch { continue } // an unreadable cell is refused by the row checks
    const qty = mine.reduce((acc, l) => acc.add(l.qty), new D(0))
    const total = mine.reduce((acc, l) => acc.add(l.qty.mul(l.base)), new D(0))
    const average = total.div(qty).toDecimalPlaces(6, D.ROUND_HALF_UP)
    const transit = stated.get(row.pair) ?? new D(0)
    const extra = fileQty.sub(qty)
    if (!(extra.isZero() || (!transit.isZero() && extra.eq(transit))) || !average.eq(fileCost)) problems.push(`${row.location}: the lots in the prepared report do not reproduce this row's quantity and weighted-average cost (a lot is missing, added or altered)`)
  }
  for (const pair of byPair.keys()) if (!covered.has(pair)) { problems.push('opening-stock: the prepared report names lots for a SKU and warehouse that has no row in the opening-stock file'); break }
  return problems
}

export function loadPreparedRun(input: PreparedInput): PreparedLoad {
  const { manifest, files } = input
  const problems: string[] = []

  // ---- 1. The prepared report: the tool's own verdict ------------------------------------------------------------------------------
  const reportBytes = files.get(PREPARED_REPORT_NAME)
  if (reportBytes === undefined) return { ok: false, problems: [`the prepared directory has no ${PREPARED_REPORT_NAME}: it is not a first-load:prepare output`] }
  let reportRaw: unknown
  try {
    reportRaw = JSON.parse(decoder.decode(reportBytes))
  } catch {
    return { ok: false, problems: [`${PREPARED_REPORT_NAME} is not valid UTF-8 JSON`] }
  }
  if (!isRecord(reportRaw)) return { ok: false, problems: [`${PREPARED_REPORT_NAME} is not a JSON object`] }
  const report = reportRaw as unknown as PrepareReport
  const reportSha256 = sha256Hex(reportBytes)
  if (report.tool === 'first-load-prepare' && (report.formatVersion as number) === 1) problems.push('the prepared directory was made by an earlier release (report format version 1, before the purchase-order discount rounding change): re-prepare it with this release')
  else if (report.tool !== 'first-load-prepare' || report.formatVersion !== 2) problems.push('the prepared report is not a first-load-prepare report of format version 2')
  if (report.verdict !== 'PASS') problems.push('the prepared report verdict is not PASS')
  if (!Array.isArray(report.selfCheckFailures) || report.selfCheckFailures.length > 0) problems.push('the prepared report records self-check failures (or has no such list)')
  if (report.accountingBalanced !== true) problems.push('the prepared report says its row accounting does not balance')
  if (!Array.isArray(report.accounting) || report.accounting.some((row) => row.unaccounted !== 0)) problems.push('the prepared report has unaccounted records (or no accounting)')
  if (!Array.isArray(report.findings)) problems.push('the prepared report has no findings list')
  else {
    const errors = report.findings.filter((f) => f.severity === 'ERROR')
    if (errors.length > 0) problems.push(`the prepared report has ${errors.length} ERROR finding(s) (read them in the prepared report; a finding's code is not printed here because it comes from a file this runner has not verified)`)
  }
  if (!isRecord(report.config) || report.config.baseCurrency !== manifest.baseCurrency) {
    problems.push('the prepared run was prepared for a different base currency than the apply manifest states')
  }
  if (manifest.baseCurrency !== SUPPORTED_BASE_CURRENCY) problems.push(`the base currency must be ${SUPPORTED_BASE_CURRENCY}`)

  // ---- 2. The files the report names, and only those ---------------------------------------------------------------------------------
  const entries = outputEntries(reportRaw, problems)
  const named = new Set(entries.map((e) => e.name))
  if (named.size !== entries.length) problems.push('the prepared report names an output file twice')
  for (const name of files.keys()) {
    if (name === PREPARED_REPORT_NAME || name === PREPARED_REPORT_MARKDOWN_NAME) continue
    if (!named.has(name)) problems.push(`the prepared directory holds a file the report does not name: ${safeName(name)} (a stray file is never loaded, so it is refused)`)
  }
  if (entries.some((e) => (e.target as string) === 'transfers') || (isRecord(report.plannedOutputRows) && Number((report.plannedOutputRows as Record<string, unknown>).transfers) > 0)) problems.push(TRANSFERS_REFUSAL)

  const byTarget = new Map<ImporterTarget, OutputEntry[]>()
  for (const entry of entries) (byTarget.get(entry.target) ?? byTarget.set(entry.target, []).get(entry.target)!).push(entry)
  const parsedFiles = new Map<string, { header: string[]; rows: StepRow[] }>()
  for (const [target, list] of byTarget) {
    list.sort((a, b) => a.chunk - b.chunk)
    const spec = IMPORT_TARGETS[target]
    let planned = 0
    list.forEach((entry, index) => {
      const label = safeName(entry.name)
      const expectedName = `${String(spec.loadOrder).padStart(2, '0')}-${target}-${String(index + 1).padStart(3, '0')}-of-${String(list.length).padStart(3, '0')}.csv`
      if (entry.chunk !== index + 1 || entry.chunks !== list.length || entry.name !== expectedName) problems.push(`${label}: the chunk numbering is not 1..${list.length} for ${target} (expected the name ${expectedName})`)
      const bytes = files.get(entry.name)
      if (bytes === undefined) { problems.push(`${label}: the file the report names is missing from the prepared directory`); return }
      if (sha256Hex(bytes) !== entry.sha256) problems.push(`${label}: SHA-256 differs from the one in the prepared report (the file was changed after it was prepared)`)
      if (bytes.length !== entry.bytes) problems.push(`${label}: ${bytes.length} byte(s), the report says ${entry.bytes}`)
      if (bytes.length > MAX_BYTES_PER_FILE) problems.push(`${label}: ${bytes.length} bytes exceeds the ${MAX_BYTES_PER_FILE} byte limit (the importers accept 10 MiB; the tool stays below 10,000,000)`)
      let text: string
      try {
        text = decoder.decode(bytes)
      } catch {
        problems.push(`${label}: not valid UTF-8`)
        return
      }
      let parsed
      try {
        parsed = parseCsvStrict(text)
      } catch (error) {
        problems.push(`${label}: ${error instanceof CsvFormatError ? 'the CSV is malformed (the reader names the line)' : 'unreadable CSV'}`)
        return
      }
      if (parsed.hadBom) problems.push(`${label}: starts with a byte-order mark`)
      if (parsed.blankRows > 0) problems.push(`${label}: ${parsed.blankRows} blank line(s)`)
      if (parsed.header.join(',') !== spec.headers.join(',')) problems.push(`${label}: the header is not the ${target} importer's template header`)
      if (parsed.rows.length !== entry.rows) problems.push(`${label}: ${parsed.rows.length} data row(s), the report says ${entry.rows}`)
      if (parsed.rows.length > MAX_ROWS_PER_FILE) problems.push(`${label}: ${parsed.rows.length} data rows exceeds the ${MAX_ROWS_PER_FILE} row limit (the importers silently drop every row beyond 10,000)`)
      for (const row of parsed.rows) {
        if (row.cells.length !== parsed.header.length) problems.push(`${label} line ${row.line}: ${row.cells.length} cell(s) for ${parsed.header.length} header column(s)`)
        const skipped = importerSilentlySkipsRow(row.cells)
        if (skipped !== null) problems.push(`${label} line ${row.line}: the importer's parser would silently skip this row (its first cell starts with "#")`)
      }
      planned += parsed.rows.length
      parsedFiles.set(entry.name, { header: parsed.header, rows: parsed.rows.map((r) => ({ chunk: entry.chunk, line: r.line, cells: r.cells })) })
    })
    const claimed = isRecord(report.plannedOutputRows) ? (report.plannedOutputRows as Record<string, unknown>)[target] : undefined
    if (claimed !== planned) problems.push(`${target}: the files hold ${planned} row(s), the report plans ${Number.isSafeInteger(claimed) ? String(claimed) : 'a value that is not a whole number'}`)
  }

  // ---- 3. Steps, keys, cross-file references -----------------------------------------------------------------------------------------
  const steps: PreparedStep[] = []
  for (const id of manifest.steps) {
    const target = STEP_TARGET[id]
    const list = byTarget.get(target)
    if (list === undefined || list.length === 0) { problems.push(`the apply manifest selects ${id} but the prepared run has no ${target} file`); continue }
    const header = parsedFiles.get(list[0].name)?.header
    if (header === undefined || list.some((e) => !parsedFiles.has(e.name))) continue
    const rows = list.flatMap((e) => parsedFiles.get(e.name)!.rows)
    const data: StepRows = { header, rows }
    const keyed = keyStep(id, data)
    problems.push(...keyed.problems.slice(0, 20))
    if (keyed.problems.length > 20) problems.push(`${id}: ... and ${keyed.problems.length - 20} more problem(s)`)
    if (id === 'purchase-orders') {
      // An order is sent in one importer call and never split, so one with more lines than a call may hold is refused here, before any call (the bound on a call's size is a safety bound).
      const tooLarge = keyed.units.filter((u) => u.rowIndexes.length > IMPORT_CALL_MAX_ROWS).length
      if (tooLarge > 0) problems.push(`purchase-orders: ${tooLarge} order(s) have more than ${IMPORT_CALL_MAX_ROWS} lines, more than one importer call may hold; split the order or raise the bound deliberately`)
    }
    steps.push({ step: id, target, files: list.map((e) => ({ name: e.name, chunk: e.chunk, sha256: e.sha256, bytes: e.bytes, rows: e.rows })), data, units: keyed.units })
  }
  const notSelected = [...byTarget.keys()].filter((t) => !manifest.steps.includes(t as ApplyStepId)).sort()
  const stepData = (id: ApplyStepId) => steps.find((s) => s.step === id)
  const cell = (s: PreparedStep, row: StepRow, name: string) => row.cells[s.data.header.indexOf(name)] ?? ''

  const products = stepData('products')
  const productByExact = new Map<string, { type: string; row: StepRow }>()
  const productByUpper = new Map<string, { type: string }>()
  if (products) {
    for (const row of products.data.rows) {
      const sku = cell(products, row, 'sku')
      const type = cell(products, row, 'type')
      productByExact.set(sku, { type, row })
      productByUpper.set(sku.toUpperCase(), { type })
    }
    const recipes = new Map<string, string[]>()
    for (const row of products.data.rows) {
      const sku = cell(products, row, 'sku')
      const type = cell(products, row, 'type')
      const parent = cell(products, row, 'parentSku')
      if (type === 'VARIANT') {
        if (parent === '') problems.push(`products ${rowLocation(row)}: a VARIANT without a parentSku`)
        else if (productByExact.get(parent)?.type !== 'VARIABLE') problems.push(`products ${rowLocation(row)}: its parent is not a VARIABLE product in the same files (the importer resolves a parent by exact SKU)`)
      } else if ((type === 'BOM' || type === 'KIT') && parent !== '') {
        // A WooCommerce variation with a recipe: IMS holds it as KIT or BOM under a VARIABLE parent (canTypeHaveVariableParent).
        if (productByExact.get(parent)?.type !== 'VARIABLE') problems.push(`products ${rowLocation(row)}: its parent is not a VARIABLE product in the same files (the importer resolves a parent by exact SKU)`)
      } else if (parent !== '') problems.push(`products ${rowLocation(row)}: only a VARIANT, KIT or BOM may have a parentSku`)
      if (type === 'KIT' || type === 'BOM') {
        const skus = componentSkus(cell(products, row, 'components'))
        for (const component of skus) {
          if (component === sku) problems.push(`products ${rowLocation(row)}: a recipe that contains its own product`)
          else if (!productByExact.has(component)) problems.push(`products ${rowLocation(row)}: a component is not a product in the same files (the importer would count the product created and load no recipe)`)
        }
        recipes.set(sku, skus.filter((c) => productByExact.has(c) && ['KIT', 'BOM'].includes(productByExact.get(c)!.type)))
      }
    }
    const state = new Map<string, 1 | 2>()
    const visit = (sku: string, trail: string[]): void => {
      if (state.get(sku) === 2) return
      if (state.get(sku) === 1) { problems.push(`products ${rowLocation(productByExact.get(sku)!.row)}: part of a recipe cycle of ${trail.length - trail.indexOf(sku)} product(s)`); return }
      state.set(sku, 1)
      for (const next of recipes.get(sku) ?? []) visit(next, [...trail, sku])
      state.set(sku, 2)
    }
    for (const sku of recipes.keys()) visit(sku, [])
  }

  const suppliers = stepData('suppliers')
  if (suppliers) {
    // The supplier importer defaults a blank currency and leaves a blank tax class as no default tax rate, both silently: a prepared file that relies on either is refused.
    for (const row of suppliers.data.rows) {
      if (cell(suppliers, row, 'currency').trim() === '') problems.push(`suppliers ${rowLocation(row)}: no currency (the importer would default it silently; a supplier states its currency)`)
      if (!(SUPPLIER_PURCHASE_TAX_TYPES as readonly string[]).includes(cell(suppliers, row, 'purchaseTaxType').trim())) problems.push(`suppliers ${rowLocation(row)}: the purchaseTaxType is blank or not one of ${SUPPLIER_PURCHASE_TAX_TYPES.join(', ')} (the supplier would get no default tax rate, or a guessed one)`)
    }
  }
  const stock = stepData('opening-stock')
  const orders = stepData('purchase-orders')
  const usedWarehouses = new Set<string>()
  const zeroCostPairs: string[] = []
  const zeroCostLines = new Map<string, string>()
  const warehouseLines = new Map<string, string>()
  if (stock) {
    let totalQty = new D(0)
    let totalValue = new D(0)
    for (const row of stock.data.rows) {
      const sku = cell(stock, row, 'sku').trim()
      const warehouse = cell(stock, row, 'warehouseCode').trim().toUpperCase()
      const type = productByUpper.get(sku.toUpperCase())?.type
      if (type === undefined) problems.push(`opening-stock ${rowLocation(row)}: the SKU is not a product in the products file`)
      else if (!STOCK_BEARING_TYPES.has(type)) problems.push(`opening-stock ${rowLocation(row)}: the product's type cannot hold opening stock (the importer refuses it)`)
      usedWarehouses.add(warehouse)
      if (!warehouseLines.has(warehouse)) warehouseLines.set(warehouse, `opening-stock ${rowLocation(row)}`)
      const qty = parseDecimal(cell(stock, row, 'qty'), 'qty', NUMERIC_LIMITS.stockQty)
      const cost = parseDecimal(cell(stock, row, 'unitCostBase'), 'unitCostBase', NUMERIC_LIMITS.unitCost)
      if (qty.ok && cost.ok) {
        totalQty = totalQty.add(qty.value)
        totalValue = totalValue.add(qty.value.mul(cost.value))
        if (cost.value.isZero()) { zeroCostPairs.push(zeroCostKey(sku, warehouse)); zeroCostLines.set(zeroCostKey(sku, warehouse), rowLocation(row)) }
      }
    }
    zeroCostPairs.sort()
    const stats = report.stock?.totals
    if (!stats) problems.push('the prepared report has no stock totals to compare the opening-stock file with')
    else {
      if (!sameDecimal(totalQty, stats.openingQty)) problems.push('opening-stock: the total quantity of the file differs from the prepared report (TOTAL_QUANTITY_MISMATCH; the figures are in the two files, not here)')
      if (!sameDecimal(totalValue, stats.openingValueBase)) problems.push('opening-stock: the total value of the file differs from the prepared report (TOTAL_VALUE_MISMATCH; the figures are in the two files, not here)')
    }
    problems.push(...lotEvidenceProblems(report, manifest.baseCurrency, stock.data.rows.map((row) => ({ pair: `${cell(stock, row, 'sku').trim().toUpperCase()}@${cell(stock, row, 'warehouseCode').trim().toUpperCase()}`, qty: cell(stock, row, 'qty'), cost: cell(stock, row, 'unitCostBase'), location: `opening-stock ${rowLocation(row)}` }))))
    const zeroFinding = (report.findings ?? []).find((f) => f.code === 'ZERO_COST_OPENING_STOCK')
    if ((zeroFinding?.keys?.length ?? 0) !== zeroCostPairs.length) problems.push(`opening-stock: ${zeroCostPairs.length} zero-cost row(s) in the file, ${zeroFinding?.keys?.length ?? 0} in the prepared report`)
    const accepted = manifest.acceptZeroCost
    const missing = zeroCostPairs.filter((p) => !accepted.includes(p))
    const extra = accepted.filter((p) => !zeroCostPairs.includes(p))
    if (missing.length > 0) problems.push(`opening-stock: ${missing.length} zero-cost pair(s) are not accepted in the apply manifest acceptZeroCost (first at ${missing.slice(0, 10).map((m) => zeroCostLines.get(m)).join('; ')})`)
    if (extra.length > 0) problems.push(`the apply manifest acceptZeroCost accepts ${extra.length} pair(s) that have no zero-cost opening stock`)
  }

  if (orders) {
    const supplierNames = new Set((suppliers?.data.rows ?? []).map((row) => cell(suppliers!, row, 'name').trim().toUpperCase()))
    // A line whose net cost is zero (a 100% discount) is accepted by name, like zero-cost opening stock: acceptZeroCostPoLines must EQUAL the set of such lines.
    const zeroCostPoLines: string[] = []
    // warehouse -> where its problem sits and how many purchase-order rows load into it (the problem names the first row only; the count is filled in after the loop)
    const warehousesNotForPo = new Map<string, { problemAt: number; rows: number }>()
    const zeroCostPoLineAt = new Map<string, string>()
    const supplierCurrencies = new Map((suppliers?.data.rows ?? []).map((row) => [cell(suppliers!, row, 'name').trim().toUpperCase(), cell(suppliers!, row, 'currency').trim().toUpperCase()] as const))
    for (const row of orders.data.rows) {
      const lineQty = parseDecimal(cell(orders, row, 'qty'), 'qty', NUMERIC_LIMITS.stockQty)
      const lineCost = parseDecimal(cell(orders, row, 'unitCostForeign'), 'unitCostForeign', NUMERIC_LIMITS.unitCost)
      const lineDiscountText = cell(orders, row, 'lineDiscountForeign').trim()
      const lineDiscount = lineDiscountText === '' ? null : parseDecimal(lineDiscountText, 'lineDiscountForeign', NUMERIC_LIMITS.unitCost)
      if (lineDiscount !== null && lineDiscount.ok && lineQty.ok && lineCost.ok && lineDiscount.value.gte(lineQty.value.mul(lineCost.value)) && lineQty.value.gt(0)) {
        const key = zeroCostPoLineKey(cell(orders, row, 'orderKey'), cell(orders, row, 'sku'))
        zeroCostPoLines.push(key)
        zeroCostPoLineAt.set(key, `purchase-orders ${rowLocation(row)}`)
      }
      const supplier = cell(orders, row, 'supplierName').trim().toUpperCase()
      if (!supplierNames.has(supplier)) problems.push(`purchase-orders ${rowLocation(row)}: the supplier is not in the suppliers file`)
      // PO_CURRENCY_DIFFERS_FROM_SUPPLIER: prepare takes an order's currency from its supplier, so a difference here can only come from an edited or inconsistent file.
      else if (cell(orders, row, 'currency').trim().toUpperCase() !== supplierCurrencies.get(supplier)) problems.push(`purchase-orders ${rowLocation(row)}: PO_CURRENCY_DIFFERS_FROM_SUPPLIER (the order's currency is not its supplier's currency in the suppliers file)`)
      const sku = cell(orders, row, 'sku').trim()
      if (!productByUpper.has(sku.toUpperCase())) problems.push(`purchase-orders ${rowLocation(row)}: the SKU is not a product in the products file`)
      const warehouse = cell(orders, row, 'destinationWarehouseCode').trim().toUpperCase()
      if (warehouse === '') problems.push(`purchase-orders ${rowLocation(row)}: no destinationWarehouseCode (the warehouse is never assumed)`)
      else {
        usedWarehouses.add(warehouse); if (!warehouseLines.has(warehouse)) warehouseLines.set(warehouse, `purchase-orders ${rowLocation(row)}`)
        // The importer refuses a destination with "Available in purchase orders" off, so the manifest must assert the flag on for every warehouse a purchase order loads into.
        const declaredProfile = manifest.expectWarehouses[warehouse]
        if (declaredProfile !== undefined && declaredProfile.availableForPurchaseOrders !== true) {
          const seen = warehousesNotForPo.get(warehouse)
          if (seen !== undefined) seen.rows++
          else {
            warehousesNotForPo.set(warehouse, { problemAt: problems.length, rows: 1 })
            problems.push(`purchase-orders ${rowLocation(row)}: the destination warehouse does not declare availableForPurchaseOrders: true in the apply manifest expectWarehouses (the importer refuses a warehouse that is not available for purchase orders; reported once per warehouse, at its first row)`)
          }
        }
      }
      const currency = cell(orders, row, 'currency').trim().toUpperCase()
      const fx = cell(orders, row, 'fxRateToBase').trim()
      if (currency === SUPPORTED_BASE_CURRENCY) {
        if (fx !== '' && fmt(new D(fx)) !== '1') problems.push(`purchase-orders ${rowLocation(row)}: a ${SUPPORTED_BASE_CURRENCY} order with an fxRateToBase other than 1`)
      } else {
        // The rate was looked up from fx_rates by the prepare step (the order's created day). Nothing here declares or compares a rate: the rail fx-rates proves, against the
        // database, that each rate in the file is EXACTLY the fx_rates rate at the end of the order's created day (no tolerance). No other apply input carries a rate: the opening-stock
        // file states a base cost, and no sales order is loaded.
        const rate = parseDecimal(fx, 'fxRateToBase', NUMERIC_LIMITS.fx)
        if (!rate.ok || !rate.value.gt(new D(0))) problems.push(`purchase-orders ${rowLocation(row)}: fxRateToBase is not an acceptable positive number`)
        // The apply-time importer prices a system import at the end of this day, and the rail checks the rate against the table at that instant: a foreign order must state it.
        const createdOn = cell(orders, row, 'createdOn').trim()
        if (!/^\d{4}-\d{2}-\d{2}$/.test(createdOn) || Number.isNaN(Date.parse(`${createdOn}T00:00:00Z`))) problems.push(`purchase-orders ${rowLocation(row)}: a foreign order needs its created day (createdOn, YYYY-MM-DD): its rate is the fx_rates rate at the end of that day`)
      }
    }
    for (const { problemAt, rows } of warehousesNotForPo.values()) {
      problems[problemAt] = problems[problemAt].replace('reported once per warehouse, at its first row)', `reported once per warehouse, at its first row; ${rows} purchase-order row(s) load into it)`)
    }
    const zeroFindingPo = (report.findings ?? []).find((f) => f.code === 'ZERO_COST_PO_LINE')
    const uniqueZero = [...new Set(zeroCostPoLines)].sort()
    if ((zeroFindingPo?.keys?.length ?? 0) !== uniqueZero.length) problems.push(`purchase-orders: ${uniqueZero.length} zero-cost line(s) in the file, ${zeroFindingPo?.keys?.length ?? 0} in the prepared report`)
    const acceptedPo = manifest.acceptZeroCostPoLines
    const missingPo = uniqueZero.filter((p) => !acceptedPo.includes(p))
    const extraPo = acceptedPo.filter((p) => !uniqueZero.includes(p))
    if (missingPo.length > 0) problems.push(`purchase-orders: ${missingPo.length} zero-cost line(s) (a 100% discount) are not accepted in the apply manifest acceptZeroCostPoLines (first at ${missingPo.slice(0, 10).map((m) => zeroCostPoLineAt.get(m)).join('; ')})`)
    if (extraPo.length > 0) problems.push(`the apply manifest acceptZeroCostPoLines accepts ${extraPo.length} line(s) that are not zero-cost purchase-order lines`)
  }

  const declared = Object.keys(manifest.expectWarehouses).sort()
  const used = [...usedWarehouses].sort()
  if (stock || orders) {
    const undeclared = used.filter((c) => !declared.includes(c))
    const unused = declared.filter((c) => !used.includes(c))
    if (undeclared.length > 0) problems.push(`${undeclared.length} warehouse code(s) used by the files are not declared in the apply manifest expectWarehouses (first use at ${undeclared.slice(0, 10).map((c) => warehouseLines.get(c)).join('; ')})`)
    if (unused.length > 0) problems.push(`warehouse(s) declared in the apply manifest expectWarehouses but used by no selected file`)
    const reportCodes = new Set((report.warehouseCodesUsed ?? []).map((c) => c.toUpperCase()))
    const unknownToReport = used.filter((c) => !reportCodes.has(c))
    if (unknownToReport.length > 0) problems.push(`${unknownToReport.length} warehouse code(s) in the files are not listed by the prepared report (first use at ${unknownToReport.slice(0, 10).map((c) => warehouseLines.get(c)).join('; ')})`)
  }

  // ---- 4. Owner rulings that exclude a product outright -----------------------------------------------------------------------------
  if (manifest.forbidSkus.length > 0) {
    const forbidden = new Set(manifest.forbidSkus)
    const hits: string[] = []
    for (const [fileName, parsed] of parsedFiles) {
      const skuColumns = parsed.header.map((h, i) => (h === 'sku' || h === 'parentSku' ? i : -1)).filter((i) => i >= 0)
      const componentColumn = parsed.header.indexOf('components')
      for (const row of parsed.rows) {
        const hit = skuColumns.some((i) => forbidden.has((row.cells[i] ?? '').trim().toUpperCase()))
          || (componentColumn >= 0 && componentSkus(row.cells[componentColumn] ?? '').some((c) => forbidden.has(c.toUpperCase())))
        if (hit) hits.push(`${safeName(fileName)} line ${row.line}`)
      }
    }
    if (hits.length > 0) problems.push(`${hits.length} row(s) of the prepared files contain a SKU the apply manifest forbids (an owner ruling excludes it), first at ${hits.slice(0, 10).join('; ')}`)
  }

  // ---- 5. The variant-parents binding ------------------------------------------------------------------------------------------------
  let variantParents: PreparedRun['variantParents'] = null
  const supplied = isRecord(report.variantParents) && report.variantParents.supplied === true
  if (supplied) {
    const dataset = (report.inputs ?? []).find((i) => i.dataset === 'variant-parents')
    if (manifest.wooSnapshot === null || input.woo === null) problems.push('the prepared run used WooCommerce variant parents, so the apply manifest must name the verified snapshot bundle (wooSnapshot): an unbound parent assignment is never loaded')
    else if (!dataset) problems.push('the prepared report says variant parents were supplied but lists no variant-parents input')
    else {
      const verdict = verifyWooSnapshotBundle({
        snapshotBytes: input.woo.snapshot,
        provenanceBytes: input.woo.provenance,
        csvBytes: input.woo.variantParents,
        expectedOrigin: manifest.wooSnapshot.origin,
        visibilityChecked: manifest.wooSnapshot.visibilityChecked,
      })
      if (!verdict.ok) problems.push(`the WooCommerce snapshot is not verified (${verdict.problems.length} problem(s); the detail names values from the snapshot, so it is not printed here: run first-load:woo-snapshot --verify)`)
      else if (dataset.sha256 !== verdict.csvSha256 || dataset.parts.length !== 1 || dataset.parts[0].sha256 !== verdict.csvSha256) problems.push('the variant-parents file the prepared run read is not the file of the verified snapshot bundle (its SHA-256 differs)')
      else variantParents = { csvSha256: verdict.csvSha256, snapshotPayloadSha256: verdict.payloadSha256 }
    }
  } else if (manifest.wooSnapshot !== null) {
    problems.push('the apply manifest names a wooSnapshot but the prepared run used no variant parents: an input nothing uses is refused')
  }
  // ---- 5b. The woo-product-status binding: the Woo-gospel lifecycle of simple, KIT and BOM products ---------------------------------
  let productStatus: PreparedRun['productStatus'] = null
  const statusDataset = (report.inputs ?? []).find((i) => i.dataset === 'woo-product-status')
  if (statusDataset) {
    if (manifest.wooSnapshot === null || manifest.wooSnapshot.productStatus === null || input.woo === null) problems.push('the prepared run took lifecycles from WooCommerce product statuses (woo-product-status), so the apply manifest must name the verified snapshot bundle and its productStatus file: an unbound lifecycle is never loaded')
    else {
      const verdict = verifyWooSnapshotBundle({
        snapshotBytes: input.woo.snapshot,
        provenanceBytes: input.woo.provenance,
        productStatusBytes: input.woo.productStatus ?? null,
        expectedOrigin: manifest.wooSnapshot.origin,
        visibilityChecked: manifest.wooSnapshot.visibilityChecked,
      })
      if (!verdict.ok) problems.push(`the WooCommerce snapshot is not verified for woo-product-status (${verdict.problems.length} problem(s); the detail names values from the snapshot, so it is not printed here: run first-load:woo-snapshot --verify)`)
      else if (verdict.productStatusSha256 === null || statusDataset.sha256 !== verdict.productStatusSha256 || statusDataset.parts.length !== 1 || statusDataset.parts[0].sha256 !== verdict.productStatusSha256) problems.push('the woo-product-status file the prepared run read is not the file of the verified snapshot bundle (its SHA-256 differs)')
      else productStatus = { csvSha256: verdict.productStatusSha256, snapshotPayloadSha256: verdict.payloadSha256 }
    }
  } else if (manifest.wooSnapshot !== null && manifest.wooSnapshot.productStatus !== null) {
    problems.push('the apply manifest names a wooSnapshot productStatus but the prepared run took no lifecycle from woo-product-status: an input nothing uses is refused')
  }

  if (problems.length > 0) return { ok: false, problems }

  const outputs = entries.map((e) => ({ name: e.name, sha256: e.sha256 })).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
  const manifestDigest = sha256Hex(canonicalJson({
    applyManifest: digestableManifest(manifest),
    preparedReportSha256: reportSha256,
    outputs,
    variantParents,
    ...(productStatus === null ? {} : { productStatus }),
  }))
  return { ok: true, run: { manifest, report, reportSha256, steps, outputs, notSelected, zeroCostPairs, warehouseCodes: used, variantParents, productStatus, manifestDigest } }
}
