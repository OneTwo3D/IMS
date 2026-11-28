/**
 * Reading one input file into canonical rows, through an optional COLUMN MAP.
 *
 * A column map says "canonical column X is the source file's header Y". It never guesses:
 *   - a mapped header that is missing from the file, or present twice, is an error that names the headers the file really has
 *     (a case-different or look-alike header is mentioned as a hint and NEVER used);
 *   - two canonical columns mapped to one source header, a canonical column both mapped and given a constant, an unknown
 *     canonical name and an unknown key anywhere in the JSON are errors (a typo must not silently drop a column);
 *   - a `valueMaps` entry is a closed list: a source value that is not in it rejects THAT ROW, it is not passed through;
 *   - `decimalSeparator` may only be "." (a decimal comma is refused, not converted).
 *
 * Everything here is pure: it takes the file's text, never a path.
 */
import { createHash } from 'node:crypto'
import { CsvFormatError, parseCsvStrict } from './csv'
import { dateFormatProblem, parseDateByFormat } from './dates'
import { D, parseDecimal } from './money'
import { idToken } from './validate'
import { DATASETS, SOURCES, type DatasetName, type SourceName } from './spec'

export class InputError extends Error {
  readonly problems: string[]
  constructor(problems: string[]) {
    super(problems.join('\n'))
    this.name = 'InputError'
    this.problems = problems
  }
}

export interface DatasetMapping {
  /** canonical column -> source header */
  columns: Record<string, string>
  /** canonical column -> constant applied to every row */
  constants: Record<string, string>
  /** canonical column -> (source value -> canonical value). A closed list. */
  valueMaps: Record<string, Record<string, string>>
  /** When present, the file's header row must equal this list exactly (pins the sample's header against export drift). */
  expectedHeaders: string[] | null
  delimiter: string
  /** 1 when the header row is preceded by one row of labels (the 'wide warehouse blocks' layout, or a file that has one and is read without it). */
  rowsAboveHeader: 0 | 1
  /** The 'wide warehouse blocks' layout: one source row becomes one canonical row per warehouse block. */
  wide: WideLayout | null
  /** A closed list of the values of one column that decide whether a source row belongs to this dataset. */
  /** One or more selectors; a row must pass ALL of them (each is a closed keep/skip list over its own column). null: no selection. */
  rowSelect: RowSelect[] | null
  /** Rows that follow a parent row inherit its SKU as their parent (grouped layouts such as bundle files). */
  parentFrom: ParentFrom | null
  /** canonical column -> another canonical column of the same row it is derived from (then run through its own valueMaps). */
  derived: Record<string, string>
  /** canonical column -> source date format (see dates.ts); the value is converted to YYYY-MM-DD. */
  dateFormats: Record<string, string>
  /** purchase-order-lines only: the source header the map DELIBERATELY reads as the line discount although its name does not look like a discount. Without it, lineDiscountPercent must map to a discount-looking header. */
  discountHeader: string | null
  /** products and stock-lots: the source header that holds the product NAME. Used to name a row that has no SKU in its refusal and to find it in the sku-name-overrides decisions. */
  nameColumn: string | null
  /** products and stock-lots: the source cell that is OVERWRITTEN with `value` for a SKU on the non-stock-skus decisions list (so the row reads as that kind, e.g. Product Type = non-inventory). `value` must be a key the map already understands. */
  nonStock: { column: string; value: string } | null
  /** products and stock-lots: two or more rows of one SKU of which EXACTLY ONE is not typed `ghost` in `column` keep that one and drop the ghosts (reported with `quantityColumn`, the first header of that name). Anything else stays a duplicate. */
  ghostRows: { column: string; ghost: string; quantityColumn: string | null } | null
  /** stock-lots with a `wide` layout only: a row whose all-warehouses total is blank and every warehouse cell is blank or exactly zero loads as 0 on hand (owner ruling), reported per row (BLANK_STOCK_AS_ZERO). A blank total next to any non-zero cell stays refused. */
  blankStockIsZero: boolean
}

/** Owner decisions that act while a source file is read (they never alter a file on disk). Keys are the trimmed, upper-cased SKU / the trimmed product name. */
export interface IngestDecisions {
  nonStockSkus: ReadonlySet<string>
  skuByName: ReadonlyMap<string, string>
  /** product name -> the product type (KIT or BOM) the owner states for a row found by name. */
  typeByName?: ReadonlyMap<string, string>
}
export const decisionSkuKey = (sku: string): string => sku.normalize('NFKC').trim().toUpperCase()

export interface WideLayout {
  blockStart: 'after-label' | 'at-label'
  /** label in the row above the header (trimmed) -> warehouse code. A closed list. */
  warehouses: Record<string, string>
  /** canonical column -> header that must appear exactly once in every block */
  blockColumns: Record<string, string>
  /**
   * canonical column (one of blockColumns) -> header of the report's all-warehouses total for it, which must appear exactly once before the
   * first block. Every source row must have the total equal to the exact sum of its blocks, or the row is rejected (a misaligned, missing or
   * edited warehouse cell cannot pass).
   */
  totals: Record<string, string>
  /** canonical column that must be unique across the source rows: a wide file is ONE row per key, and a repeated key rejects every row that carries it (rows are never summed). */
  uniqueBy: string
}

export interface RowSelect {
  column: string
  keep: string[]
  skip: string[]
}

export interface ParentFrom {
  column: string
  parentValues: string[]
  skuColumn: string
  into: string
}

export interface ColumnMap {
  source: SourceName
  datasets: Partial<Record<DatasetName, DatasetMapping>>
}

const MAP_KEYS = new Set(['formatVersion', 'source', 'datasets'])
const DATASET_MAP_KEYS = new Set(['columns', 'constants', 'valueMaps', 'expectedHeaders', 'delimiter', 'decimalSeparator', 'rowsAboveHeader', 'wide', 'rowSelect', 'parentFrom', 'derived', 'dateFormats', 'discountHeader', 'nameColumn', 'nonStock', 'ghostRows', 'blankStockIsZero'])
const DELIMITERS = new Set([',', ';', '\t', '|'])

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function stringRecord(value: unknown, where: string, problems: string[]): Record<string, string> {
  const out: Record<string, string> = {}
  if (!isPlainObject(value)) {
    problems.push(`${where} must be an object of strings`)
    return out
  }
  for (const [key, entry] of Object.entries(value)) {
    if (typeof entry !== 'string') problems.push(`${where}.${key} must be a string`)
    else out[key] = entry
  }
  return out
}

/**
 * The key of a source row of a wide file: the CANONICAL value of the key column (after the map's valueMaps) normalised like the loader's
 * identifiers (NFKC, no spaces, control or zero-width characters, upper-case). Two source values that become the same canonical SKU are one key.
 */
function wideKeyOf(mapping: DatasetMapping, cell: string): string {
  let value = clean(cell)
  const valueMap = mapping.valueMaps[mapping.wide!.uniqueBy]
  if (valueMap && Object.prototype.hasOwnProperty.call(valueMap, value)) value = clean(valueMap[value])
  return idToken(value)
}

const WIDE_KEYS = new Set(['blockStart', 'warehouses', 'blockColumns', 'totals', 'uniqueBy'])
const ROW_SELECT_KEYS = new Set(['column', 'keep', 'skip'])
const PARENT_FROM_KEYS = new Set(['column', 'parentValues', 'skuColumn', 'into'])

function stringList(value: unknown, where: string, problems: string[], allowEmpty: boolean): string[] {
  if (!Array.isArray(value) || value.some((entry) => typeof entry !== 'string')) {
    problems.push(`${where} must be an array of strings`)
    return []
  }
  if (!allowEmpty && value.length === 0) problems.push(`${where} must not be empty`)
  return value as string[]
}

/**
 * The layout keys of one dataset entry (wide warehouse blocks, row selection, grouped parents, derived columns, date formats),
 * every one of them closed and strict, plus the "required column is supplied" check, which has to know about all of them.
 */
