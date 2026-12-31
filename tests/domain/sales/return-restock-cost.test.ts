import assert from 'node:assert/strict'
import test, { mock } from 'node:test'

import type { Prisma } from '@/app/generated/prisma/client'

const queued: Array<Record<string, unknown>> = []
const books = { cogsAccount: '5000', inventoryAccount: '1200', connector: 'xero' }
mock.module('@/lib/accounting', {
  namedExports: {
    getAccountingSettings: async () => ({ ...books }),
    queueAccountingSyncTxWithOutcome: async (_tx: unknown, params: Record<string, unknown>) => {
      queued.push(params)
      return { queued: true, connector: 'xero' }
    },
  },
})

const reported: Array<Record<string, unknown>> = []
mock.module('@/lib/domain/accounting/enqueue-outcome', {
  namedExports: {
    postingIsOwed: (o: { queued: boolean }) => !o.queued,
    reportPostingNotQueued: async (params: Record<string, unknown>) => { reported.push(params) },
  },
})

const loadModule = () => import('@/lib/domain/sales/return-restock-cost')
const priceUnpricedReturnRows = async (...args: Parameters<Awaited<ReturnType<typeof loadModule>>['priceUnpricedReturnRows']>) =>
  (await loadModule()).priceUnpricedReturnRows(...args)
const queueReturnRestockValueJournal = async (...args: Parameters<Awaited<ReturnType<typeof loadModule>>['queueReturnRestockValueJournal']>) =>
  (await loadModule()).queueReturnRestockValueJournal(...args)

function client(
  layers: Array<{ warehouseId: string; productId: string; remainingQty: number; receivedQty: number; unitCostBase: number; poLineId?: string | null; adjustmentMovementId?: string | null; isOpeningStock?: boolean }>,
  productType = 'SIMPLE',
  extra: Record<string, unknown> = {},
) {
  return {
    ...extra,
    product: { findUnique: async () => ({ type: productType, sku: 'SKU1', name: 'Thing' }) },
    adjustmentReason: { findUnique: async ({ where }: { where: { id: string } }) => (where.id === 'r1' ? { name: 'Stock gain', accountCode: '4900' } : where.id === 'r0' ? { name: 'No code', accountCode: null } : null) },
    costLayer: {
      count: async ({ where }: { where: { productId: string } }) => layers.filter((l) =>
        l.productId === where.productId
        && l.receivedQty > 0
        && (l.poLineId != null || l.adjustmentMovementId != null || l.isOpeningStock === true)).length,
      findMany: async ({ where }: { where: { productId: string; warehouseId?: string; remainingQty?: unknown } }) =>
        layers.filter((l) =>
          l.productId === where.productId
          && (where.warehouseId == null || l.warehouseId === where.warehouseId)
          && (where.remainingQty == null || l.remainingQty > 0)),
    },
  } as unknown as Prisma.TransactionClient
}

test('an unpriced row takes the warehouse average cost', async () => {
  const tx = client([
    { warehouseId: 'w1', productId: 'p1', remainingQty: 2, receivedQty: 2, unitCostBase: 4 },
    { warehouseId: 'w1', productId: 'p1', remainingQty: 2, receivedQty: 2, unitCostBase: 6 },
  ])
  const rows = await priceUnpricedReturnRows(tx, 'w1', [{ productId: 'p1', qty: 1 }])
  assert.equal(Number(rows[0].unitCostBase), 5)
})

test('with no stock in the warehouse it falls back to the historical average', async () => {
  const tx = client([{ warehouseId: 'w2', productId: 'p1', remainingQty: 0, receivedQty: 3, unitCostBase: 7 }])
  const rows = await priceUnpricedReturnRows(tx, 'w1', [{ productId: 'p1', qty: 1 }])
  assert.equal(Number(rows[0].unitCostBase), 7)
})

test('a row that already carries a cost is left alone', async () => {
  const rows = await priceUnpricedReturnRows(client([]), 'w1', [{ productId: 'p1', qty: 1, unitCostBase: 0 }])
  assert.equal(Number(rows[0].unitCostBase), 0)
})

