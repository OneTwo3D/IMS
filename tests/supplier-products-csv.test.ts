import assert from 'node:assert/strict'
import test, { mock } from 'node:test'
import { SUPPLIER_PRODUCTS_IMPORT_HEADERS, parseSupplierProductRow } from '../lib/suppliers/supplier-product-csv.ts'

/** SUPPLIER PRODUCT COSTS CSV: the pure row rules, then the importer against an in-memory database. */

const ACTIVE = new Set(['GBP', 'EUR'])
const KNOWN = new Set(['GBP', 'EUR', 'USD'])
const row = (over: Record<string, string> = {}) => ({ supplierName: 'Acme', sku: 'A-1', lastUnitCost: '1.5', currency: 'eur', supplierSku: '', leadTimeDays: '', ...over })

test('a good row parses: currency upper-cased, cost an exact decimal, blanks are null', () => {
  const r = parseSupplierProductRow(row(), ACTIVE, KNOWN)
  assert.ok(r.ok)
  assert.equal(r.row.currency, 'EUR')
  assert.equal(r.row.lastUnitCost.toFixed(), '1.5')
  assert.equal(r.row.supplierSku, null)
  assert.equal(r.row.leadTimeDays, null)
})

test('refused rows: each reason', () => {
  const cases: Array<[Record<string, string>, RegExp]> = [
    [{ supplierName: ' ' }, /missing supplierName/],
    [{ sku: '' }, /missing sku/],
    [{ lastUnitCost: '' }, /lastUnitCost is empty/],
    [{ lastUnitCost: '1,5' }, /decimal comma/],
    [{ lastUnitCost: '-1' }, /negative/],
    [{ lastUnitCost: '1.1234567' }, /decimal places/],
    [{ lastUnitCost: '1e3' }, /not a plain decimal/],
    [{ currency: '' }, /currency is blank/],
    [{ currency: 'USD' }, /inactive/],
    [{ currency: 'XXX' }, /not in the currencies table/],
    [{ leadTimeDays: '2.5' }, /whole number/],
    [{ leadTimeDays: '99999' }, /whole number/],
  ]
  for (const [over, expected] of cases) {
    const r = parseSupplierProductRow(row(over), ACTIVE, KNOWN)
    assert.ok(!r.ok, JSON.stringify(over))
    assert.match(r.reason, expected)
  }
})

test('the header list is the one the template route serves', async () => {
  const { readFileSync } = await import('node:fs')
  const src = readFileSync('app/api/export/supplier-products/route.ts', 'utf8')
  assert.match(src, /SUPPLIER_PRODUCTS_IMPORT_HEADERS/)
  assert.deepEqual([...SUPPLIER_PRODUCTS_IMPORT_HEADERS], ['supplierName', 'sku', 'lastUnitCost', 'currency', 'supplierSku', 'leadTimeDays'])
})

// ---- the importer ---------------------------------------------------------------------------------------------------

