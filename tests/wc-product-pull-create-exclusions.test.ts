import assert from 'node:assert/strict'
import test, { mock } from 'node:test'
import type { WcFullProduct } from '../lib/connectors/woocommerce/sync/types.ts'
import { createProductContentDelegate } from './helpers/product-content-delegate.ts'

// o3d-gtk: a product-sync failure must be classified PERMANENT (acknowledge + report) or
// TRANSIENT (retry). The dangerous mistake is calling a concurrent-create race permanent, which
// discards a legitimate update. These tests pin both halves of that line.
//
// The db double below enforces the three unique constraints on Product (sku, barcode,
// externalProductId) and raises the EXACT Prisma 7 + @prisma/adapter-pg P2002 shape observed
// against the live database — no `meta.target`, the column list under
// `meta.driverAdapterError.cause.constraint.fields`, camelCase columns arriving quoted.

type Row = Record<string, unknown>

const state = {
  products: [] as Row[],
  syncLogs: [] as Row[],
  createCalls: 0,
  updateCalls: 0,
  /** Advisory-lock keys handed to $executeRaw, in acquisition order. */
  lockOrder: [] as string[],
}

let nextId = 1
/** The stored `wc_product_pull_excluded_skus` value (null = no row). */
let excludedSetting: string | null = null
/** SKUs the mocked variations endpoint serves for the product under test. */
let variationSkusToServe: string[] = []
/** Emulate pg_advisory_xact_lock: transactions holding the same key run one at a time. */
let serializeOnAdvisoryLock = true

/**
 * The r5 `_count.variants` shape, still answered (o3d-y89x r6). Production asks the child question
 * as its own id-scoped `groupBy` now — `_count` was measured to render as an uncorrelated
 * catalogue-wide aggregate — but keeping this means a revert to r5 still runs against this suite.
 *
 * Computed from the same `state.products` array, and attached ONLY when the query asked for it:
 * `imsRowHasChildren` throws on a row that carries no answer rather than reading "no children" out
 * of its absence, and a double that supplied one unasked would defeat that.
 */
function withChildCount(row: Row, include?: Row): Row {
  if (!include || !('_count' in include)) return { ...row }
  return { ...row, _count: { variants: state.products.filter((child) => child.parentId === row.id).length } }
}

const UNIQUE_COLUMNS: Array<{ field: string; constraint: string; quoted: boolean }> = [
  { field: 'sku', constraint: 'products_sku_key', quoted: false },
  { field: 'barcode', constraint: 'products_barcode_key', quoted: false },
  { field: 'externalProductId', constraint: 'products_externalProductId_key', quoted: true },
]

/** The observed live error object, reproduced field for field. */
function uniqueViolation(column: { field: string; constraint: string; quoted: boolean }) {
  return Object.assign(
    new Error(`Unique constraint failed on the fields: (\`${column.field}\`)`),
    {
      code: 'P2002',
      name: 'PrismaClientKnownRequestError',
      meta: {
        modelName: 'Product',
        driverAdapterError: {
          name: 'DriverAdapterError',
          cause: {
            originalCode: '23505',
            originalMessage: `duplicate key value violates unique constraint "${column.constraint}"`,
            kind: 'UniqueConstraintViolation',
            constraint: { fields: [column.quoted ? `"${column.field}"` : column.field] },
          },
        },
      },
    },
  )
}

function assertUnique(data: Row, ignoreId?: unknown) {
  for (const column of UNIQUE_COLUMNS) {
    const value = data[column.field]
    if (value === undefined || value === null) continue
    const clash = state.products.some(
      (row) => row.id !== ignoreId && row[column.field] != null && String(row[column.field]) === String(value),
    )
    if (clash) throw uniqueViolation(column)
  }
}