test('no cost basis anywhere refuses rather than restocking at zero', async () => {
  await assert.rejects(() => priceUnpricedReturnRows(client([]), 'w1', [{ productId: 'p1', qty: 1 }]), /no unit cost could be derived/)
})

test('a product whose layers all sit at cost 0 restocks at 0 instead of being blocked', async () => {
  const tx = client([{ warehouseId: 'w1', productId: 'p1', remainingQty: 2, receivedQty: 2, unitCostBase: 0, poLineId: 'pl1' }])
  const rows = await priceUnpricedReturnRows(tx, 'w1', [{ productId: 'p1', qty: 1 }])
  assert.equal(Number(rows[0].unitCostBase), 0)
})

test('a product whose only zero layers are transfer balancing layers or received nothing is refused as cost missing', async () => {
  const tx = client([
    { warehouseId: 'w1', productId: 'p1', remainingQty: 2, receivedQty: 2, unitCostBase: 0 },
    { warehouseId: 'w1', productId: 'p1', remainingQty: 0, receivedQty: 0, unitCostBase: 0, poLineId: 'pl1' },
  ])
  await assert.rejects(() => priceUnpricedReturnRows(tx, 'w1', [{ productId: 'p1', qty: 1 }]), /no unit cost could be derived/)
})

test('a NON_INVENTORY product with no layers restocks at 0', async () => {
  const rows = await priceUnpricedReturnRows(client([], 'NON_INVENTORY'), 'w1', [{ productId: 'p1', qty: 1 }])
  assert.equal(Number(rows[0].unitCostBase), 0)
})

test('the refusal advice names a step that works', async () => {
  await assert.rejects(
    () => priceUnpricedReturnRows(client([]), 'w1', [{ productId: 'p1', qty: 1 }]),
    /unit cost first \(use 0 only for genuinely zero-cost stock\)/,
  )
})

const warehouse = { id: 'w1', code: 'MAIN', name: 'Main' }

test('a newly priced row queues Dr Inventory / Cr the stock-gain reason account (not COGS) at the booked value', async () => {
  queued.length = 0
  const original = [{ productId: 'p1', qty: 3 }]
  const priced = [{ productId: 'p1', qty: 3, unitCostBase: 20 }]
  await queueReturnRestockValueJournal(client([]) as Prisma.TransactionClient, { inboxId: 'inbox1', warehouse, originalRows: original, pricedRows: priced, adjustmentReasonId: 'r1' })
  assert.equal(queued.length, 1)
  assert.equal(queued[0].type, 'INVENTORY_ADJUSTMENT')
  assert.equal(queued[0].referenceId, 'inbox1')
  const lines = (queued[0].payload as { lines: Array<{ accountCode: string; debit?: number; credit?: number }> }).lines
  assert.deepEqual(lines.map((l) => [l.accountCode, l.debit ?? 0, l.credit ?? 0]), [['1200', 60, 0], ['4900', 0, 60]])
})

test('rows an expectation already priced queue no journal here', async () => {
  queued.length = 0
  const rows = [{ productId: 'p1', qty: 1, unitCostBase: 20 }]
  await queueReturnRestockValueJournal(client([]) as Prisma.TransactionClient, { inboxId: 'inbox1', warehouse, originalRows: rows, pricedRows: rows })
  assert.equal(queued.length, 0)
})

test('a zero-cost restock queues no journal', async () => {
  queued.length = 0
  await queueReturnRestockValueJournal(client([]) as Prisma.TransactionClient, {
    inboxId: 'inbox1', warehouse, originalRows: [{ productId: 'p1', qty: 1 }], pricedRows: [{ productId: 'p1', qty: 1, unitCostBase: 0 }],
  })
  assert.equal(queued.length, 0)
})