type Sp = { supplierId: string; productId: string; lastUnitCost: string; currency: string; supplierSku: string | null; leadTimeDays: number | null }
const store = new Map<string, Sp>()
const writes: string[] = []
const suppliers = [{ id: 's1', name: 'Acme' }, { id: 's2', name: 'Dup' }, { id: 's3', name: 'dup' }]
const products = [{ id: 'p1', sku: 'A-1', type: 'SIMPLE' }, { id: 'p2', sku: 'A-2', type: 'SIMPLE' }, { id: 'p3', sku: 'VAR', type: 'VARIABLE' }]
const key = (w: { supplierId_productId: { supplierId: string; productId: string } }) => `${w.supplierId_productId.supplierId}:${w.supplierId_productId.productId}`
const fakeDb = {
  supplier: { findMany: async () => suppliers },
  product: { findMany: async () => products },
  currency: { findMany: async () => [{ code: 'GBP', active: true }, { code: 'EUR', active: true }, { code: 'USD', active: false }] },
  supplierProduct: {
    findUnique: async ({ where }: { where: { supplierId_productId: { supplierId: string; productId: string } } }) => {
      const s = store.get(key(where))
      return s ? { ...s, lastUnitCost: { toString: () => s.lastUnitCost } } : null
    },
    create: async ({ data }: { data: Sp }) => { writes.push('create'); store.set(`${data.supplierId}:${data.productId}`, { ...data, supplierSku: data.supplierSku ?? null, leadTimeDays: data.leadTimeDays ?? null }) },
    update: async ({ where, data }: { where: { supplierId_productId: { supplierId: string; productId: string } }; data: Partial<Sp> }) => { writes.push('update'); store.set(key(where), { ...store.get(key(where))!, ...data }) },
  },
}
mock.module('@/lib/db', { namedExports: { db: fakeDb } })
let role = 'ADMIN'
mock.module('@/lib/auth/server', {
  namedExports: {
    requireApiAuth: async () => ({ user: { id: 'u1', role } }),
    requireInternalUser: async () => ({}),
    requirePermission: async (p: string) => {
      const { hasPermission } = await import('../lib/permissions.ts')
      if (!hasPermission(role, p as never)) throw new Error(`Forbidden: missing permission ${p}`)
      return { user: { id: 'u1', role } }
    },
  },
})
mock.module('@/lib/activity-log', { namedExports: { logActivity: async () => undefined } })
mock.module('next/cache', { namedExports: { revalidatePath: () => undefined } })

const form = (csv: string, mode = 'execute') => {
  const f = new FormData()
  f.set('file', new File([csv], 'x.csv', { type: 'text/csv' }))
  f.set('mode', mode)
  return f
}
const HEAD = 'supplierName,sku,lastUnitCost,currency,supplierSku,leadTimeDays\n'

test('importer: creates, refuses unknown/ambiguous/variable/bad rows, creates no supplier or product', async () => {
  store.clear(); writes.length = 0
  const { importSupplierProductsCsv } = await import('../app/actions/suppliers.ts')
  const csv = HEAD + [
    'acme,a-1,2.50,GBP,SUP-1,7',
    'Nobody,A-1,1,GBP,,',
    'Acme,NOPE,1,GBP,,',
    'Dup,A-1,1,GBP,,',
    'Acme,VAR,1,GBP,,',
    'Acme,A-2,1,USD,,',
    'Acme,A-2,1,XXX,,',
    'Acme,A-1,3,GBP,,',
  ].join('\n')
  const res = await importSupplierProductsCsv(form(csv)) as { created: number; updated: number; skipped: number; errors: string[] }
  assert.equal(res.created, 1)
  assert.equal(res.skipped, 7)
  assert.equal(store.size, 1)
  assert.deepEqual(store.get('s1:p1'), { supplierId: 's1', productId: 'p1', lastUnitCost: '2.5', currency: 'GBP', supplierSku: 'SUP-1', leadTimeDays: 7 })
  const text = res.errors.join('\n')
  assert.match(text, /Row 3: supplier "Nobody" not found/)
  assert.match(text, /Row 4: SKU "NOPE" not found/)
  assert.match(text, /Row 5: supplier name "Dup" matches multiple/)
  assert.match(text, /Row 6: .*variable parent/)
  assert.match(text, /Row 7: currency "USD" is inactive/)
  assert.match(text, /Row 8: currency "XXX" is not in the currencies table/)
  assert.match(text, /Row 9: duplicate row/)
})

