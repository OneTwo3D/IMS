import assert from 'node:assert/strict'
import test, { mock } from 'node:test'

// The purchase-order CSV importer creates an order whole or not at all: a row whose destination warehouse is not available for purchase orders
// refuses EVERY row of its order key, including rows that name an eligible warehouse (a mixed-destination order is never partly created).

mock.module('next/cache', { namedExports: { revalidatePath: () => {}, revalidateTag: () => {} } })
mock.module('@/lib/auth/server', { namedExports: { requirePermission: async () => ({ user: { id: 'u1', role: 'ADMIN' } }), requireInternalUser: async () => ({ user: { id: 'u1', role: 'ADMIN' } }) } })
mock.module('@/lib/activity-log', { namedExports: { logActivity: async () => {} } })
mock.module('@/lib/base-currency', { namedExports: { getBaseCurrencyCode: async () => 'GBP' } })
mock.module('@/lib/currencies/fx-table-lock', {
  namedExports: {
    FxTableBusyError: class extends Error {},
    FxTableLockLostError: class extends Error {},
    withFxTableHeldStill: async (fn: (guard: unknown) => unknown) => fn({ lost: false, assertHeld: () => {} }),
  },
})
const created: string[] = []
mock.module('@/app/actions/purchase-orders', {
  namedExports: {
    createPurchaseOrder: async (input: { lines: Array<{ sku: string }>; supplierRef?: string }) => {
      created.push(input.lines.map((l) => l.sku).join('+'))
      return { success: true, po: { id: `po-${created.length}` } }
    },
  },
})
mock.module('@/lib/db', {
  namedExports: {
    db: {
      product: { findMany: async () => [{ id: 'p1', sku: 'AAA', name: 'A' }, { id: 'p2', sku: 'BBB', name: 'B' }] },
      supplier: { findMany: async () => [{ id: 's1', name: 'Sup', currency: 'GBP' }] },
      warehouse: { findMany: async () => [
        { id: 'w1', code: 'OK1', name: 'Open', availableForPurchaseOrders: true },
        { id: 'w2', code: 'NOPO', name: 'Closed', availableForPurchaseOrders: false },
      ] },
      taxRate: { findMany: async () => [{ id: 't20', name: 'Standard', rate: 0.2, usedFor: 'PURCHASE', active: true }] },
      purchaseOrder: { findMany: async () => [] },
    },
  },
})

const csv = (lines: string[]) => ['orderKey,supplierName,sku,qty,unitCostForeign,destinationWarehouseCode', ...lines].join('\n')
const form = (text: string, mode = 'preview') => {
  const f = new FormData()
  f.set('file', new File([text], 'po.csv', { type: 'text/csv' }))
  f.set('mode', mode)
  return f
}

test('a mixed-destination order is refused whole, in either row order; a clean order in the same file is unaffected', async () => {
  const { importPurchaseOrdersCsv } = await import('@/app/actions/import')
  for (const rows of [['O1,Sup,AAA,1,2,OK1', 'O1,Sup,BBB,1,2,NOPO'], ['O1,Sup,BBB,1,2,NOPO', 'O1,Sup,AAA,1,2,OK1']]) {
    const r = await importPurchaseOrdersCsv(form(csv([...rows, 'O2,Sup,AAA,1,2,OK1']))) as unknown as { proposedChanges: { created: number; skipped: number }; errors: string[] }
    assert.ok(r.errors.some((e) => /Purchase order "O1" was not created/.test(e)), JSON.stringify(r.errors))
    // O2's one line is creatable; both lines of O1 (the eligible one too) are skipped
    assert.deepEqual({ created: r.proposedChanges.created, skipped: r.proposedChanges.skipped }, { created: 1, skipped: 2 })
  }
})

test('commit mode: createPurchaseOrder is called for the clean order only, never for the mixed-destination order', async () => {
  const { importPurchaseOrdersCsv } = await import('@/app/actions/import')
  created.length = 0
  const r = await importPurchaseOrdersCsv(form(csv(['O1,Sup,AAA,1,2,OK1', 'O1,Sup,BBB,1,2,NOPO', 'O2,Sup,BBB,1,2,OK1']), 'execute')) as unknown as { created?: number; errors?: string[] }
  assert.deepEqual(created, ['BBB'], `only O2 (its single BBB line) is created: ${JSON.stringify(r)}`)
})