test('an unmapped reason account queues nothing and reports the owed posting', async () => {
  queued.length = 0
  reported.length = 0
  await queueReturnRestockValueJournal(client([]) as Prisma.TransactionClient, {
    inboxId: 'inbox1', warehouse, originalRows: [{ productId: 'p1', qty: 1 }], pricedRows: [{ productId: 'p1', qty: 1, unitCostBase: 20 }], adjustmentReasonId: 'r0',
  })
  assert.equal(queued.length, 0)
  assert.equal(reported.length, 1)
  assert.equal(reported[0].kind, 'returns_inbox_restock_journal')
})

// The netting reads no database: the cover is the number of THIS parcel's units the shared ledger assigned to restock-at-once bookings.
const netRows = async (bookedByRefundQty: number, rows: Array<{ productId: string; qty: number; unitCostBase?: number }>) =>
  (await loadModule()).netUnpricedReturnRowsAgainstRefunds(client([]) as Prisma.TransactionClient, { inboxId: 'inbox1', orderId: 'o1', rows, bookedByRefundQty })

test('scenario A: a parcel the ledger gave to a restock-at-once refund leaves nothing to value or journal', async () => {
  const result = await netRows(1, [{ productId: 'p1', qty: 1 }])
  assert.equal(result.coveredQty, 1)
  assert.deepEqual(result.rows, [])
})

test('scenario A: a part-covered arrival keeps only the uncovered remainder', async () => {
  const result = await netRows(1, [{ productId: 'p1', qty: 3 }])
  assert.equal(result.coveredQty, 1)
  assert.deepEqual(result.rows, [{ productId: 'p1', qty: 2 }])
})

test('a parcel no refund owns (or whose open document units sit on ANOTHER parcel) is a plain restock: open document units are never cover', async () => {
  const result = await netRows(0, [{ productId: 'p1', qty: 1 }])
  assert.equal(result.coveredQty, 0)
  assert.deepEqual(result.rows, [{ productId: 'p1', qty: 1 }])
})

test('expectation-priced rows are untouched and cover is spent once across rows', async () => {
  const result = await netRows(1, [{ productId: 'p1', qty: 1, unitCostBase: 5 }, { productId: 'p1', qty: 1 }, { productId: 'p1', qty: 1 }])
  assert.equal(result.coveredQty, 1)
  assert.deepEqual(result.rows, [{ productId: 'p1', qty: 1, unitCostBase: 5 }, { productId: 'p1', qty: 1 }])
})

// ---- o3d-iil0b rounds 1-2: the ledger side of an adoption is an operator task, never a journal -------------
const adoptionTx = (opts: { journals?: Array<{ referenceId: string; connector?: string; lines: Array<{ accountCode: string; credit?: number; debit?: number }> }>; movements?: Record<string, number>; products?: Record<string, string> }) => ({
  wmsReturnsInbox: { findMany: async () => Object.keys(opts.movements ?? { ib1: 2 }).map((id) => ({ id, productId: opts.products?.[id] ?? 'p1' })) },
  stockMovement: { groupBy: async () => Object.entries(opts.movements ?? { ib1: 2 }).map(([referenceId, qty]) => ({ referenceId, _sum: { qty } })) },
  accountingSyncLog: { findMany: async () => (opts.journals ?? []).map((j) => ({ referenceId: j.referenceId, connector: j.connector ?? 'xero', payload: { lines: j.lines } })) },
}) as unknown as Prisma.TransactionClient
const adoptionRun = async (tx: Prisma.TransactionClient, adoptions: Array<{ inboxId: string; qty: number }>, rows: Array<{ productId: string; qty: number; unitCostBase?: number }>) =>
  (await loadModule()).raiseAdoptionReclassTask(tx, { refundId: 'rf1', orderId: 'o1', orderRef: 'SO-1', adoptions, rows })