function parseLayoutKeys(
  entry: Record<string, unknown>,
  where: string,
  name: string,
  spec: (typeof DATASETS)[DatasetName],
  parts: { columns: Record<string, string>; constants: Record<string, string>; valueMaps: Record<string, Record<string, string>> },
  problems: string[],
): Pick<DatasetMapping, 'rowsAboveHeader' | 'wide' | 'rowSelect' | 'parentFrom' | 'derived' | 'dateFormats'> {
  const { columns, constants, valueMaps } = parts
  const canonical = new Set(spec.columns)
  const supplied = new Set<string>([...Object.keys(columns), ...Object.keys(constants)])

  let rowsAboveHeader: 0 | 1 = 0
  if (entry.rowsAboveHeader !== undefined) {
    if (entry.rowsAboveHeader === 0 || entry.rowsAboveHeader === 1) rowsAboveHeader = entry.rowsAboveHeader
    else problems.push(`${where}.rowsAboveHeader must be 0 or 1 (1 = one row of labels above the header row)`)
  }

  let wide: WideLayout | null = null
  if (entry.wide !== undefined) {
    const w = entry.wide
    if (!isPlainObject(w)) problems.push(`${where}.wide must be an object`)
    else {
      for (const key of Object.keys(w)) if (!WIDE_KEYS.has(key)) problems.push(`${where}.wide: unknown key "${key}"`)
      if (!canonical.has('warehouseCode')) problems.push(`${where}.wide: dataset ${name} has no warehouseCode column, so it cannot be read in warehouse blocks`)
      if (rowsAboveHeader !== 1) problems.push(`${where}.wide needs "rowsAboveHeader": 1 (the warehouse labels are the row above the header row)`)
      if (w.blockStart !== 'after-label' && w.blockStart !== 'at-label') problems.push(`${where}.wide.blockStart must be "after-label" (a block starts in the column after its label) or "at-label" (in the label's own column)`)
      const warehouses = stringRecord(w.warehouses ?? {}, `${where}.wide.warehouses`, problems)
      if (Object.keys(warehouses).length === 0) problems.push(`${where}.wide.warehouses must name at least one warehouse label`)
      if (Object.keys(warehouses).length > 99) problems.push(`${where}.wide.warehouses names more than 99 warehouses; a block is numbered with two digits in the report`)
      const codes = new Map<string, string>()
      for (const [label, code] of Object.entries(warehouses)) {
        if (label !== label.trim() || label === '') problems.push(`${where}.wide.warehouses: label ${JSON.stringify(label)} must be non-empty and trimmed (labels are trimmed before they are matched)`)
        if (code.trim() === '' || /\s/.test(code)) problems.push(`${where}.wide.warehouses: the code for ${JSON.stringify(label)} must be non-empty and contain no whitespace`)
        const upper = code.toUpperCase()
        const other = codes.get(upper)
        if (other !== undefined) problems.push(`${where}.wide.warehouses: labels ${JSON.stringify(other)} and ${JSON.stringify(label)} map to the same warehouse code ${JSON.stringify(code)}; two blocks would be merged into one warehouse`)
        codes.set(upper, label)
      }
      const blockColumns = stringRecord(w.blockColumns ?? {}, `${where}.wide.blockColumns`, problems)
      const headers = new Map<string, string>()
      for (const [column, header] of Object.entries(blockColumns)) {
        if (!canonical.has(column)) problems.push(`${where}.wide.blockColumns: "${column}" is not a canonical column of ${name}`)
        if (column === 'warehouseCode') problems.push(`${where}.wide.blockColumns: warehouseCode comes from the label, not from a column`)
        if (column in columns || column in constants) problems.push(`${where}: "${column}" is read from a warehouse block and is also mapped or given a constant`)
        if (header.trim() === '') problems.push(`${where}.wide.blockColumns.${column}: the block header is empty`)
        const clash = headers.get(header)
        if (clash !== undefined) problems.push(`${where}.wide.blockColumns: header "${header}" is used for both ${clash} and ${column}`)
        headers.set(header, column)
        supplied.add(column)
      }
      if (Object.keys(blockColumns).length === 0) problems.push(`${where}.wide.blockColumns must name at least one column read from each block`)
      for (const column of ['warehouseCode']) {
        if (column in columns || column in constants || column in valueMaps) problems.push(`${where}: warehouseCode is set by the wide layout's labels and cannot also be mapped, given a constant or value-mapped`)
      }
      supplied.add('warehouseCode')
      const totals = stringRecord(w.totals ?? {}, `${where}.wide.totals`, problems)
      if (Object.keys(totals).length === 0) problems.push(`${where}.wide.totals is required: name the report's all-warehouses total header for each block column, so every row can be reconciled`)
      for (const column of Object.keys(blockColumns)) {
        if (!(column in totals)) problems.push(`${where}.wide.totals: block column "${column}" has no total header; every column read from the blocks must be reconciled to the report's total (omitting one would let a changed warehouse cell pass)`)
      }
      for (const [column, header] of Object.entries(totals)) {
        if (!(column in blockColumns)) problems.push(`${where}.wide.totals: "${column}" is not one of wide.blockColumns`)
        if (header.trim() === '') problems.push(`${where}.wide.totals.${column}: the total header is empty`)
      }
      if (w.uniqueBy !== 'sku') problems.push(`${where}.wide.uniqueBy must be "sku": the key of a wide file is the column mapped to the canonical sku, because that is what makes two rows the same stock (any other column would let two rows of one SKU through)`)
      else if (!('sku' in columns)) problems.push(`${where}.wide.uniqueBy is "sku", so sku must be mapped to a source column`)
      if (typeof w.uniqueBy !== 'string' || !(w.uniqueBy in columns)) problems.push(`${where}.wide.uniqueBy must name a mapped per-row canonical column (for example sku): a wide file is one row per key`)
      if ((w.blockStart === 'after-label' || w.blockStart === 'at-label') && Object.keys(warehouses).length > 0) {
        wide = { blockStart: w.blockStart, warehouses, blockColumns, totals, uniqueBy: typeof w.uniqueBy === 'string' ? w.uniqueBy : '' }
      }
    }
  }

  let rowSelect: RowSelect[] | null = null
  if (entry.rowSelect !== undefined) {
    // One selector (an object, the original form) or a non-empty list of them: a row is read only when EVERY selector passes.
    const selectors: unknown[] = Array.isArray(entry.rowSelect) ? entry.rowSelect : [entry.rowSelect]
    const form = Array.isArray(entry.rowSelect) ? `${where}.rowSelect[` : `${where}.rowSelect`
    if (Array.isArray(entry.rowSelect) && selectors.length === 0) problems.push(`${where}.rowSelect must not be an empty list`)
    const parsed: RowSelect[] = []
    selectors.forEach((r, i) => {
      const at = Array.isArray(entry.rowSelect) ? `${form}${i}]` : form
      if (!isPlainObject(r)) {
        problems.push(`${at} must be an object`)
        return
      }
      for (const key of Object.keys(r)) if (!ROW_SELECT_KEYS.has(key)) problems.push(`${at}: unknown key "${key}"`)
      if (typeof r.column !== 'string' || r.column.trim() === '') problems.push(`${at}.column must be a source header`)
      const keep = stringList(r.keep, `${at}.keep`, problems, false)
      const skip = r.skip === undefined ? [] : stringList(r.skip, `${at}.skip`, problems, true)
      for (const value of keep) if (skip.includes(value)) problems.push(`${at}: value ${JSON.stringify(value)} is in both keep and skip`)
      if (typeof r.column === 'string') parsed.push({ column: r.column, keep, skip })
    })
    const columns = parsed.map((r) => r.column)
    const repeated = columns.find((column, i) => columns.indexOf(column) !== i)
    if (repeated !== undefined) problems.push(`${where}.rowSelect: column ${JSON.stringify(repeated)} is selected twice (merge the two lists)`)
    if (parsed.length > 0) rowSelect = parsed
  }

  let parentFrom: ParentFrom | null = null
  if (entry.parentFrom !== undefined) {
    const r = entry.parentFrom
    if (!isPlainObject(r)) problems.push(`${where}.parentFrom must be an object`)
    else {
      for (const key of Object.keys(r)) if (!PARENT_FROM_KEYS.has(key)) problems.push(`${where}.parentFrom: unknown key "${key}"`)
      if (typeof r.column !== 'string' || r.column.trim() === '') problems.push(`${where}.parentFrom.column must be a source header`)
      if (typeof r.skuColumn !== 'string' || r.skuColumn.trim() === '') problems.push(`${where}.parentFrom.skuColumn must be a source header`)
      if (typeof r.into !== 'string' || !canonical.has(r.into)) problems.push(`${where}.parentFrom.into must be a canonical column of ${name}`)
      else {
        if (r.into in columns || r.into in constants) problems.push(`${where}: "${r.into}" is taken from the parent row and is also mapped or given a constant`)
        supplied.add(r.into)
      }
      const parentValues = stringList(r.parentValues, `${where}.parentFrom.parentValues`, problems, false)
      if (typeof r.column === 'string' && typeof r.skuColumn === 'string' && typeof r.into === 'string') {
        parentFrom = { column: r.column, parentValues, skuColumn: r.skuColumn, into: r.into }
      }
      if (rowSelect && parentFrom && !rowSelect.some((r) => r.column === parentFrom!.column)) problems.push(`${where}: rowSelect.column and parentFrom.column must be the same source header`)
    }
  }

  const derived: Record<string, string> = {}
  if (entry.derived !== undefined) {
    const d = stringRecord(entry.derived, `${where}.derived`, problems)
    const order = Object.keys(d)
    order.forEach((column, index) => {
      const from = d[column]
      if (!canonical.has(column)) problems.push(`${where}.derived: "${column}" is not a canonical column of ${name}`)
      else if (!canonical.has(from)) problems.push(`${where}.derived.${column}: "${from}" is not a canonical column of ${name}`)
      else if (column === from) problems.push(`${where}.derived.${column}: a column cannot be derived from itself`)
      else if (order.indexOf(from) >= index) problems.push(`${where}.derived.${column}: "${from}" is derived later (or is circular); list a derived column after the one it reads`)
      if (column in columns || column in constants) problems.push(`${where}: "${column}" is derived and is also mapped or given a constant`)
      if (!(column in valueMaps)) problems.push(`${where}.derived.${column}: a derived column needs a valueMaps.${column} (a closed list from the source column's value)`)
      derived[column] = from
      supplied.add(column)
    })
  }

  const dateFormats: Record<string, string> = {}
  if (entry.dateFormats !== undefined) {
    const f = stringRecord(entry.dateFormats, `${where}.dateFormats`, problems)
    for (const [column, format] of Object.entries(f)) {
      if (!canonical.has(column)) problems.push(`${where}.dateFormats: "${column}" is not a canonical column of ${name}`)
      else if (!(column in columns)) problems.push(`${where}.dateFormats.${column}: only a column that is mapped to a source column can have a date format`)
      const bad = dateFormatProblem(format)
      if (bad) problems.push(`${where}.dateFormats.${column}: ${bad}`)
      if (column in valueMaps) problems.push(`${where}.dateFormats.${column}: a date column cannot also have valueMaps`)
      dateFormats[column] = format
    }
  }

  for (const required of spec.required) {
    if (!supplied.has(required)) problems.push(`${where}: required canonical column "${required}" is neither mapped nor given a constant${REQUIRED_COLUMN_HINTS[required] ?? ''}`)
  }
  return { rowsAboveHeader, wide, rowSelect, parentFrom, derived, dateFormats }
}