test('importer: re-run is idempotent; a changed cost updates; blank optionals keep stored values', async () => {
  store.clear(); writes.length = 0
  const { importSupplierProductsCsv } = await import('../app/actions/suppliers.ts')
  const csv = HEAD + 'Acme,A-1,2.5,GBP,SUP-1,7'
  await importSupplierProductsCsv(form(csv))
  const again = await importSupplierProductsCsv(form(csv)) as { created: number; updated: number; skipped: number; message?: string }
  assert.deepEqual([again.created, again.updated, again.skipped], [0, 0, 0])
  assert.match(again.message ?? '', /1 row\(s\) already matched/)
  assert.deepEqual(writes, ['create'])
  const changed = await importSupplierProductsCsv(form(HEAD + 'Acme,A-1,2.75,EUR,,')) as { updated: number }
  assert.equal(changed.updated, 1)
  assert.deepEqual(store.get('s1:p1'), { supplierId: 's1', productId: 'p1', lastUnitCost: '2.75', currency: 'EUR', supplierSku: 'SUP-1', leadTimeDays: 7 })
  assert.equal(store.size, 1)
})

test('importer: dry run writes nothing and reports; a missing required column refuses the file', async () => {
  store.clear(); writes.length = 0
  const { importSupplierProductsCsv } = await import('../app/actions/suppliers.ts')
  const dry = await importSupplierProductsCsv(form(HEAD + 'Acme,A-1,2.5,GBP,,\nAcme,A-2,1,XXX,,', 'preview')) as { preview?: boolean; proposedChanges: { created: number; skipped: number } }
  assert.equal(dry.preview, true)
  assert.deepEqual([dry.proposedChanges.created, dry.proposedChanges.skipped], [1, 1])
  assert.equal(writes.length, 0)
  const bad = await importSupplierProductsCsv(form('supplierName,sku,lastUnitCost\nAcme,A-1,1')) as { success?: boolean; error?: string }
  assert.equal(bad.success, false)
  assert.match(bad.error ?? '', /Missing required column\(s\): currency/)
  assert.equal(writes.length, 0)
})

// ---- cost visibility: Warehouse holds purchasing but not inventory.prices -------------------------------------------

test('Warehouse: the export keeps the column but blanks (and does not read) lastUnitCost; the import and its preview are refused', async () => {
  const { hasPermission } = await import('../lib/permissions.ts')
  assert.equal(hasPermission('WAREHOUSE', 'purchasing'), true)
  assert.equal(hasPermission('WAREHOUSE', 'inventory.prices'), false)
  role = 'WAREHOUSE'
  const selects: unknown[] = []
  ;(fakeDb as Record<string, unknown>).supplierProduct = {
    ...fakeDb.supplierProduct,
    findMany: async (args: { select: Record<string, unknown> }) => {
      selects.push(args.select)
      return [{ ...(args.select.lastUnitCost ? { lastUnitCost: '9.5' } : {}), currency: 'GBP', supplierSku: 'S', leadTimeDays: 3, supplier: { name: 'Acme' }, product: { sku: 'A-1' } }]
    },
  }
  const { GET } = await import('../app/api/export/supplier-products/route.ts')
  const { NextRequest } = await import('next/server')
  const text = await (await GET(new NextRequest('http://localhost/api/export/supplier-products'))).text()
  assert.match(text, /supplierName,sku,lastUnitCost,currency,supplierSku,leadTimeDays/)
  assert.match(text, /Acme,A-1,,GBP,S,3/)
  assert.ok(!text.includes('9.5'))
  assert.equal((selects[0] as Record<string, unknown>).lastUnitCost, undefined)

  const { importSupplierProductsCsv } = await import('../app/actions/suppliers.ts')
  writes.length = 0
  await assert.rejects(() => importSupplierProductsCsv(form(HEAD + 'Acme,A-1,2.5,GBP,,')), /Forbidden: missing permission/)
  await assert.rejects(() => importSupplierProductsCsv(form(HEAD + 'Acme,A-1,2.5,GBP,,', 'preview')), /Forbidden: missing permission/)
  assert.equal(writes.length, 0)

  role = 'FINANCE'
  const ok = await (await GET(new NextRequest('http://localhost/api/export/supplier-products'))).text()
  assert.match(ok, /Acme,A-1,9\.5,GBP,S,3/)
})
