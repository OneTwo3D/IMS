import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test, { mock } from 'node:test'
import { config } from 'dotenv'

/**
 * A stock adjustment or scrap whose reason posts to the COGS account moves COGS in the ledger, so it must write the COGS sub-ledger
 * row the GL reconciliation sums, with the journal's own figure, day and sign; and the queued-journal cross-check must read both
 * sides. Every other adjustment writes none, and journals queued before the row existed are left out of the cross-check.
 * GATED on RUN_DB_RETENTION_TESTS (npm run test:db).
 */
const skip = process.env.RUN_DB_RETENTION_TESTS !== '1'
if (skip && process.env.REQUIRE_DB_RETENTION_TESTS === '1') {
  throw new Error('REQUIRE_DB_RETENTION_TESTS=1 but RUN_DB_RETENTION_TESTS is not 1, so every test in tests/db/stock-adjustment-cogs-subledger.test.ts would have been skipped')
}

mock.module('@/lib/auth/server', {
  namedExports: {
    requirePermission: async () => ({ user: { id: 'u1', role: 'ADMIN' } }),
    requireInternalUser: async () => ({ user: { id: 'u1', role: 'ADMIN' } }),
    requireFreshPermission: async () => ({ user: { id: 'u1' } }),
    freshAuthFailureResult: () => null,
  },
})
mock.module('next/cache', { namedExports: { revalidatePath: () => undefined, revalidateTag: () => undefined } })
mock.module('@/lib/shopping', { namedExports: { enqueueStockSync: async () => undefined, pushProductMetadata: async () => ({ success: true }) } })
mock.module('@/lib/activity-log', { namedExports: { logActivity: async () => undefined, logActivityInTransaction: async () => undefined } })
mock.module('@/lib/fulfillment/backorder-allocator', { namedExports: { allocateBackordersForProducts: async () => undefined } })