/**
 * COLUMNS THAT CARRY A VALUE INTO A COST OR A QUANTITY MUST BE READ FROM A SOURCE COLUMN, ROW BY ROW (VALUATION_COLUMN_NOT_DIRECT). A constant, a derived value or a value map
 * could hide a real per-row figure (a constant discount of 0 over a file that has discounts loads every line at its gross price). The per-line discount must also be
 * mapped (a map that leaves it out is refused, see the required columns), and where the map declares the source's headers, the discount header it names must be the one
 * that looks like a discount: a header that looks like a discount (DISCOUNT_HEADER_PATTERN) can only be mapped to lineDiscountPercent, and the pinned Qoblex header is
 * exactly "Discount (%)".
 * Stock-lot currency is NOT in this list: the Qoblex stock export is declared in one currency by a constant in its pinned map (the report has no currency column).
 */
export const DIRECT_COLUMNS: Partial<Record<DatasetName, readonly string[]>> = {
  'purchase-order-lines': ['lineDiscountPercent', 'unitCostForeign', 'qtyOrdered', 'qtyReceived'],
  'stock-lots': ['qty', 'unitCost', 'fxRateToBase'],
  transfers: ['qtyShipped', 'qtyReceived'],
}
/** Words for a discount in a source header (English, German, French, Italian, Spanish). */
export const DISCOUNT_HEADER_PATTERN = /disc|rabatt|remise|sconto|descuento/i
export const PINNED_DISCOUNT_HEADER = 'Discount (%)'

function directColumnProblems(
  where: string,
  name: DatasetName,
  columns: Record<string, string>,
  constants: Record<string, string>,
  valueMaps: Record<string, Record<string, string>>,
  derived: Record<string, string>,
  expectedHeaders: string[] | null,
  problems: string[],
): void {
  for (const column of DIRECT_COLUMNS[name] ?? []) {
    if (column in constants) problems.push(`${where}: VALUATION_COLUMN_NOT_DIRECT: "${column}" is given a constant; it must be mapped to a source column (a constant could hide a real per-row value)`)
    if (column in valueMaps) problems.push(`${where}: VALUATION_COLUMN_NOT_DIRECT: "${column}" has a valueMaps entry; it must be read as written from a source column`)
    if (column in derived) problems.push(`${where}: VALUATION_COLUMN_NOT_DIRECT: "${column}" is derived from another column; it must be mapped to a source column`)
  }
  if (name !== 'purchase-order-lines') return
  if (!('lineDiscountPercent' in columns) && !('lineDiscountPercent' in constants) && !('lineDiscountPercent' in derived)) return // reported as a missing required column
  const mapped = columns.lineDiscountPercent
  if (mapped !== undefined && expectedHeaders !== null) {
    if (expectedHeaders.includes(PINNED_DISCOUNT_HEADER) && mapped !== PINNED_DISCOUNT_HEADER) {
      problems.push(`${where}.columns.lineDiscountPercent: VALUATION_COLUMN_NOT_DIRECT: the file has the "${PINNED_DISCOUNT_HEADER}" header, so lineDiscountPercent must be mapped to exactly that header (found ${JSON.stringify(mapped)})`)
    }
    for (const header of expectedHeaders) {
      if (DISCOUNT_HEADER_PATTERN.test(header) && header !== mapped) problems.push(`${where}: the expected header ${JSON.stringify(header)} looks like a discount column but lineDiscountPercent is mapped to ${JSON.stringify(mapped)}; map the discount column to it (an unread discount loads at the gross price)`)
    }
  }
}

/**
 * THE DISCOUNT COLUMN IS CHECKED AGAINST THE ACTUAL FILE HEADERS, whether or not the map declares expectedHeaders: a discount-looking header is read ONLY as lineDiscountPercent
 * (DISCOUNT_COLUMN_MISROUTED: mapping "Discount (%)" to supplierRef while lineDiscountPercent reads a blank column would load gross prices), there is at most one
 * (DISCOUNT_COLUMN_AMBIGUOUS), and lineDiscountPercent reads a discount-looking header unless the map names its header deliberately in discountHeader (DISCOUNT_COLUMN_NOT_DECLARED).
 */
function discountHeaderProblems(file: string, header: string[], mapping: DatasetMapping, problems: string[]): void {
  const looks = [...new Set(header.filter((name) => DISCOUNT_HEADER_PATTERN.test(name)))]
  if (looks.length > 1) problems.push(`${file}: DISCOUNT_COLUMN_AMBIGUOUS: more than one header looks like a discount column (${JSON.stringify(looks)}); which one is the line discount cannot be decided`)
  for (const name of looks) {
    const to = Object.entries(mapping.columns).filter(([, source]) => source === name).map(([column]) => column)
    const wrong = to.filter((column) => column !== 'lineDiscountPercent')
    if (wrong.length > 0) problems.push(`${file}: DISCOUNT_COLUMN_MISROUTED: the discount-looking header ${JSON.stringify(name)} is mapped to ${wrong.join(', ')}; a discount header is read only as lineDiscountPercent`)
  }
  // THE ONE RULE, computed from the file's headers and the lineDiscountPercent mapping alone (not from what else reads a header: rowSelect, wide, derived and the rest cannot hide a discount header from it):
  // if the file has a discount-looking header, lineDiscountPercent reads exactly that header; discountHeader is an escape only for a file with none.
  const mapped = mapping.columns.lineDiscountPercent
  if (mapped === undefined) return
  if (looks.length > 0) {
    if (!looks.includes(mapped)) problems.push(`${file}: DISCOUNT_COLUMN_NOT_THE_DISCOUNT_HEADER: the file has the discount-looking header ${JSON.stringify(looks[0])} but lineDiscountPercent is mapped to ${JSON.stringify(mapped)}; lineDiscountPercent must read exactly that header (discountHeader does not override a discount-looking header)`)
  } else if (mapping.discountHeader !== mapped) {
    problems.push(`${file}: DISCOUNT_COLUMN_NOT_DECLARED: the file has no discount-looking header and lineDiscountPercent is mapped to ${JSON.stringify(mapped)}; if that is deliberate, name it in the map as discountHeader`)
  }
}

/** Why a required column is required, appended to the refusal. */
const REQUIRED_COLUMN_HINTS: Record<string, string> = {
  lineDiscountPercent: ' (PO_LINE_DISCOUNT_COLUMN_REQUIRED: the per-line discount must be read, or an omitted column would load every discounted line at its gross price; map the source\'s Discount (%) column to lineDiscountPercent)',
}