test('the simple case (one journalled row adopted whole) raises one task with the exact amounts and queues no journal', async () => {
  queued.length = 0
  reported.length = 0
  const tx = adoptionTx({ journals: [{ referenceId: 'ib1', lines: [{ accountCode: '1200', debit: 30 }, { accountCode: '4900', credit: 30 }] }], movements: { ib1: 1 } })
  const result = await adoptionRun(tx, [{ inboxId: 'ib1', qty: 1 }], [{ productId: 'p1', qty: 1, unitCostBase: 40 }])
  assert.deepEqual(result, { raised: true, advisory: false, owedCostBase: 40 })
  assert.equal(queued.length, 0, 'no journal is queued')
  assert.equal(reported.length, 1)
  assert.equal(reported[0].kind, 'refund_adoption_reclass_journal')
  const remedy = String(reported[0].remedy)
  assert.match(remedy, /ib1/)
  assert.match(remedy, /1 of 1 unit/)
  assert.match(remedy, /Dr that account 40\.00 \/ Cr COGS 40\.00/)
  assert.match(remedy, /4900 30\.00/)
  assert.doesNotMatch(remedy, /Dr Inventory \/ Cr COGS/)
  assert.match(remedy, /Never post Dr Inventory/)
  assert.doesNotMatch(String(reported[0].posting), /ADVISORY/)
  assert.deepEqual((reported[0].outcome as { posting: unknown }).posting, { type: 'INVENTORY_ADJUSTMENT', referenceType: 'SalesOrderRefund', referenceId: 'rf1', scope: 'adoption-reclass' })
})

test('a mixed row (2 units, 1 matched to an expectation, 1 adopted and journalled) books no journal and raises an ADVISORY task', async () => {
  queued.length = 0
  reported.length = 0
  const tx = adoptionTx({ journals: [{ referenceId: 'ib1', lines: [{ accountCode: '1200', debit: 30 }, { accountCode: '4900', credit: 30 }] }], movements: { ib1: 2 } })
  const result = await adoptionRun(tx, [{ inboxId: 'ib1', qty: 1 }], [{ productId: 'p1', qty: 1, unitCostBase: 40 }])
  assert.equal(result.advisory, true)
  assert.equal(queued.length, 0)
  assert.equal(reported.length, 1)
  assert.match(String(reported[0].posting), /ADVISORY/)
  assert.match(String(reported[0].remedy), /CANNOT TELL WHICH/)
  assert.match(String(reported[0].remedy), /1 of 2 unit/)
})

test('a restock with no journal still raises the task, and never says to post Dr Inventory', async () => {
  queued.length = 0
  reported.length = 0
  const result = await adoptionRun(adoptionTx({ movements: { ib1: 1 } }), [{ inboxId: 'ib1', qty: 1 }], [{ productId: 'p1', qty: 1, unitCostBase: 40 }])
  assert.equal(result.raised, true)
  assert.equal(result.owedCostBase, 40)
  assert.equal(queued.length, 0)
  const remedy = String(reported[0].remedy)
  assert.match(remedy, /no restock journal standing/)
  assert.doesNotMatch(remedy, /Dr Inventory \/ Cr COGS|do not also post/)
  assert.match(remedy, /Never post Dr Inventory/)
})

test('rows journalled and unjournalled together are ADVISORY, and the original cost is keyed by product', async () => {
  queued.length = 0
  reported.length = 0
  const tx = adoptionTx({
    journals: [{ referenceId: 'ib1', lines: [{ accountCode: '1200', debit: 10 }, { accountCode: '4900', credit: 10 }] }],
    movements: { ib1: 1, ib2: 1 },
    products: { ib1: 'pA', ib2: 'pB' },
  })
  const result = await adoptionRun(tx, [{ inboxId: 'ib1', qty: 1 }, { inboxId: 'ib2', qty: 1 }], [{ productId: 'pA', qty: 1, unitCostBase: 10 }, { productId: 'pB', qty: 1, unitCostBase: 50 }])
  assert.equal(result.advisory, true)
  assert.equal(result.owedCostBase, 60)
  assert.equal(queued.length, 0)
  assert.match(String(reported[0].remedy), /original cost to reverse 50\.00/)
})