test('stock adjustments on the COGS account write the COGS sub-ledger row', { skip }, async (t) => {
  config({ path: '.env.local', quiet: true })
  config({ quiet: true })
  const { db } = await import('@/lib/db')
  const stock = await import('@/app/actions/stock')
  const goodsIn = await import('@/app/actions/goods-in')
  const { queueReturnRestockValueJournal } = await import('@/lib/domain/sales/return-restock-cost')
  const { crossCheckSubledgerAgainstQueuedJournals, COGS_CROSS_CHECK_FLOWS } = await import('@/lib/domain/accounting/subledger-journal-cross-check')
  const { businessDateYmd } = await import('@/lib/business-date')
  const { retainedPayloadEvidence } = await import('@/lib/domain/accounting/retained-payload-evidence')

  const RUN = `ACG-${process.pid}-${randomUUID().slice(0, 8)}`
  const COGS = `C${RUN}`
  const settings: Array<[string, string]> = [
    ['plugin_xero_enabled', 'true'], ['xero_sync_enabled', 'true'], ['xero_sync_inventory_adjustment', 'submitted'],
    ['xero_inventory_account', '630'], ['xero_cogs_account', COGS],
  ]
  const saved = await db.setting.findMany({ where: { key: { in: settings.map(([k]) => k) } } })
  const warehouseIds: string[] = []
  const productIds: string[] = []
  const reasonIds: string[] = []
  const inboxIds = [`${RUN}-inbox`]
  const movementIds = async () => (await db.stockMovement.findMany({ where: { productId: { in: productIds } }, select: { id: true } })).map((m) => m.id)
  t.after(async () => {
    const ids = await movementIds()
    await db.cogsSubledgerMovement.deleteMany({ where: { sourceRef: { in: [...ids, ...inboxIds] } } })
    await db.accountingSyncLog.deleteMany({ where: { referenceId: { in: [...ids, ...inboxIds] } } })
    await db.accountingPostingRefusal.deleteMany({ where: { referenceId: { in: [...ids, ...inboxIds] } } })
    await db.cogsEntry.deleteMany({ where: { movementId: { in: ids } } })
    await db.costLayer.deleteMany({ where: { productId: { in: productIds } } })
    await db.stockMovement.deleteMany({ where: { productId: { in: productIds } } })
    await db.stockLevel.deleteMany({ where: { warehouseId: { in: warehouseIds } } })
    await db.product.deleteMany({ where: { id: { in: productIds } } })
    await db.warehouse.deleteMany({ where: { id: { in: warehouseIds } } })
    await db.adjustmentReason.deleteMany({ where: { id: { in: reasonIds } } })
    await db.setting.deleteMany({ where: { key: { in: settings.map(([k]) => k) } } })
    for (const s of saved) await db.setting.create({ data: { key: s.key, value: s.value } })
  })
  for (const [key, value] of settings) await db.setting.upsert({ where: { key }, create: { key, value }, update: { value } })

  const reason = async (name: string, accountCode: string) => {
    const r = await db.adjustmentReason.create({ data: { name: `${RUN} ${name}`, accountCode, active: true, direction: 'BOTH' }, select: { id: true } })
    reasonIds.push(r.id)
    return r.id
  }
  const cogsReason = await reason('cost of sales', COGS)
  const otherReason = await reason('damaged', '820')
  const warehouse = await db.warehouse.create({ data: { code: RUN.toUpperCase(), name: RUN, type: 'STANDARD' }, select: { id: true, code: true, name: true } })
  warehouseIds.push(warehouse.id)
  const product = await db.product.create({ data: { sku: RUN, name: RUN, type: 'SIMPLE' }, select: { id: true } })
  productIds.push(product.id)
  await db.stockLevel.create({ data: { productId: product.id, warehouseId: warehouse.id, quantity: 20 } })
  await db.costLayer.create({ data: { productId: product.id, warehouseId: warehouse.id, receivedQty: 20, remainingQty: 20, unitCostBase: '1.234567', receivedAt: new Date() } })

  const today = businessDateYmd(new Date())
  const yesterday = new Date(Date.parse(`${today}T00:00:00Z`) - 86_400_000).toISOString().slice(0, 10)
  const check = () => crossCheckSubledgerAgainstQueuedJournals({ accountCode: COGS, openingExclusive: yesterday, closingInclusive: today, ...COGS_CROSS_CHECK_FLOWS }, 'cogs')

  const adjust = async (qty: number, reasonId: string, extra: Record<string, string> = {}) => {
    const form = new FormData()
    for (const [k, v] of Object.entries({ productId: product.id, warehouseId: warehouse.id, qty: String(qty), reasonId, ...extra })) form.set(k, v)
    const result = await stock.adjustStock({}, form)
    assert.equal(result.success, true, JSON.stringify(result))
  }
  /** Every journal of this run that moves the COGS account, against the sub-ledger row of the same booking. */
  const pairs = async () => {
    const refs = [...await movementIds(), ...inboxIds]
    const logs = await db.accountingSyncLog.findMany({ where: { type: 'INVENTORY_ADJUSTMENT', referenceId: { in: refs } }, orderBy: { createdAt: 'asc' } })
    const rows = await db.cogsSubledgerMovement.findMany({ where: { sourceRef: { in: refs } } })
    const journals = logs.flatMap((log) => {
      const payload = log.payload as { date: string; lines: Array<{ accountCode: string; debit?: number; credit?: number }> }
      const lines = (payload.lines ?? []).filter((l) => l.accountCode === COGS)
      if (lines.length === 0) return []
      return [{ ref: log.referenceId, date: payload.date, net: lines.reduce((s, l) => s + (l.debit ?? 0) - (l.credit ?? 0), 0).toFixed(2) }]
    })
    const recorded = rows.map((r) => ({ ref: r.sourceRef, date: r.journalDate.toISOString().slice(0, 10), net: Number(r.baseDelta).toFixed(2) }))
    const order = (a: { ref: string; net: string }, b: { ref: string; net: string }) => `${a.ref}${a.net}`.localeCompare(`${b.ref}${b.net}`)
    return { journals: journals.sort(order), recorded: recorded.sort(order) }
  }

  const before = await check()

  await adjust(-3, cogsReason) // page, down
  await adjust(2, cogsReason, { unitCostBase: '1.005' }) // page, up
  const scrapKey = randomUUID()
  const scrap = { requestKey: scrapKey, productId: product.id, warehouseId: warehouse.id, qty: 1, reasonId: cogsReason }
  assert.equal((await goodsIn.scrapStock(scrap)).ok, true)
  assert.equal((await goodsIn.scrapStock(scrap)).ok, true) // the repeat books nothing
  await adjust(-1, otherReason) // another account: no row
  // A returned unit nobody had priced, restocked against the COGS reason.
  await db.$transaction((tx) => queueReturnRestockValueJournal(tx, {
    inboxId: inboxIds[0]!,
    warehouse,
    originalRows: [{ productId: product.id, qty: 2, unitCostBase: null }] as never,
    pricedRows: [{ productId: product.id, qty: 2, unitCostBase: 3.333333 }] as never,
    adjustmentReasonId: cogsReason,
  }))

  const { journals, recorded } = await pairs()
  assert.equal(journals.length, 4, 'down, up, scrap and restock each queued one journal on the COGS account')
  assert.deepEqual(recorded, journals)

  const after = await check()
  const expected = journals.reduce((s, j) => s + Number(j.net), 0)
  assert.equal((after.queuedNet - before.queuedNet).toFixed(2), expected.toFixed(2))
  assert.equal((after.ledgerNet - before.ledgerNet).toFixed(2), expected.toFixed(2))

  // A journal queued before these rows existed carries no mark and has no row: the cross-check does not read it.
  await db.accountingSyncLog.create({ data: { connector: 'xero', type: 'INVENTORY_ADJUSTMENT', status: 'SYNCED', referenceType: 'StockMovement', referenceId: inboxIds[0]!, payload: { date: today, lines: [{ accountCode: COGS, debit: 50 }, { accountCode: '630', credit: 50 }] } } })
  assert.equal((await check()).queuedNet, after.queuedNet)
  // Nor a compacted one, which would otherwise be counted as unreadable.
  await db.accountingSyncLog.create({ data: { connector: 'xero', type: 'INVENTORY_ADJUSTMENT', status: 'SYNCED', referenceType: 'StockMovement', referenceId: inboxIds[0]!, payload: {} } })
  assert.equal((await check()).unreadableJournalCount, after.unreadableJournalCount)
  // A marked one keeps its mark when retention empties it: its row still counts, so it is reported as unreadable.
  await db.accountingSyncLog.create({ data: { connector: 'xero', type: 'INVENTORY_ADJUSTMENT', status: 'SYNCED', referenceType: 'StockMovement', referenceId: inboxIds[0]!, payload: retainedPayloadEvidence({ _cogsSubledger: true, date: today, lines: [] }) as { _cogsSubledger: true } } })
  assert.equal((await check()).unreadableJournalCount, after.unreadableJournalCount + 1)

  // Nothing queued (the type is switched off): no journal and no row.
  await db.setting.update({ where: { key: 'xero_sync_inventory_adjustment' }, data: { value: 'off' } })
  const rowsBefore = (await pairs()).recorded.length
  await adjust(-1, cogsReason)
  assert.equal((await pairs()).recorded.length, rowsBefore)
})