export function parseColumnMap(jsonText: string, label: string): ColumnMap {
  const problems: string[] = []
  let raw: unknown
  try {
    raw = JSON.parse(jsonText)
  } catch (error) {
    throw new InputError([`${label}: not valid JSON (${error instanceof Error ? error.message : String(error)})`])
  }
  if (!isPlainObject(raw)) throw new InputError([`${label}: the column map must be a JSON object`])
  for (const key of Object.keys(raw)) if (!MAP_KEYS.has(key)) problems.push(`${label}: unknown key "${key}"`)
  if (raw.formatVersion !== 1) problems.push(`${label}: formatVersion must be 1`)
  const source = raw.source
  if (typeof source !== 'string' || !(SOURCES as readonly string[]).includes(source)) {
    problems.push(`${label}: source must be one of ${SOURCES.join(', ')}`)
  }
  const datasets: Partial<Record<DatasetName, DatasetMapping>> = {}
  if (!isPlainObject(raw.datasets)) {
    problems.push(`${label}: datasets must be an object keyed by dataset name`)
  } else {
    for (const [name, entry] of Object.entries(raw.datasets)) {
      const where = `${label}: datasets.${name}`
      const spec = (DATASETS as Record<string, (typeof DATASETS)[DatasetName]>)[name]
      if (!spec) {
        problems.push(`${where}: unknown dataset (known: ${Object.keys(DATASETS).join(', ')})`)
        continue
      }
      if (typeof source === 'string' && !(spec.sources as readonly string[]).includes(source)) {
        problems.push(`${where}: a "${source}" export cannot feed this dataset (sources allowed: ${spec.sources.join(', ') || 'none; it is always a canonical file'})`)
        continue
      }
      if (!isPlainObject(entry)) {
        problems.push(`${where}: must be an object`)
        continue
      }
      for (const key of Object.keys(entry)) if (!DATASET_MAP_KEYS.has(key)) problems.push(`${where}: unknown key "${key}"`)
      if (entry.decimalSeparator !== undefined && entry.decimalSeparator !== '.') {
        problems.push(`${where}: decimalSeparator "${String(entry.decimalSeparator)}" is not supported; decimal commas are rejected, not converted (ask for a re-export with ".")`)
      }
      const delimiter = entry.delimiter === undefined ? ',' : entry.delimiter
      if (typeof delimiter !== 'string' || !DELIMITERS.has(delimiter)) problems.push(`${where}: delimiter must be one of ",", ";", "\\t", "|"`)
      const columns = stringRecord(entry.columns ?? {}, `${where}.columns`, problems)
      const constants = stringRecord(entry.constants ?? {}, `${where}.constants`, problems)
      const valueMaps: Record<string, Record<string, string>> = {}
      if (entry.valueMaps !== undefined) {
        if (!isPlainObject(entry.valueMaps)) problems.push(`${where}.valueMaps must be an object`)
        else for (const [column, map] of Object.entries(entry.valueMaps)) valueMaps[column] = stringRecord(map, `${where}.valueMaps.${column}`, problems)
      }
      let expectedHeaders: string[] | null = null
      if (entry.expectedHeaders !== undefined) {
        if (!Array.isArray(entry.expectedHeaders) || entry.expectedHeaders.some((value) => typeof value !== 'string')) {
          problems.push(`${where}.expectedHeaders must be an array of strings`)
        } else expectedHeaders = entry.expectedHeaders as string[]
      }
      const canonical = new Set(spec.columns)
      for (const where2 of [['columns', columns], ['constants', constants], ['valueMaps', valueMaps]] as const) {
        for (const column of Object.keys(where2[1])) {
          if (!canonical.has(column)) problems.push(`${where}.${where2[0]}: "${column}" is not a canonical column of ${name} (canonical: ${spec.columns.join(', ')})`)
        }
      }
      const bySource = new Map<string, string[]>()
      for (const [column, header] of Object.entries(columns)) {
        if (header.trim() === '') problems.push(`${where}.columns.${column}: the source header is empty`)
        bySource.set(header, [...(bySource.get(header) ?? []), column])
        if (column in constants) problems.push(`${where}: "${column}" is both mapped to a column and given a constant`)
      }
      for (const [header, mapped] of bySource) {
        if (mapped.length > 1) problems.push(`${where}.columns: source header "${header}" is mapped to more than one canonical column (${mapped.join(', ')}); that is ambiguous`)
      }
      const layout = parseLayoutKeys(entry, where, name, spec, { columns, constants, valueMaps }, problems)
      directColumnProblems(where, name as DatasetName, columns, constants, valueMaps, layout.derived, expectedHeaders, problems)
      let discountHeader: string | null = null
      if (entry.discountHeader !== undefined) {
        if (name !== 'purchase-order-lines') problems.push(`${where}.discountHeader: only the purchase-order-lines dataset has a discount`)
        else if (typeof entry.discountHeader !== 'string' || entry.discountHeader.trim() === '') problems.push(`${where}.discountHeader must be a non-empty string`)
        else if (columns.lineDiscountPercent !== entry.discountHeader) problems.push(`${where}.discountHeader: ${JSON.stringify(entry.discountHeader)} must be the header lineDiscountPercent is mapped to (found ${JSON.stringify(columns.lineDiscountPercent ?? null)})`)
        else discountHeader = entry.discountHeader
      }
      let nameColumn: string | null = null
      let nonStock: { column: string; value: string } | null = null
      if (entry.nameColumn !== undefined) {
        if (name !== 'products' && name !== 'stock-lots') problems.push(`${where}.nameColumn: only products and stock-lots carry a product name`)
        else if (typeof entry.nameColumn !== 'string' || entry.nameColumn.trim() === '') problems.push(`${where}.nameColumn must be a source header`)
        else nameColumn = entry.nameColumn
      }
      if (entry.nonStock !== undefined) {
        const n = entry.nonStock
        if (name !== 'products' && name !== 'stock-lots') problems.push(`${where}.nonStock: only products and stock-lots can be set non-stock`)
        else if (!isPlainObject(n) || typeof n.column !== 'string' || n.column.trim() === '' || typeof n.value !== 'string') problems.push(`${where}.nonStock must be { "column": <source header>, "value": <source value> }`)
        else nonStock = { column: n.column, value: n.value }
      }
      let ghostRows: { column: string; ghost: string; quantityColumn: string | null } | null = null
      if (entry.ghostRows !== undefined) {
        const g = entry.ghostRows
        if (name !== 'products' && name !== 'stock-lots') problems.push(`${where}.ghostRows: only products and stock-lots have ghost rows`)
        else if (!isPlainObject(g) || typeof g.column !== 'string' || g.column.trim() === '' || typeof g.ghost !== 'string' || g.ghost === '' || (g.quantityColumn !== undefined && typeof g.quantityColumn !== 'string')) problems.push(`${where}.ghostRows must be { "column": <source header>, "ghost": <value>, "quantityColumn"?: <source header> }`)
        else ghostRows = { column: g.column, ghost: g.ghost, quantityColumn: typeof g.quantityColumn === 'string' ? g.quantityColumn : null }
      }
      let blankStockIsZero = false
      if (entry.blankStockIsZero !== undefined) {
        if (name !== 'stock-lots' || layout.wide === null) problems.push(`${where}.blankStockIsZero: only a stock-lots map with a "wide" layout can state it`)
        else if (typeof entry.blankStockIsZero !== 'boolean') problems.push(`${where}.blankStockIsZero must be true or false`)
        else blankStockIsZero = entry.blankStockIsZero
      }
      datasets[name as DatasetName] = { columns, constants, valueMaps, expectedHeaders, discountHeader, nameColumn, nonStock, ghostRows, blankStockIsZero, delimiter: typeof delimiter === 'string' ? delimiter : ',', ...layout }
    }
  }
  if (problems.length > 0) throw new InputError(problems)
  return { source: source as SourceName, datasets }
}

// ---------------------------------------------------------------------------

export interface CanonRow {
  /** Physical line in the source file. Used for operator messages only; never for ordering. */
  line: number
  /** Every canonical column of the dataset, trimmed, NFC-normalised, '' when absent. */
  values: Record<string, string>
  /** products only: a later file's KIT or BOM row superseded this SKU's earlier VARIANT row (a variation with a recipe). The type is KIT or BOM; this says it is a WooCommerce variation. */
  variantRecipe?: true
}

export interface IngestRejection {
  line: number
  code: string
  reason: string
}

/**
 * One explanatory line of a read. `sku` and `quantity` are the structured form of the two notes a consumer must be able to act on without parsing the
 * text: GHOST_ROW_DROPPED (the ghost row's SKU and its quantity cell as written) and BLANK_STOCK_AS_ZERO (the SKU read as 0 on hand).
 */
export type IngestNote = {
  line: number
  code: string
  reason: string
  sku?: string
  quantity?: string
  /** GHOST_ROW_DROPPED in a wide file: the row's non-blank warehouse quantity cells as written, `CODE=value` joined by `; ` (empty when none or not a wide file). */
  cells?: string
  /** GHOST_ROW_DROPPED: true only when the all-warehouses total AND every warehouse quantity cell is blank or numerically zero. An unreadable cell is not zero. */
  zero?: boolean
}

export interface IngestedDataset {
  dataset: DatasetName
  file: string
  sha256: string
  bytes: number
  hadBom: boolean
  blankRows: number
  rows: CanonRow[]
  rejected: IngestRejection[]
  /** Source columns no canonical column reads. Listed in the report so a forgotten column is visible. */
  unmappedHeaders: string[]
  /**
   * Canonical records read (rows + rejected). Blank lines are not data records, and neither are rows the map's `rowSelect`
   * skipped. In a wide-warehouse-blocks file one source row is one record PER warehouse block.
   */
  recordsRead: number
  /** Rows the map's closed `rowSelect.skip` list deliberately left out, by the value that skipped them. Not records. */
  rowsSkipped: Record<string, number>
  /** Explanatory lines the read adds to the report (INFO): ghost rows dropped, stock ignored on a KIT decided by the owner. */
  notes?: IngestNote[]
  /**
   * Rows a LATER file of the same dataset deliberately replaced (manifest `supersedesEarlier`), with the line they were on.
   * They are records read, and the transform books each as EXCLUDED, so the accounting still reconciles.
   */
  superseded: Array<{ line: number; key: string; reason: string }>
  /**
   * Wide files only: the per-row key (canonical column) and every source row's key with its line, including rows that were later rejected.
   * mergeIngested uses it to refuse a key that appears in more than one file.
   */
  wideKey: { column: string; keys: Array<{ key: string; line: number }> } | null
  /** One entry per file read into this dataset (several when a manifest lists the dataset more than once). */
  parts: Array<{ file: string; sha256: string; bytes: number }>
}

/** A dataset read from several files: line numbers of part N are reported as N * PART_LINE_STRIDE + the physical line (part 0 is the first file listed). */
export const PART_LINE_STRIDE = 1_000_000

/**
 * Merge the files of one dataset. A part flagged `supersedesEarlier` (products only) replaces rows of EARLIER parts that have the same SKU
 * (compared upper-case, as the importers do); the replaced rows are kept in `superseded`, never silently dropped.
 */