mock.module('@/lib/connectors/woocommerce/api', {
  namedExports: {
    wcFetch: async (path: string, params?: Record<string, string>) => {
      if (!/\/variations$/.test(path)) return { data: [], totalPages: 1, totalItems: 0, error: null }
      const rows = params?.page === '1'
        ? variationSkusToServe.map((sku, i) => ({
            id: 1000 + i, sku, status: 'publish', regular_price: '5.00', sale_price: '', description: '',
            weight: '', dimensions: { length: '', width: '', height: '' }, images: [], attributes: [], meta_data: [],
            global_unique_id: '',
          }))
        : []
      return { data: rows, totalPages: 1, totalItems: variationSkusToServe.length, error: null }
    },
    wcPut: async () => ({ data: null, error: null }),
  },
})
mock.module('@/lib/activity-log', { namedExports: { logActivity: async () => {} } })
mock.module('@/lib/trade/hs-classification-trigger', {
  namedExports: { invalidateStaleHsProposal: async () => {} },
})

const txClient = {
  // The status locks (lib/products/status-inheritance.ts): no row read back, so the sync uses the row it already has.
  $queryRaw: async (..._args: unknown[]): Promise<unknown> => [],
  product: {
    findFirst: async ({ where, include }: { where: { sku?: unknown }; include?: Row }) => {
      const row = state.products.find((candidate) => candidate.sku === where?.sku) ?? null
      return row === null ? null : withChildCount(row, include)
    },
    findUnique: async ({ where }: { where: { id: string } }) =>
      state.products.find((row) => row.id === where.id) ?? null,
    /**
     * The child-existence statement (o3d-y89x r6): `WHERE parentId IN (...) GROUP BY parentId`,
     * grouped and scoped to the ids named, refusing anything else.
     */
    groupBy: async ({ by, where }: { by?: unknown; where?: Row } = {}) => {
      const parentIn = (where?.parentId as { in?: unknown[] } | undefined)?.in
      const grouping = Array.isArray(by) ? by.map(String) : []
      if (!Array.isArray(parentIn) || grouping.length !== 1 || grouping[0] !== 'parentId') {
        throw new Error(`product.groupBy double got an unmodelled query: ${JSON.stringify({ by, where })}`)
      }
      const candidates = parentIn.map(String)
      return [...new Set(
        state.products
          .filter((row) => row.parentId != null && candidates.includes(String(row.parentId)))
          .map((row) => String(row.parentId)),
      )].map((parentId) => ({ parentId }))
    },
    // The ownership-guarded update (o3d-fsi): `id` plus an OR over externalProductId. A zero
    // count is how production learns the row was reassigned underneath it.
    updateMany: async ({ where, data }: { where: Row; data: Row }) => {
      const row = state.products.find((candidate) => candidate.id === where.id)
      if (!row) return { count: 0 }
      const or = where.OR as Array<Row> | undefined
      if (or) {
        const matches = or.some((clause) => {
          if ('externalProductId' in clause && clause.externalProductId === null) {
            return row.externalProductId == null
          }
          const inClause = (clause.externalProductId as { in?: bigint[] } | undefined)?.in
          return Array.isArray(inClause)
            && row.externalProductId != null
            && inClause.some((id) => id === row.externalProductId)
        })
        if (!matches) return { count: 0 }
      }
      assertUnique(data, String(where.id))
      state.updateCalls++
      Object.assign(row, data)
      return { count: 1 }
    },
    // Two queries: candidate rows by SKU (o3d-h2cz), and the pre-commit blocker re-assertion over
    // the ids this transaction transformed (o3d-y89x r5). An unrecognised `where` throws rather
    // than returning everything, so a query this double does not model can never quietly answer
    // "yes" or "no". Nothing in this suite is live, so every named id comes back clean — stated
    // by returning the rows rather than by ignoring the filter.
    findMany: async ({ where, include }: { where?: Row; include?: Row } = {}) => {
      const skuIn = (where?.sku as { in?: unknown[] } | undefined)?.in
      if (Array.isArray(skuIn)) {
        return state.products.filter((row) => skuIn.includes(row.sku)).map((row) => withChildCount(row, include))
      }
      const idIn = (where?.id as { in?: unknown[] } | undefined)?.in
      if (Array.isArray(idIn)) {
        const candidates = idIn.map(String)
        return state.products.filter((row) => candidates.includes(String(row.id))).map((row) => ({ id: row.id }))
      }
      if (where === undefined) return state.products.map((row) => ({ ...row }))
      throw new Error(`product.findMany double got an unmodelled where: ${JSON.stringify(where)}`)
    },
    create: async ({ data }: { data: Row }) => {
      assertUnique(data)
      state.createCalls++
      const row = { id: `ims-${nextId++}`, ...data }
      state.products.push(row)
      return row
    },
    update: async ({ where, data }: { where: { id: string }; data: Row }) => {
      const row = state.products.find((candidate) => candidate.id === where.id)
      if (!row) throw new Error(`no product ${where.id}`)
      assertUnique(data, where.id)
      state.updateCalls++
      Object.assign(row, data)
      return row
    },
  },
  // Nothing is live in this suite: every blocker question (stock, open documents) answers "none".
  stockLevel: { aggregate: async () => ({ _sum: { quantity: 0, reservedQty: 0 } }) },
  salesOrderLine: { count: async () => 0 },
  purchaseOrderLine: { count: async () => 0 },
  productionOrder: { count: async () => 0 },
  stockTransferLine: { count: async () => 0, groupBy: async () => [] },
  productContent: createProductContentDelegate(),
  productOption: { upsert: async () => ({}) },
  shoppingSyncLog: {
    // `connector` is @default("woocommerce"); production never sets it and the delete below
    // filters on it, so the double applies the default too.
    create: async ({ data }: { data: Row }) => {
      const row = { connector: 'woocommerce', ...data }
      state.syncLogs.push(row)
      return row
    },
    /** o3d-fjqk structure-conflict dedup/resolution delete. */
    deleteMany: async ({ where }: { where: Row }) => {
      const matches = (row: Row) => Object.entries(where).every(([key, value]) => {
        if (key !== 'OR') return row[key] === value
        return (value as Row[]).some((clause) => Object.entries(clause).every(([k, v]) => row[k] === v))
      })
      const kept = state.syncLogs.filter((row) => !matches(row))
      const removed = state.syncLogs.length - kept.length
      state.syncLogs.splice(0, state.syncLogs.length, ...kept)
      return { count: removed }
    },
  },
  setting: {
    upsert: async () => ({}),
    // The credential-rebind fence (o3d-mlc7) snapshots settings before any remote read.
    // No rows => credentials null and version '0', which findUnique agrees with, so the
    // fence is a no-op here and these suites keep testing what they say they test.
    findMany: async () => [],
    findUnique: async ({ where }: { where: { key: string } }) =>
      where.key === 'wc_product_pull_excluded_skus' && excludedSetting !== null
        ? { key: where.key, value: excludedSetting }
        : null,
  },
  $executeRaw: async () => 1,
}