// Any row-level refusal (not only a restricted destination) refuses the whole order key: the order is created whole or not at all.
test('an unknown SKU on row 1 refuses the whole order, in preview and execute; another order is unaffected', async () => {
  const { importPurchaseOrdersCsv } = await import('@/app/actions/import')
  const rows = ['O1,Sup,NOPE,1,2,OK1', 'O1,Sup,AAA,1,2,OK1', 'O2,Sup,BBB,1,2,OK1']

  created.length = 0
  const preview = await importPurchaseOrdersCsv(form(csv(rows))) as unknown as { proposedChanges: { created: number; skipped: number }; errors: string[] }
  assert.ok(preview.errors.some((e) => /Purchase order "O1" was not created/.test(e)), JSON.stringify(preview.errors))
  assert.deepEqual({ created: preview.proposedChanges.created, skipped: preview.proposedChanges.skipped }, { created: 1, skipped: 2 })
  assert.deepEqual(created, [], 'preview never calls createPurchaseOrder')

  const r = await importPurchaseOrdersCsv(form(csv(rows), 'execute')) as unknown as { errors?: string[] }
  assert.deepEqual(created, ['BBB'], `only O2 is created: ${JSON.stringify(r)}`)
})

test('every row-level refusal kind refuses its whole order; a row with no order key only loses itself', async () => {
  const { importPurchaseOrdersCsv } = await import('@/app/actions/import')
  const bad = [
    'O1,Nobody,BBB,1,2,OK1', // supplier not found
    'O1,Sup,BBB,0,2,OK1', // bad qty
    'O1,Sup,BBB,1,-2,OK1', // bad cost
    'O1,Sup,BBB,1,2,GONE', // warehouse not found
  ]
  for (const badRow of bad) {
    created.length = 0
    await importPurchaseOrdersCsv(form(csv([badRow, 'O1,Sup,AAA,1,2,OK1']), 'execute'))
    assert.deepEqual(created, [], `order O1 must not be created for: ${badRow}`)
  }
  created.length = 0
  await importPurchaseOrdersCsv(form(csv([',Sup,NOPE,1,2,OK1', ',Sup,AAA,1,2,OK1']), 'execute'))
  assert.deepEqual(created, ['AAA'], 'rows without an order key are separate orders')
})

// A wider file: every column a row-level refusal can come from. Columns: orderKey, supplierName, sku, qty, unitCostForeign, destinationWarehouseCode, createdOn, lineExpectedDelivery, taxRateName, taxRateValue, orderDiscountForeign, lineDiscountForeign
const WIDE_HEADER = 'orderKey,supplierName,sku,qty,unitCostForeign,destinationWarehouseCode,createdOn,lineExpectedDelivery,taxRateName,taxRateValue,orderTaxRateValue,orderDiscountForeign,lineDiscountForeign'
const wideRow = (over: Partial<Record<'orderKey' | 'supplierName' | 'sku' | 'qty' | 'unitCostForeign' | 'destinationWarehouseCode' | 'createdOn' | 'lineExpectedDelivery' | 'taxRateName' | 'taxRateValue' | 'orderTaxRateValue' | 'orderDiscountForeign' | 'lineDiscountForeign', string>> = {}): string => {
  const r = { orderKey: 'O1', supplierName: 'Sup', sku: 'BBB', qty: '1', unitCostForeign: '2', destinationWarehouseCode: 'OK1', createdOn: '', lineExpectedDelivery: '', taxRateName: '', taxRateValue: '', orderTaxRateValue: '', orderDiscountForeign: '', lineDiscountForeign: '', ...over }
  return [r.orderKey, r.supplierName, r.sku, r.qty, r.unitCostForeign, r.destinationWarehouseCode, r.createdOn, r.lineExpectedDelivery, r.taxRateName, r.taxRateValue, r.orderTaxRateValue, r.orderDiscountForeign, r.lineDiscountForeign].join(',')
}