export function mergeIngested(parts: IngestedDataset[], supersedes: boolean[] = parts.map(() => false)): IngestedDataset {
  if (parts.length === 1 && !supersedes[0]) return parts[0]
  const first = parts[0]
  const superseded: IngestedDataset['superseded'] = parts.flatMap((part, index) => part.superseded.map((entry) => ({ ...entry, line: Number((entry.line + index * PART_LINE_STRIDE).toFixed(2)) })))
  const kept: CanonRow[][] = parts.map((part) => [...part.rows])
  const conflicts: IngestRejection[] = []
  const at = (line: number, index: number) => Number((line + index * PART_LINE_STRIDE).toFixed(2))
  parts.forEach((part, index) => {
    if (!supersedes[index]) return
    // Earlier rows with the same SKU are MERGED into the later row, never just dropped: a field the later file does not read (or leaves blank)
    // keeps the earlier value; a non-blank field that disagrees rejects the later row; the type may only change SIMPLE -> KIT/BOM.
    const matches = new Map<string, Array<{ row: CanonRow; part: number }>>()
    for (let earlier = 0; earlier < index; earlier++) {
      for (const row of kept[earlier]) {
        const key = row.values.sku.toUpperCase()
        if (key !== '') matches.set(key, [...(matches.get(key) ?? []), { row, part: earlier }])
      }
    }
    const replaced = new Set<CanonRow>()
    const rows: CanonRow[] = []
    for (const row of kept[index]) {
      const list = matches.get(row.values.sku.toUpperCase())
      if (!list) {
        rows.push(row)
        continue
      }
      const values = { ...row.values }
      const filled: string[] = []
      const problems: string[] = []
      let variantRecipe = false
      for (const column of Object.keys(values)) {
        const earlierValues = [...new Set(list.map((match) => match.row.values[column] ?? '').filter((value) => value !== ''))]
        if (column === 'type') {
          const ok = earlierValues.every((value) => value === values.type || (value === 'SIMPLE' && (values.type === 'KIT' || values.type === 'BOM')) || (value === 'VARIANT' && (values.type === 'KIT' || values.type === 'BOM')))
          if (!ok) problems.push(`type ${JSON.stringify(earlierValues)} -> ${JSON.stringify(values.type)} (only SIMPLE or VARIANT -> KIT or BOM may change)`)
          else if (earlierValues.includes('VARIANT') && (values.type === 'KIT' || values.type === 'BOM')) variantRecipe = true
          continue
        }
        const all = [...new Set([...earlierValues, ...(values[column] !== '' ? [values[column]] : [])])]
        if (all.length > 1) problems.push(`${column} differs (${all.map((value) => JSON.stringify(value)).join(' vs ')})`)
        else if (values[column] === '' && all.length === 1) {
          values[column] = all[0]
          filled.push(column)
        }
      }
      for (const match of list) {
        // One earlier row can be matched by several later rows (a product listed in several groups): it is replaced, and booked, once.
        if (replaced.has(match.row)) continue
        replaced.add(match.row)
        superseded.push({
          line: at(match.row.line, match.part),
          key: match.row.values.sku,
          reason: problems.length > 0
            ? `replaced by the row for the same SKU in ${part.file}, which was then rejected for a conflict`
            : `replaced by the row for the same SKU in ${part.file} (the manifest says that file supersedes earlier ones)${filled.length > 0 ? `; kept from this row: ${filled.join(', ')}` : ''}`,
        })
      }
      if (problems.length > 0) {
        conflicts.push({ line: at(row.line, index), code: 'SUPERSEDE_CONFLICT', reason: `the earlier row(s) for this SKU disagree with this one: ${problems.join('; ')}. Nothing is overwritten silently; fix the data or make the exports agree` })
      } else rows.push({ line: row.line, values, ...(variantRecipe ? { variantRecipe: true as const } : {}) })
    }
    kept[index] = rows
    for (let earlier = 0; earlier < index; earlier++) kept[earlier] = kept[earlier].filter((row) => !replaced.has(row))
  })
  // A wide report is one row per key ACROSS FILES too: a key present in more than one file refuses EVERY source row that carries it, in every
  // file, whether that row was accepted (its block records are replaced by one rejection) or already refused (its existing rejection is
  // extended to name the other files and lines). One disposition per source row either way.
  const crossRejected: IngestRejection[] = []
  const rejectedOf: IngestRejection[][] = parts.map((part) => [...part.rejected])
  let removedRecords = 0
  const keyColumn = parts.find((part) => part.wideKey)?.wideKey?.column
  if (keyColumn) {
    const where = new Map<string, Array<{ part: number; line: number }>>()
    parts.forEach((part, index) => {
      for (const entry of part.wideKey?.keys ?? []) where.set(entry.key, [...(where.get(entry.key) ?? []), { part: index, line: entry.line }])
    })
    const spread = new Map([...where].filter(([, list]) => new Set(list.map((entry) => entry.part)).size > 1))
    if (spread.size > 0) {
      parts.forEach((part, index) => {
        if (!part.wideKey) return
        const accepted = new Map<number, CanonRow[]>()
        const stay: CanonRow[] = []
        for (const row of kept[index]) {
          if (spread.has(idToken(row.values[keyColumn] ?? ''))) accepted.set(Math.floor(row.line), [...(accepted.get(Math.floor(row.line)) ?? []), row])
          else stay.push(row)
        }
        const seenLines = new Set<number>()
        for (const entry of part.wideKey.keys) {
          const list = spread.get(entry.key)
          if (!list || seenLines.has(entry.line)) continue
          seenLines.add(entry.line)
          const others = list.filter((other) => other.part !== index).map((other) => `${parts[other.part].file} line ${other.line}`)
          const removed = accepted.get(entry.line)
          if (removed) {
            removedRecords += removed.length
            crossRejected.push({
              line: at(entry.line, index),
              code: 'DUPLICATE_SOURCE_ROW',
              reason: `${keyColumn} ${JSON.stringify(removed[0].values[keyColumn])} is also on ${others.join(', ')}; a one-row-per-key report must not repeat a key across files, and warehouse quantities of two rows are never added together. Fix it in the source`,
            })
          } else {
            // Already refused inside its own file: say where else the key is, so no offending row is left unexplained.
            rejectedOf[index] = rejectedOf[index].map((rejection) => (rejection.line === entry.line && !rejection.reason.includes(' Also on ') ? { ...rejection, reason: `${rejection.reason}. Also on ${others.join(', ')} (the key repeats across files)` } : rejection))
          }
        }
        kept[index] = stay
      })
    }
  }
  const rowsSkipped: Record<string, number> = {}
  const unmapped: string[] = []
  for (const part of parts) {
    for (const [key, count] of Object.entries(part.rowsSkipped)) rowsSkipped[key] = (rowsSkipped[key] ?? 0) + count
    for (const name of part.unmappedHeaders) if (!unmapped.includes(name)) unmapped.push(name)
  }
  const offset = (index: number) => index * PART_LINE_STRIDE
  const shifted = (line: number, index: number) => Number((line + offset(index)).toFixed(2))
  return {
    dataset: first.dataset,
    file: parts.map((part) => part.file).join(' + '),
    sha256: createHash('sha256').update(parts.map((part) => part.sha256).join('\n')).digest('hex'),
    bytes: parts.reduce((total, part) => total + part.bytes, 0),
    hadBom: parts.some((part) => part.hadBom),
    blankRows: parts.reduce((total, part) => total + part.blankRows, 0),
    rows: kept.flatMap((rows, index) => rows.map((row) => ({ ...row, line: shifted(row.line, index) }))),
    rejected: [...rejectedOf.flatMap((list, index) => list.map((rejection) => ({ ...rejection, line: shifted(rejection.line, index) }))), ...conflicts, ...crossRejected],
    unmappedHeaders: unmapped,
    notes: parts.flatMap((part, index) => (part.notes ?? []).map((note) => ({ ...note, line: shifted(note.line, index) }))),
    recordsRead: parts.reduce((total, part) => total + part.recordsRead, 0) - removedRecords + crossRejected.length,
    superseded,
    wideKey: null,
    rowsSkipped,
    parts: parts.flatMap((part) => part.parts),
  }
}

/**
 * Trim, NFC-normalise, and turn CR and CRLF inside a value into LF: the importers' reader does the same to a quoted newline,
 * so what is written is exactly what they will read.
 */
function clean(value: string): string {
  return value.normalize('NFC').replace(/\r\n?/g, '\n').trim()
}

function hint(wanted: string, headers: string[]): string {
  const folded = wanted.toLowerCase().replace(/[^a-z0-9]/g, '')
  const near = headers.filter((header) => header.toLowerCase().replace(/[^a-z0-9]/g, '') === folded)
  return near.length > 0 ? ` A similar header exists (${near.map((h) => JSON.stringify(h)).join(', ')}); it was NOT used, correct the column map if it is the right one.` : ''
}

/**
 * The identity of one canonical record from a wide-warehouse-blocks file: source line L, warehouse block B (1-based, file order)
 * is reported as L.0B (line 12, block 3 = 12.03), so every record has its own number and its own disposition.
 * A row refused before it is split into blocks (ragged, unlisted row kind) is one record, reported as the plain line.
 */
export function slotLine(line: number, position: number): number {
  return Number((line + (position + 1) / 100).toFixed(2))
}

interface Block {
  label: string
  code: string
  start: number
  end: number
  /** canonical column -> index in the header row */
  index: Map<string, number>
}