/** One waiter chain per advisory-lock key, released when the holding transaction settles. */
const lockChains = new Map<string, Promise<unknown>>()

async function runTransaction<T>(fn: (tx: typeof txClient) => Promise<T>): Promise<T> {
  const releases: Array<() => void> = []
  const tx = {
    ...txClient,
    $executeRaw: async (strings: TemplateStringsArray, ...values: unknown[]) => {
      const lockKey = String(values[values.length - 1] ?? strings.join(''))
      state.lockOrder.push(lockKey)
      if (!serializeOnAdvisoryLock) return 1
      const previous = lockChains.get(lockKey) ?? Promise.resolve()
      let release!: () => void
      lockChains.set(lockKey, new Promise<void>((resolve) => { release = resolve }))
      releases.push(release)
      await previous
      return 1
    },
  }
  const snapshot = state.products.map((row) => ({ ...row }))
  try {
    return await fn(tx as unknown as typeof txClient)
  } catch (error) {
    // Roll back, like the real transaction does.
    state.products.splice(0, state.products.length, ...snapshot)
    throw error
  } finally {
    for (const release of releases) release()
  }
}

/**
 * Stands in for SELECT DISTINCT hashtext(sku) FROM unnest(...). Deterministic per SKU, so
 * two transactions importing the same SKU still contend on the SAME lock id — which is
 * what the serialization tests below assert. Ordering itself is covered in the o3d-fsi suite.
 */