test('createdOn, lineExpectedDelivery, an unresolved tax rate, a missing supplierName or sku and an unreadable number each refuse the whole order', async () => {
  const { importPurchaseOrdersCsv } = await import('@/app/actions/import')
  const good = wideRow({ sku: 'AAA' })
  const arms: Array<[string, string]> = [
    ['createdOn', wideRow({ createdOn: '2026-13-45' })],
    ['lineExpectedDelivery', wideRow({ lineExpectedDelivery: 'soon' })],
    ['unresolved tax rate', wideRow({ taxRateName: 'No such rate' })],
    ['missing supplierName', wideRow({ supplierName: '' })],
    ['missing sku', wideRow({ sku: '' })],
    ['non-numeric taxRateValue', wideRow({ taxRateValue: 'abc' })],
    ['non-numeric orderTaxRateValue', wideRow({ orderTaxRateValue: 'abc' })],
    ['negative taxRateValue', wideRow({ taxRateValue: '-20' })],
    ['negative orderTaxRateValue', wideRow({ orderTaxRateValue: '-5%' })],
    ['non-numeric orderDiscountForeign', wideRow({ orderDiscountForeign: 'abc' })],
    ['non-numeric lineDiscountForeign', wideRow({ lineDiscountForeign: 'abc' })],
  ]
  for (const [what, badRow] of arms) {
    for (const rows of [[badRow, good], [good, badRow]]) {
      created.length = 0
      const r = await importPurchaseOrdersCsv(form([WIDE_HEADER, ...rows].join('\n'), 'execute')) as unknown as { errors?: string[] }
      assert.deepEqual(created, [], `${what}: order O1 must not be created: ${JSON.stringify(r.errors)}`)
    }
  }
  // control: the same file with a blank in every one of those cells creates the order
  created.length = 0
  await importPurchaseOrdersCsv(form([WIDE_HEADER, wideRow(), good].join('\n'), 'execute'))
  assert.deepEqual(created, ['BBB+AAA'], 'control: a clean order is created from both rows')
})

test('an order that straddles the 10,000-row cap is refused whole; the other rows within the cap are unaffected', async () => {
  const { importPurchaseOrdersCsv } = await import('@/app/actions/import')
  const rows = ['O1,Sup,AAA,1,2,OK1']
  for (let i = 0; i < 9_999; i++) rows.push(',Sup,BBB,1,2,OK1')
  rows.push('O1,Sup,BBB,1,2,OK1') // row 10,001: dropped by the cap
  created.length = 0
  const r = await importPurchaseOrdersCsv(form(csv(rows))) as unknown as { proposedChanges: { created: number }; errors: string[] }
  assert.ok(r.errors.some((e) => /Purchase order "O1" was not created: .*row limit/.test(e)), JSON.stringify(r.errors.slice(0, 3)))
  assert.equal(r.proposedChanges.created, 9_999, 'the 9,999 keyless rows are still orders of their own; O1 is not')
})

test('a tax rate cell may carry a trailing %, zero stays accepted, and the non-number error says what a number is', async () => {
  const { importPurchaseOrdersCsv } = await import('@/app/actions/import')
  for (const cell of ['20', '20%', ' 20 % ', '0']) {
    created.length = 0
    const r = await importPurchaseOrdersCsv(form([WIDE_HEADER, wideRow({ taxRateValue: cell })].join('\n'), 'execute')) as unknown as { errors?: string[] }
    assert.deepEqual(created, ['BBB'], `taxRateValue ${JSON.stringify(cell)} is accepted: ${JSON.stringify(r.errors)}`)
  }
  created.length = 0
  const bad = await importPurchaseOrdersCsv(form([WIDE_HEADER, wideRow({ orderTaxRateValue: '20%%' })].join('\n'), 'execute')) as unknown as { errors?: string[] }
  assert.deepEqual(created, [])
  assert.ok((bad.errors ?? []).some((e) => /orderTaxRateValue is not a number \(a number such as 20/.test(e)), JSON.stringify(bad.errors))
  const neg = await importPurchaseOrdersCsv(form([WIDE_HEADER, wideRow({ taxRateValue: '-20' })].join('\n'), 'execute')) as unknown as { errors?: string[] }
  assert.ok((neg.errors ?? []).some((e) => /taxRateValue must not be negative/.test(e)), JSON.stringify(neg.errors))
})

test('a keyless row is an order of its own even when an explicit orderKey is spelled like its generated key', async () => {
  const { importPurchaseOrdersCsv } = await import('@/app/actions/import')
  created.length = 0
  // the keyless row is file line 3
  await importPurchaseOrdersCsv(form(csv(['row-3,Sup,AAA,1,2,OK1', ',Sup,BBB,1,2,OK1']), 'execute'))
  assert.deepEqual([...created].sort(), ['AAA', 'BBB'])
})