/** Lay out the warehouse blocks of a wide file, or say precisely why the file does not fit the declared layout. */
function layoutBlocks(wide: WideLayout, labelRow: string[], header: string[], file: string, problems: string[]): Block[] {
  const labelCount = new Map<string, number>()
  const found: Array<{ label: string; at: number }> = []
  labelRow.forEach((cell, at) => {
    const label = cell.trim()
    if (label === '') return
    labelCount.set(label, (labelCount.get(label) ?? 0) + 1)
    found.push({ label, at })
  })
  if (labelRow.length !== header.length) {
    problems.push(`${file}: the label row has ${labelRow.length} cell(s) but the header row has ${header.length}; the blocks cannot be laid out`)
    return []
  }
  let ok = true
  for (const [label, count] of labelCount) {
    if (count > 1) {
      problems.push(`${file}: warehouse label ${JSON.stringify(label)} appears ${count} times in the label row; every label must be unique`)
      ok = false
    }
    if (!Object.prototype.hasOwnProperty.call(wide.warehouses, label)) {
      problems.push(`${file}: warehouse label ${JSON.stringify(label)} is not in the column map's wide.warehouses (declared: ${JSON.stringify(Object.keys(wide.warehouses))}); a new or renamed warehouse is never guessed`)
      ok = false
    }
  }
  for (const label of Object.keys(wide.warehouses)) {
    if (!labelCount.has(label)) {
      problems.push(`${file}: the column map declares warehouse ${JSON.stringify(label)} but the file's label row has no such label (found ${JSON.stringify(found.map((entry) => entry.label))})`)
      ok = false
    }
  }
  if (!ok) return []
  const starts = found.map((entry) => ({ ...entry, start: wide.blockStart === 'after-label' ? entry.at + 1 : entry.at }))
  const blocks: Block[] = []
  starts.forEach((entry, position) => {
    const end = position + 1 < starts.length ? starts[position + 1].start - 1 : header.length - 1
    const index = new Map<string, number>()
    for (const [column, wanted] of Object.entries(wide.blockColumns)) {
      const at: number[] = []
      for (let i = entry.start; i <= end; i++) if (header[i] === wanted) at.push(i)
      if (at.length === 1) index.set(column, at[0])
      else {
        problems.push(
          `${file}: warehouse block ${JSON.stringify(entry.label)} (columns ${entry.start + 1}-${Math.max(entry.start, end) + 1}) has header ${JSON.stringify(wanted)} ${at.length} time(s); each block must contain it exactly once, so the block is incomplete or the export changed`,
        )
      }
    }
    blocks.push({ label: entry.label, code: wide.warehouses[entry.label], start: entry.start, end, index })
  })
  return blocks
}