async function queryLockIds(_strings: TemplateStringsArray, ...values: unknown[]) {
  const skus = values[0] as string[]
  const ids = new Map<string, number>()
  for (const sku of skus) {
    let hash = 0
    for (const char of sku) hash = (hash * 31 + char.charCodeAt(0)) | 0
    ids.set(sku, hash)
  }
  return [...new Set(ids.values())].map((lock_id) => ({ lock_id }))
}

mock.module('@/lib/db', {
  namedExports: {
    db: {
      ...txClient,
      $queryRaw: queryLockIds,
      $transaction: runTransaction,
    },
  },
})

type SyncModule = typeof import('../lib/connectors/woocommerce/sync/product-sync.ts')
async function loadSync(): Promise<SyncModule['syncWcProductToIms']> {
  return (await import('@/lib/connectors/woocommerce/sync/product-sync')).syncWcProductToIms
}

function simpleProduct(overrides: Partial<WcFullProduct> = {}): WcFullProduct {
  return {
    id: 42,
    sku: 'WIDGET-1',
    name: 'Widget',
    type: 'simple',
    status: 'publish',
    description: 'A widget',
    short_description: '',
    regular_price: '10.00',
    sale_price: '',
    weight: '',
    dimensions: { length: '', width: '', height: '' },
    images: [],
    attributes: [],
    categories: [],
    meta_data: [],
    variations: [],
    global_unique_id: '',
    ...overrides,
  } as unknown as WcFullProduct
}

function resetState() {
  state.products.length = 0
  state.syncLogs.length = 0
  state.lockOrder.length = 0
  state.createCalls = 0
  state.updateCalls = 0
  lockChains.clear()
  nextId = 1
  serializeOnAdvisoryLock = true
  excludedSetting = null
}

// ---------------------------------------------------------------------------
// The pull-exclusion gate: wc_product_pull_excluded_skus blocks CREATION only
// ---------------------------------------------------------------------------

function variableProduct(variationSkus: string[], overrides: Partial<WcFullProduct> = {}): WcFullProduct {
  return simpleProduct({
    type: 'variable',
    variations: variationSkus.map((_, i) => 1000 + i),
    ...overrides,
  } as Partial<WcFullProduct>)
}

async function withVariations<T>(skus: string[], run: () => Promise<T>): Promise<T> {
  variationSkusToServe = skus
  try {
    return await run()
  } finally {
    variationSkusToServe = []
  }
}

test('gate: an excluded parent SKU is not created and reports excluded', async () => {
  resetState()
  excludedSetting = 'WIDGET-1\nOTHER'
  const sync = await loadSync()
  const result = await sync(simpleProduct())
  assert.equal(result.success, true)
  assert.equal(result.excluded, true)
  assert.equal(state.createCalls, 0)
  assert.equal(state.products.length, 0)
  assert.equal(state.syncLogs.length, 0, 'a skip is not a failure and writes no FAILED row')
})

test('gate: matching trims and ignores case; a JSON array and comma lists also work', async () => {
  const sync = await loadSync()
  for (const stored of ['  widget-1  ', '[" Widget-1 "]', 'a, WIDGET-1 ,b', 'x;widget-1']) {
    resetState()
    excludedSetting = stored
    const result = await sync(simpleProduct({ sku: ' WiDgEt-1 ' }))
    assert.equal(result.excluded, true, stored)
    assert.equal(state.createCalls, 0, stored)
  }
  resetState()
  excludedSetting = 'WIDGET'
  const partial = await sync(simpleProduct())
  assert.equal(partial.excluded, undefined, 'exact match only, never a prefix')
  assert.equal(state.createCalls, 1)
})