test('nothing to reverse (no shipped cost) books and reports nothing', async () => {
  queued.length = 0
  reported.length = 0
  const result = await adoptionRun(adoptionTx({}), [{ inboxId: 'ib1', qty: 1 }], [])
  assert.deepEqual(result, { raised: false, advisory: false, owedCostBase: 0 })
  assert.equal(queued.length + reported.length, 0)
})

// A restock that credited the COGS account itself: the correction would be Dr COGS / Cr COGS.
const restocked = (referenceId: string, account: string, amount = 30, connector?: string) =>
  ({ referenceId, connector, lines: [{ accountCode: '1200', debit: amount }, { accountCode: account, credit: amount }] })
const oneUnit = [{ productId: 'p1', qty: 1, unitCostBase: 40 }]
const twoUnits = [{ productId: 'p1', qty: 2, unitCostBase: 40 }]

test('every adopted row journalled to the COGS account and adopted whole raises nothing, also where the average cost differs from the shipped cost', async () => {
  for (const amount of [40, 30]) {
    reported.length = 0
    queued.length = 0
    const tx = adoptionTx({ journals: [restocked('ib1', '5000', amount)], movements: { ib1: 1 } })
    assert.deepEqual(await adoptionRun(tx, [{ inboxId: 'ib1', qty: 1 }], oneUnit), { raised: false, advisory: false, owedCostBase: 0 })
    assert.equal(reported.length, 0, `amount ${amount}`)
    assert.equal(queued.length, 0)
  }
  reported.length = 0
  const both = adoptionTx({ journals: [restocked('ib1', '5000'), restocked('ib2', '5000')], movements: { ib1: 1, ib2: 1 } })
  assert.equal((await adoptionRun(both, [{ inboxId: 'ib1', qty: 1 }, { inboxId: 'ib2', qty: 1 }], twoUnits)).raised, false)
  assert.equal(reported.length, 0)
})

test('a restock to the COGS account still raises the record where it is partly adopted, mixed, unjournalled or its account cannot be told', async () => {
  const one = [{ inboxId: 'ib1', qty: 1 }]
  const two = [{ inboxId: 'ib1', qty: 1 }, { inboxId: 'ib2', qty: 1 }]
  const cases: Array<[string, Parameters<typeof adoptionTx>[0], typeof one, typeof oneUnit]> = [
    ['partly adopted', { journals: [restocked('ib1', '5000')], movements: { ib1: 2 } }, one, oneUnit],
    ['one row on the stock-gain account', { journals: [restocked('ib1', '5000'), restocked('ib2', '4900')], movements: { ib1: 1, ib2: 1 } }, two, twoUnits],
    ['one row with no journal', { journals: [restocked('ib1', '5000')], movements: { ib1: 1, ib2: 1 } }, two, twoUnits],
    ['a second journal of the row on another account', { journals: [restocked('ib1', '5000'), restocked('ib1', '4900')], movements: { ib1: 1 } }, one, oneUnit],
    ['one journal crediting the COGS account and another', { journals: [{ referenceId: 'ib1', lines: [{ accountCode: '1200', debit: 30 }, { accountCode: '5000', credit: 15 }, { accountCode: '4900', credit: 15 }] }], movements: { ib1: 1 } }, one, oneUnit],
    ['a journal with no credit line', { journals: [{ referenceId: 'ib1', lines: [] }], movements: { ib1: 1 } }, one, oneUnit],
    ['a journal of another ledger', { journals: [restocked('ib1', '5000', 30, 'quickbooks')], movements: { ib1: 1 } }, one, oneUnit],
  ]
  for (const [label, opts, adoptions, rows] of cases) {
    reported.length = 0
    assert.equal((await adoptionRun(adoptionTx(opts), adoptions, rows)).raised, true, label)
    assert.equal(reported.length, 1, label)
  }
  reported.length = 0
  books.cogsAccount = ''
  try {
    assert.equal((await adoptionRun(adoptionTx({ journals: [restocked('ib1', '5000')], movements: { ib1: 1 } }), one, oneUnit)).raised, true, 'no COGS account configured')
  } finally {
    books.cogsAccount = '5000'
  }
})