export function ingestDataset(dataset: DatasetName, bytes: Uint8Array, file: string, mapping: DatasetMapping | null, decisions?: IngestDecisions): IngestedDataset {
  const spec = DATASETS[dataset]
  const sha256 = createHash('sha256').update(bytes).digest('hex')
  let text: string
  try {
    text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes)
  } catch {
    throw new InputError([`${file}: not valid UTF-8 (re-export as UTF-8; the tool does not guess another encoding)`])
  }
  let parsed
  try {
    parsed = parseCsvStrict(text, mapping?.delimiter ?? ',')
  } catch (error) {
    if (error instanceof CsvFormatError) throw new InputError([`${file}: ${error.message}`])
    throw error
  }
  const problems: string[] = []
  let header = parsed.header
  let records = parsed.rows
  let labelRow: string[] | null = null
  if (mapping && mapping.rowsAboveHeader === 1) {
    labelRow = parsed.header
    if (records.length === 0) throw new InputError([`${file}: the column map expects a label row above the header row, but the file has only one row`])
    header = records[0].cells.map((value) => value.trim())
    records = records.slice(1)
  }
  if ((labelRow ?? header).some((value) => value.includes('\ufeff')) || header.some((value) => value.includes('\ufeff'))) {
    problems.push(`${file}: a header contains a byte-order mark in the middle of the row`)
  }

  const headerCount = new Map<string, number>()
  for (const name of header) headerCount.set(name, (headerCount.get(name) ?? 0) + 1)

  // canonical column -> index in the source file
  const indexOf = new Map<string, number>()
  const readIndexes = new Set<number>()
  let blocks: Block[] = []
  const totalIndex = new Map<string, number>()
  let selectIndexes: number[] = []
  let nameIndex = -1
  let nonStockIndex = -1
  let ghostIndex = -1
  let ghostQtyIndex = -1
  let parentKindIndex = -1
  let parentSkuIndex = -1
  if (mapping === null) {
    const canonical = new Set(spec.columns)
    for (const name of header) {
      if (!canonical.has(name)) problems.push(`${file}: "${name}" is not a canonical column of ${dataset} (canonical: ${spec.columns.join(', ')})`)
      if ((headerCount.get(name) ?? 0) > 1) problems.push(`${file}: header "${name}" appears more than once`)
    }
    for (const required of spec.required) if (!header.includes(required)) problems.push(`${file}: required column "${required}" is missing${REQUIRED_COLUMN_HINTS[required] ?? ''}`)
    header.forEach((name, index) => {
      if (canonical.has(name)) {
        indexOf.set(name, index)
        readIndexes.add(index)
      }
    })
  } else {
    if (mapping.expectedHeaders && JSON.stringify(mapping.expectedHeaders) !== JSON.stringify(header)) {
      problems.push(`${file}: the header row differs from expectedHeaders in the column map (the export format may have changed). Expected ${JSON.stringify(mapping.expectedHeaders)}, found ${JSON.stringify(header)}`)
    }
    const locate = (source: string, what: string): number => {
      const count = headerCount.get(source) ?? 0
      if (count === 0) {
        problems.push(`${file}: mapped header ${JSON.stringify(source)} (for ${what}) is not in the file. The file's headers are ${JSON.stringify(header)}.${hint(source, header)}`)
        return -1
      }
      if (count > 1) {
        problems.push(`${file}: mapped header ${JSON.stringify(source)} (for ${what}) appears ${count} times; which column is meant is ambiguous`)
        return -1
      }
      return header.indexOf(source)
    }
    for (const [column, source] of Object.entries(mapping.columns)) {
      const at = locate(source, column)
      if (at >= 0) {
        indexOf.set(column, at)
        readIndexes.add(at)
      }
    }
    if (dataset === 'purchase-order-lines') discountHeaderProblems(file, header, mapping, problems)
    if (mapping.rowSelect) {
      selectIndexes = mapping.rowSelect.map((selector) => locate(selector.column, 'rowSelect'))
      for (const at of selectIndexes) if (at >= 0) readIndexes.add(at)
    }
    if (mapping.nameColumn) {
      nameIndex = locate(mapping.nameColumn, 'nameColumn')
      if (nameIndex >= 0) readIndexes.add(nameIndex)
    }
    if (mapping.nonStock) {
      nonStockIndex = locate(mapping.nonStock.column, 'nonStock.column')
      if (nonStockIndex >= 0) readIndexes.add(nonStockIndex)
    }
    if (mapping.ghostRows) {
      ghostIndex = locate(mapping.ghostRows.column, 'ghostRows.column')
      if (ghostIndex >= 0) readIndexes.add(ghostIndex)
      if (mapping.ghostRows.quantityColumn) ghostQtyIndex = header.indexOf(mapping.ghostRows.quantityColumn)
    }
    if (mapping.parentFrom) {
      parentKindIndex = locate(mapping.parentFrom.column, 'parentFrom.column')
      parentSkuIndex = locate(mapping.parentFrom.skuColumn, 'parentFrom.skuColumn')
      if (parentKindIndex >= 0) readIndexes.add(parentKindIndex)
      if (parentSkuIndex >= 0) readIndexes.add(parentSkuIndex)
    }
    if (mapping.wide && labelRow) {
      const before = problems.length
      blocks = layoutBlocks(mapping.wide, labelRow, header, file, problems)
      if (blocks.length > 0 && problems.length === before) {
        for (const [column, at] of indexOf) {
          if (at >= blocks[0].start) problems.push(`${file}: column ${JSON.stringify(header[at])} (for ${column}) lies inside a warehouse block (it starts at column ${blocks[0].start + 1}); a per-row column must come before the first block`)
        }
        for (const block of blocks) for (const at of block.index.values()) readIndexes.add(at)
        for (const [column, wanted] of Object.entries(mapping.wide.totals)) {
          const at: number[] = []
          for (let i = 0; i < blocks[0].start; i++) if (header[i] === wanted) at.push(i)
          if (at.length !== 1) problems.push(`${file}: the total header ${JSON.stringify(wanted)} (for ${column}) appears ${at.length} time(s) before the first warehouse block; it must appear exactly once, or the rows cannot be reconciled`)
          else {
            totalIndex.set(column, at[0])
            readIndexes.add(at[0])
          }
        }
      }
    }
  }
  if (problems.length > 0) throw new InputError(problems)

  const rows: CanonRow[] = []
  const rejected: IngestRejection[] = []
  const rowsSkipped: Record<string, number> = {}
  // OWNER DECISIONS, applied to the cells as they are read (before the wide keys, the row selection and the value maps see them):
  // a blank SKU is filled from sku-name-overrides by the exact product name, and a SKU on non-stock-skus has its kind cell overwritten.
  const skuAt = mapping ? indexOf.get('sku') : undefined
  const notes: IngestNote[] = []
  const kindFromDecision = new Map<number, string>()
  const nonStockConflicts = new Map<number, string>()
  const nonStockQtyNotes = new Map<number, { line: number; code: string; reason: string }>()
  const ghostLines = new Set<number>()
  const quantityOf = (cells: string[]): string => {
    const at = totalIndex.get('qty') ?? ghostQtyIndex
    return at !== undefined && at >= 0 ? clean(cells[at]) : '(not read)'
  }
  // A ghost is zero only when the total AND every warehouse cell say so: a total of 0 over MIL1 +5 / CAMBRIDGE -5 is stock the export shows.
  const ghostCells = (cells: string[]): { text: string; zero: boolean } => {
    const parts: string[] = []
    let zero = true
    for (const block of blocks) {
      const at = block.index.get('qty')
      if (at === undefined) continue
      const raw = clean(cells[at])
      if (raw === '') continue
      parts.push(`${block.code}=${raw}`)
      const parsed = parseDecimal(raw, 'qty', { maxIntDigits: 12, maxDp: 6 }, { allowNegative: true })
      if (!(parsed.ok && parsed.value.isZero())) zero = false
    }
    return { text: parts.join('; '), zero }
  }
  const ghostTotalIsZero = (total: string): boolean => {
    if (total === '') return true
    const parsed = parseDecimal(total, 'qty', { maxIntDigits: 12, maxDp: 6 }, { allowNegative: true })
    return parsed.ok && parsed.value.isZero()
  }
  if (mapping && decisions && skuAt !== undefined) {
    const sourceKind = (type: string): string => {
      const mapped = Object.entries(mapping.valueMaps.type ?? {}).find(([, canonical]) => canonical === type)
      return mapped ? mapped[0] : type.toLowerCase().replace(/_/g, '-')
    }
    for (const record of records) {
      if (record.cells.length !== header.length) continue
      const sku = clean(record.cells[skuAt])
      const name = nameIndex >= 0 ? clean(record.cells[nameIndex]) : ''
      if (sku === '' && nameIndex >= 0) {
        const fill = decisions.skuByName.get(name)
        if (fill !== undefined) {
          record.cells[skuAt] = fill
          const type = decisions.typeByName?.get(name)
          if (type && nonStockIndex >= 0) {
            record.cells[nonStockIndex] = sourceKind(type)
            kindFromDecision.set(record.line, type)
          }
        }
      }
      if (nonStockIndex >= 0 && mapping.nonStock && decisions.nonStockSkus.has(decisionSkuKey(record.cells[skuAt]))) {
        // The decision fills a kind the source does not state (blank or Unknown) or confirms a non-inventory one. A source that STATES a stock-bearing
        // (or any other) kind contradicts the decision: the row is refused, never overwritten (a SKU wrongly listed would lose its stock silently).
        const stated = clean(record.cells[nonStockIndex])
        const statedType = Object.entries(mapping.valueMaps.type ?? {}).find(([k]) => k.toLowerCase() === stated.toLowerCase())?.[1]
        if (stated === '' || stated.toLowerCase() === 'unknown' || statedType === 'NON_INVENTORY' || stated.toLowerCase() === mapping.nonStock.value.toLowerCase()) {
          const qtyAt = totalIndex.get('qty') ?? indexOf.get('qty') ?? ghostQtyIndex
          const raw = qtyAt !== undefined && qtyAt >= 0 ? clean(record.cells[qtyAt]) : ''
          const parsedQty = raw === '' ? null : parseDecimal(raw, 'qty', { maxIntDigits: 12, maxDp: 6 }, { allowNegative: true })
          if (parsedQty !== null && !(parsedQty.ok && parsedQty.value.isZero())) {
            nonStockQtyNotes.set(record.line, { line: record.line, code: 'NON_STOCK_QTY_IGNORED', reason: `SKU ${clean(record.cells[skuAt])} line ${record.line} is non-stock by the owner's decision but states a quantity of ${raw}: it is ignored, not loaded` })
          }
          record.cells[nonStockIndex] = mapping.nonStock.value
        } else {
          nonStockConflicts.set(record.line, `SKU ${clean(record.cells[skuAt])} is on the non-stock-skus decisions list but the source states the type ${JSON.stringify(stated)}${statedType ? ` (${statedType})` : ''}; the decision only fills a blank or Unknown type, so the row is refused. Fix the source type or remove the SKU from the list`)
        }
      }
    }
  }
  // GHOST ROWS: of several rows for one SKU, exactly one typed (not `ghost`) keeps its place and the ghosts are dropped, each reported with its quantity.
  // Two typed rows, or only ghosts, are left alone: they are refused as duplicates downstream.
  if (mapping?.ghostRows && skuAt !== undefined && ghostIndex >= 0) {
    const ghost = mapping.ghostRows.ghost
    const bySku = new Map<string, typeof records>()
    // Only rows no selector deliberately skips take part: a skipped row is not a row of this dataset, so it can neither be "the typed row" that
    // justifies dropping another row nor be dropped itself (otherwise a SKU whose typed row is Deleted would vanish behind a dropped Unknown one).
    const skippedByMap = (record: (typeof records)[number]) => (mapping.rowSelect ?? []).some((selector, i) => selectIndexes[i]! >= 0 && selector.skip.includes(clean(record.cells[selectIndexes[i]!])))
    for (const record of records) {
      if (record.cells.length !== header.length) continue
      if (skippedByMap(record)) continue
      const key = decisionSkuKey(record.cells[skuAt])
      if (key !== '') bySku.set(key, [...(bySku.get(key) ?? []), record])
    }
    for (const group of bySku.values()) {
      if (group.length < 2) continue
      const typed = group.filter((r) => clean(r.cells[ghostIndex]) !== ghost)
      if (typed.length !== 1) continue
      for (const r of group) {
        if (r === typed[0]) continue
        ghostLines.add(r.line)
        rowsSkipped['ghost row dropped'] = (rowsSkipped['ghost row dropped'] ?? 0) + 1
        const ghostQty = quantityOf(r.cells)
        const wideCells = ghostCells(r.cells)
        const cellsNote = wideCells.text === '' ? '' : ` (warehouse cells ${wideCells.text})`
        notes.push({ line: r.line, code: 'GHOST_ROW_DROPPED', sku: clean(r.cells[skuAt]), quantity: ghostQty, cells: wideCells.text, zero: ghostTotalIsZero(ghostQty) && wideCells.zero, reason: `ghost row dropped: SKU ${clean(r.cells[skuAt])} line ${r.line} is typed ${JSON.stringify(ghost)} and quantity ${ghostQty}${cellsNote}; the typed row on line ${typed[0].line} (quantity ${quantityOf(typed[0].cells)}) is kept` })
      }
    }
  }
  const emissions = blocks.length > 0 ? blocks : [null]
  // A wide file is one row per key: every row that shares its key with another row is refused, whatever else it says, because the
  // warehouse quantities of two rows are never to be added together (the report cannot say whether it repeated a row or listed a second one).
  const repeated = new Set<string>()
  let wideKeys: Array<{ key: string; line: number }> | null = null
  if (mapping?.wide) {
    const keyAt = indexOf.get(mapping.wide.uniqueBy)
    const seen = new Map<string, number>()
    wideKeys = []
    if (keyAt !== undefined) {
      for (const record of records) {
        if (record.cells.length !== header.length) continue
        if (ghostLines.has(record.line)) continue
        // A row the map deliberately SKIPS is not part of this dataset, so its key is not a key of the dataset (rows that are kept, or refused
        // later, still count: a refused row is still a row that said something about that key).
        if (mapping.rowSelect && mapping.rowSelect.some((selector, i) => selectIndexes[i]! >= 0 && selector.skip.includes(clean(record.cells[selectIndexes[i]!])))) continue
        const key = wideKeyOf(mapping, record.cells[keyAt])
        if (key !== '') {
          seen.set(key, (seen.get(key) ?? 0) + 1)
          wideKeys.push({ key, line: record.line })
        }
      }
      for (const [key, count] of seen) if (count > 1) repeated.add(key)
    }
  }
  // The SKU of the latest parent row. null = unknown (nothing seen yet, or the latest parent row was unreadable): children are refused.
  let parent: string | null = null
  const dateFormats = mapping?.dateFormats ?? {}
  const derived = mapping?.derived ?? {}

  // set by the wide-total check for a row that is blank everywhere; reported only if the row is then actually emitted (not a ghost, not refused)
  let blankZeroNote: IngestNote | null = null
  for (const record of records) {
    blankZeroNote = null
    if (record.cells.length !== header.length) {
      rejected.push({
        line: record.line,
        code: 'RAGGED_ROW',
        reason: `the row has ${record.cells.length} cell(s) but the header has ${header.length}; a short or long row is never padded or truncated`,
      })
      if (mapping?.parentFrom) parent = null
      continue
    }
    const conflict = nonStockConflicts.get(record.line)
    // A row ANOTHER selector skips (for example State Deleted) is not a row of this dataset: it is not refused for the decision. The kind selector itself is not
    // consulted (a stated kit would be skipped by it, which is the contradiction being refused).
    if (conflict !== undefined && !(mapping?.rowSelect ?? []).some((selector, i) => selectIndexes[i]! >= 0 && selectIndexes[i] !== nonStockIndex && selector.skip.includes(clean(record.cells[selectIndexes[i]!])))) {
      rejected.push({ line: record.line, code: 'NON_STOCK_DECISION_CONFLICT', reason: conflict })
      continue
    }
    if (mapping?.wide) {
      const keyAt = indexOf.get(mapping.wide.uniqueBy)!
      const key = clean(record.cells[keyAt])
      if (repeated.has(wideKeyOf(mapping, record.cells[keyAt]))) {
        rejected.push({
          line: record.line,
          code: 'DUPLICATE_SOURCE_ROW',
          reason: `${mapping.wide.uniqueBy} ${JSON.stringify(key)} appears on more than one row of this one-row-per-key report; every row carrying it is refused because their warehouse quantities must never be added together. Fix it in the source`,
        })
        if (mapping.parentFrom) parent = null
        continue
      }
      let mismatch: string | null = null
      blankZeroNote = null
      // A row the map (or a decision, which rewrites the kind cell) SKIPS is not stock and is never total-checked: its stock cells are ignored, not refused.
      const skippedRow = mapping.rowSelect !== null && mapping.rowSelect.some((selector, i) => selectIndexes[i]! >= 0 && selector.skip.includes(clean(record.cells[selectIndexes[i]!])))
      for (const [column, totalAt] of skippedRow ? [] : totalIndex) {
        if (mapping.blankStockIsZero && clean(record.cells[totalAt]) === '') {
          // Owner ruling: a blank total beside warehouse cells that are all blank or numerically exactly zero is 0 on hand. Zero is judged by the
          // same decimal parser as every other cell (never a string compare); any non-zero or unparseable cell falls through to the normal
          // reconciliation, which refuses the row as WIDE_TOTAL_MISMATCH.
          let zeroCells = 0
          let allBlankOrZero = true
          for (const block of blocks) {
            const raw = clean(record.cells[block.index.get(column)!])
            if (raw === '') continue
            const cell = parseDecimal(raw, column, { maxIntDigits: 12, maxDp: 6 }, { allowNegative: true })
            if (cell.ok && cell.value.isZero()) zeroCells++
            else { allBlankOrZero = false; break }
          }
          if (allBlankOrZero) {
            // Said per row; the cells are read as 0 so the sum check passes.
            record.cells[totalAt] = '0'
            for (const block of blocks) record.cells[block.index.get(column)!] = '0'
            const stated = zeroCells === 0 ? 'blank' : zeroCells === blocks.length ? 'zero' : 'blank or zero'
            blankZeroNote = { line: record.line, code: 'BLANK_STOCK_AS_ZERO', sku: skuAt !== undefined ? clean(record.cells[skuAt]) : '', reason: `SKU ${skuAt !== undefined ? clean(record.cells[skuAt]) : '(no SKU)'} line ${record.line}: the all-warehouses ${column} is blank and every warehouse ${column} cell is ${stated}; loaded as 0 on hand by the map's blankStockIsZero (owner ruling)` }
            continue
          }
        }
        const total = parseDecimal(clean(record.cells[totalAt]), column, { maxIntDigits: 12, maxDp: 6 }, { allowNegative: true })
        let blockSum = new D(0)
        let readable = total.ok
        for (const block of blocks) {
          const cell = parseDecimal(clean(record.cells[block.index.get(column)!]), column, { maxIntDigits: 12, maxDp: 6 }, { allowNegative: true })
          if (cell.ok) blockSum = blockSum.plus(cell.value)
          else readable = false
        }
        if (!readable) mismatch = `the all-warehouses ${column} or a warehouse ${column} cell is blank or not a plain number, so the row cannot be reconciled`
        else if (total.ok && !total.value.eq(blockSum)) mismatch = `the all-warehouses ${column} is ${total.value.toFixed()} but the warehouse blocks add up to ${blockSum.toFixed()}; a warehouse cell is missing, changed or misaligned (negative balances count)`
      }
      if (mismatch !== null) {
        rejected.push({ line: record.line, code: 'WIDE_TOTAL_MISMATCH', reason: mismatch })
        if (mapping.parentFrom) parent = null
        continue
      }
    }
    if (mapping?.parentFrom && parentKindIndex >= 0 && mapping.parentFrom.parentValues.includes(clean(record.cells[parentKindIndex]))) {
      const sku = clean(record.cells[parentSkuIndex])
      parent = sku === '' ? null : sku
    }
    if (ghostLines.has(record.line)) continue
    if (mapping?.rowSelect) {
      // EVERY selector must pass. A deliberate skip on ANY selector leaves the row out (counted under that value) BEFORE any other selector's
      // keep list is judged, so a Deleted row of an unlisted type is skipped, not refused. Only a row nothing skips is refused, on the first
      // selector whose value is in neither list.
      const kinds = mapping.rowSelect.map((selector, i) => (selectIndexes[i]! >= 0 ? clean(record.cells[selectIndexes[i]!]) : null))
      const skipped = mapping.rowSelect.findIndex((selector, i) => kinds[i] !== null && selector.skip.includes(kinds[i]!))
      if (skipped >= 0) {
        const kind = kinds[skipped]!
        rowsSkipped[kind] = (rowsSkipped[kind] ?? 0) + 1
        const qtyNote = nonStockQtyNotes.get(record.line)
        // Only when the non-stock kind is what skips the row: a row another selector also skips (for example State Deleted) is not a row of this dataset, so its quantity is not reported.
        const alsoSkippedElsewhere = mapping.rowSelect.some((selector, i) => selectIndexes[i]! >= 0 && selectIndexes[i] !== nonStockIndex && selector.skip.includes(clean(record.cells[selectIndexes[i]!])))
        if (qtyNote !== undefined && dataset === 'stock-lots' && selectIndexes[skipped] === nonStockIndex && !alsoSkippedElsewhere) notes.push(qtyNote)
        if (kindFromDecision.get(record.line) === 'KIT' && dataset === 'stock-lots' && skuAt !== undefined) {
          notes.push({ line: record.line, code: 'KIT_STOCK_IGNORED', reason: `SKU ${clean(record.cells[skuAt])} is a KIT by the owner's decision: the on-hand quantity ${quantityOf(record.cells)} on line ${record.line} is Qoblex's computed availability, not stock, and is not loaded` })
        }
        continue
      }
      if (skuAt !== undefined && clean(record.cells[skuAt]) === '' && nameIndex >= 0) {
        rejected.push({
          line: record.line,
          code: 'BLANK_SKU',
          reason: `the row for product ${JSON.stringify(clean(record.cells[nameIndex]))} has no SKU. Supply it in the sku-name-overrides decisions file (name, sku, reason) or fix it in the source`,
        })
        continue
      }
      const unlisted = mapping.rowSelect.findIndex((selector, i) => kinds[i] !== null && !selector.keep.includes(kinds[i]!))
      if (unlisted >= 0) {
        rejected.push({
          line: record.line,
          code: 'UNLISTED_ROW_KIND',
          reason: `${mapping.rowSelect[unlisted]!.column} value ${JSON.stringify(kinds[unlisted])} is in neither rowSelect.keep nor rowSelect.skip of the column map (a row kind is never guessed; list it deliberately)`,
        })
        continue
      }
    }
    const emittedBefore = rows.length
    for (const [position, block] of emissions.entries()) {
      const line = block ? slotLine(record.line, position) : record.line
      const values: Record<string, string> = {}
      let bad: IngestRejection | null = null
      const fail = (code: string, reason: string) => {
        if (bad === null) bad = { line, code, reason }
      }
      for (const column of spec.columns) {
        if (column in derived) continue
        let value = ''
        const index = indexOf.get(column) ?? block?.index.get(column)
        if (block && column === 'warehouseCode') value = clean(block.code)
        else if (mapping?.parentFrom && column === mapping.parentFrom.into) {
          if (parent === null) fail('ORPHAN_CHILD_ROW', `this row has no parent: no ${mapping.parentFrom.column} row of ${mapping.parentFrom.parentValues.join('/')} with a SKU precedes it (or the latest one was unreadable)`)
          else value = parent
        } else if (index !== undefined) value = clean(record.cells[index])
        else if (mapping && column in mapping.constants) value = clean(mapping.constants[column])
        const valueMap = mapping?.valueMaps[column]
        if (valueMap && !(column in (mapping?.constants ?? {}))) {
          if (Object.prototype.hasOwnProperty.call(valueMap, value)) value = clean(valueMap[value])
          else fail('UNMAPPED_VALUE', `${column} value ${JSON.stringify(value)} is not in the column map's valueMaps.${column} (a value map is a closed list; add it deliberately or fix the data)`)
        }
        const format = dateFormats[column]
        if (format !== undefined && value !== '') {
          const iso = parseDateByFormat(format, value)
          if (iso === null) fail('BAD_DATE', `${column} value ${JSON.stringify(value)} does not match the declared date format ${JSON.stringify(format)} (or is not a real date, or its weekday is wrong)`)
          else value = iso
        }
        values[column] = value
      }
      for (const [column, from] of Object.entries(derived)) {
        const source = values[from] ?? ''
        const valueMap = mapping?.valueMaps[column] ?? {}
        if (Object.prototype.hasOwnProperty.call(valueMap, source)) values[column] = clean(valueMap[source])
        else {
          values[column] = ''
          fail('UNMAPPED_VALUE', `${column} is derived from ${from} = ${JSON.stringify(source)}, which is not in the column map's valueMaps.${column} (a derived value is a closed list; add it deliberately or fix the data)`)
        }
      }
      if (bad) rejected.push(bad)
      else rows.push({ line, values })
    }
    if (blankZeroNote !== null && rows.length > emittedBefore) notes.push(blankZeroNote)
  }

  const unmappedHeaders: string[] = []
  header.forEach((name, index) => {
    if (!readIndexes.has(index) && !unmappedHeaders.includes(name)) unmappedHeaders.push(name)
  })
  return {
    dataset,
    file,
    sha256,
    bytes: bytes.length,
    hadBom: parsed.hadBom,
    blankRows: parsed.blankRows,
    rows,
    rejected,
    unmappedHeaders,
    recordsRead: rows.length + rejected.length,
    superseded: [],
    wideKey: mapping?.wide && wideKeys ? { column: mapping.wide.uniqueBy, keys: wideKeys } : null,
    rowsSkipped,
    notes,
    parts: [{ file, sha256, bytes: bytes.length }],
  }
}