test('gate: an excluded SKU that already exists in IMS is still updated', async () => {
  resetState()
  excludedSetting = 'WIDGET-1'
  state.products.push({ id: 'ims-existing', sku: 'WIDGET-1', name: 'Old name', type: 'SIMPLE', externalProductId: null })
  const sync = await loadSync()
  const result = await sync(simpleProduct({ name: 'New name' }))
  assert.equal(result.success, true)
  assert.equal(result.excluded, undefined)
  assert.equal(state.createCalls, 0)
  assert.equal(state.products.length, 1)
  assert.equal(state.products[0].name, 'New name')
})

test('gate: an empty or absent list changes nothing', async () => {
  const sync = await loadSync()
  for (const stored of [null, '', '   \n ', '[]']) {
    resetState()
    excludedSetting = stored
    const result = await sync(simpleProduct())
    assert.equal(result.success, true)
    assert.equal(result.excluded, undefined)
    assert.equal(state.createCalls, 1, String(stored))
  }
})

test('gate: an excluded parent skips its variations; an excluded variation is skipped alone', async () => {
  const sync = await loadSync()

  resetState()
  excludedSetting = 'PARENT'
  await withVariations(['PARENT-A', 'PARENT-B'], async () => {
    const result = await sync(variableProduct(['PARENT-A', 'PARENT-B'], { sku: 'PARENT' }))
    assert.equal(result.excluded, true)
  })
  assert.equal(state.products.length, 0, 'neither the parent nor any variation is created')

  resetState()
  excludedSetting = 'child-b'
  await withVariations(['CHILD-A', 'CHILD-B', 'CHILD-C'], async () => {
    const result = await sync(variableProduct(['CHILD-A', 'CHILD-B', 'CHILD-C'], { sku: 'PARENT' }))
    assert.equal(result.success, true)
    assert.equal(result.excluded, undefined)
    assert.equal(result.excludedVariations, 1)
  })
  assert.deepEqual(state.products.map((p) => p.sku).sort(), ['CHILD-A', 'CHILD-C', 'PARENT'])
})

test('gate: an excluded variation that already exists is still updated', async () => {
  const sync = await loadSync()
  resetState()
  excludedSetting = 'CHILD-A'
  // Already linked to its parent and to its WooCommerce variation id, so the pull updates it in place (no adoption).
  state.products.push(
    { id: 'ims-parent', sku: 'PARENT', name: 'Parent', type: 'VARIABLE', lifecycleStatus: 'ACTIVE', externalProductId: BigInt(42) },
    { id: 'ims-child', sku: 'CHILD-A', name: 'Old child', type: 'SIMPLE', parentId: 'ims-parent', externalProductId: BigInt(1000) },
  )
  await withVariations(['CHILD-A'], async () => {
    const result = await sync(variableProduct(['CHILD-A'], { sku: 'PARENT' }))
    assert.equal(result.success, true, String(result.error))
    assert.equal(result.excludedVariations, undefined)
  })
  const child = state.products.find((p) => p.sku === 'CHILD-A')
  assert.ok(child)
  assert.notEqual(child.name, 'Old child', 'the existing variation row was updated')
  assert.ok(state.products.some((p) => p.sku === 'PARENT'))
})

test('parser: de-duplicates, drops blanks, rejects malformed JSON input on save', async () => {
  const mod = await import('@/lib/connectors/woocommerce/sync/product-pull-exclusions')
  assert.deepEqual(mod.parseWcProductPullExcludedSkus('A\n\n a \nB,,C'), ['A', 'B', 'C'])
  assert.equal(mod.validateWcProductPullExcludedSkus('A\nB'), null)
  assert.equal(mod.validateWcProductPullExcludedSkus('["A"]'), null)
  assert.ok(mod.validateWcProductPullExcludedSkus('["A"'))
  assert.ok(mod.validateWcProductPullExcludedSkus('[1]'))
})
