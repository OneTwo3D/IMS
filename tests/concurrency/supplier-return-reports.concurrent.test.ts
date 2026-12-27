import './scratch-database-setup' // FIRST: refuses to load unless the scratch DB was verified
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test, { mock } from 'node:test'

/**
 * WHAT A SUPPLIER RETURN HAS TO REPORT (lib/domain/purchasing/return-reports.ts), on real Postgres: it is kept with the return, so a
 * process that dies after the commit loses nothing, a repeat writes it once, and the warning asks for the credit notes to be
 * checked whenever a credit raised by hand could be a second one.
 */
const RUN = process.env.RUN_DB_CONCURRENCY_TESTS === '1'
const SKIP = { skip: !RUN && 'set RUN_DB_CONCURRENCY_TESTS=1' } as const

mock.module('@/lib/auth', { namedExports: { auth: async () => null } })
/** Set to make the next page action stop right after its commit. */
const crash = { afterCommit: false }
mock.module('next/cache', { namedExports: {
  revalidatePath: () => { if (crash.afterCommit) { crash.afterCommit = false; throw new Error('the process stopped here') } },
  revalidateTag: () => {},
} })
mock.module('@/lib/shopping', { namedExports: { enqueueStockSync: async () => {} } })

test('what a supplier return has to report', SKIP, async (t) => {
  const { loadEnv } = await import('./po-landed-fixtures')
  loadEnv()
  const { mobileFixtures } = await import('../helpers/mobile-api-fixtures')
  const fx = await mobileFixtures()
  const { db, run, call, mkDevice, mkWarehouse, mkProduct } = fx
  const returns = await import('../../app/api/mobile/v1/supplier-returns/route')
  const actions = await import('../../app/actions/purchase-orders')
  const { runAsMobilePrincipal } = await import('@/lib/mobile/principal')

  const previousGoodsIn = await db.setting.findUnique({ where: { key: 'goods_in_warehouse_id' } })
  const poIds: string[] = []
  const supplier = await db.supplier.create({ data: { name: `${run} supplier`, currency: 'GBP' } })
  t.after(async () => {
    const products = (await db.product.findMany({ where: { sku: { startsWith: run } }, select: { id: true } })).map((p) => p.id)
    const byProduct = { productId: { in: products } }
    const byPo = { poId: { in: poIds } }
    const movements = (await db.stockMovement.findMany({ where: byProduct, select: { id: true } })).map((m) => m.id)
    const returnIds = (await db.purchaseReturn.findMany({ where: byPo, select: { id: true } })).map((r) => r.id)
    const entityIds = [...poIds, ...products, ...movements, ...returnIds]
    await db.activityLog.deleteMany({ where: { entityId: { in: entityIds } } })
    await db.accountingSyncLog.deleteMany({ where: { referenceId: { in: entityIds } } })
    await db.grirSubledgerMovement.deleteMany({ where: byPo })
    await db.transitSubledgerMovement.deleteMany({ where: { sourceRef: { in: entityIds } } })
    await db.costLayerSourceLine.deleteMany({ where: { costLayer: byProduct } })
    await db.cogsEntry.deleteMany({ where: { costLayer: byProduct } })
    const transfers = (await db.stockTransfer.findMany({ where: { lines: { some: byProduct } }, select: { id: true } })).map((x) => x.id)
    await db.costLayer.deleteMany({ where: byProduct })
    await db.stockTransferLine.deleteMany({ where: { transferId: { in: transfers } } })
    await db.stockTransfer.deleteMany({ where: { id: { in: transfers } } })
    await db.stockMovement.deleteMany({ where: byProduct })
    await db.purchaseReturnReplacementValue.deleteMany({ where: { poLine: byPo } })
    await db.purchaseReturnLine.deleteMany({ where: { returnId: { in: returnIds } } })
    await db.purchaseReturn.deleteMany({ where: byPo })
    await db.purchaseReceiptLine.deleteMany({ where: { poLine: byPo } })
    await db.purchaseReceipt.deleteMany({ where: byPo })
    await db.supplierCreditNote.deleteMany({ where: byPo })
    await db.accountingPostingRefusal.deleteMany({ where: { referenceId: { in: returnIds } } })
    await db.purchaseInvoiceLine.deleteMany({ where: { invoice: byPo } })
    await db.purchaseInvoice.deleteMany({ where: byPo })
    await db.purchaseOrderLine.deleteMany({ where: byPo })
    await db.purchaseOrder.deleteMany({ where: { id: { in: poIds } } })
    await db.supplier.deleteMany({ where: { id: supplier.id } })
    await db.stockLevel.deleteMany({ where: byProduct })
    await db.productSyncMark.deleteMany({ where: byProduct })
    await db.product.deleteMany({ where: { id: { in: products } } })
    await db.warehouse.deleteMany({ where: { code: { startsWith: run } } })
    await db.setting.deleteMany({ where: { key: 'goods_in_warehouse_id' } })
    if (previousGoodsIn) await db.setting.create({ data: { key: previousGoodsIn.key, value: previousGoodsIn.value } })
    await fx.restore()
  })

  const device = await mkDevice({ requirePin: false })
  const admin = { user: { id: device.user.id, email: device.user.email, name: 'x', role: 'ADMIN', supplierId: null, totpEnabled: false, totpVerified: true } } as never
  const asIms = <T,>(fn: () => Promise<T>) => runAsMobilePrincipal(admin, fn)
  const gic = await mkWarehouse('gic')
  await db.setting.upsert({ where: { key: 'goods_in_warehouse_id' }, create: { key: 'goods_in_warehouse_id', value: gic.id }, update: { value: gic.id } })

  let serial = 0
  /** An order of 10 with `got` received into goods-in. */
  async function seed(got = 4) {
    serial += 1
    const product = await mkProduct(`p${serial}`)
    const po = await db.purchaseOrder.create({
      data: {
        reference: `${run}-PO${serial}`, supplierId: supplier.id, currency: 'GBP', fxRateToBase: 1, status: 'PO_SENT',
        subtotalForeign: 20, subtotalBase: 20, totalForeign: 20, totalBase: 20, destinationWarehouseId: gic.id,
        lines: { create: [{ productId: product.id, qty: 10, sortOrder: 0, unitCostForeign: 2, unitCostBase: 2, landedUnitCostBase: 2, totalForeign: 20, totalBase: 20 }] },
      },
      include: { lines: true },
    })
    poIds.push(po.id)
    const seeded = { poId: po.id, productId: product.id, lineId: po.lines[0]!.id }
    const received = await receive(seeded, got)
    assert.equal(received.success, true, received.error)
    return seeded
  }
  type Po = { poId: string; productId: string; lineId: string }
  const receive = (po: Po, qty: number) => asIms(() => actions.receivePurchaseOrder(po.poId, [{ poLineId: po.lineId, qtyReceived: qty, warehouseId: gic.id }]))
  const post = (po: Po, qty: number, requestId: string = randomUUID()) =>
    call(returns.POST, device.token, { body: { requestId, poLineId: po.lineId, warehouseId: gic.id, qty, outcome: 'CREDIT', reasonId: 'srr_damaged' } })

  const purchaseReturns = await import('@/lib/domain/purchasing/purchase-return')
  const { convertReplacementToCreditInTx } = await import('@/lib/domain/purchasing/replacement-conversion')
  const { claimRequestId } = await import('@/lib/domain/inventory/request-claim')
  const { getAccountingSettings } = await import('@/lib/accounting')
  const { Prisma } = await import('@/app/generated/prisma/client')
  type Settings = Awaited<ReturnType<typeof getAccountingSettings>>

  const bill = (po: Po, qty: number) => db.purchaseInvoice.create({
    data: { poId: po.poId, invoiceDate: new Date(), subtotalForeign: qty * 2, subtotalBase: qty * 2, totalForeign: qty * 2, totalBase: qty * 2, fxRateToBase: 1,
      lines: { create: [{ poLineId: po.lineId, qtyBilled: qty, unitCostForeign: 2, totalForeign: qty * 2, totalBase: qty * 2 }] } },
  })
  /** Received 4, billed 4, with a hand-entered credit note: a return of 3 owes a warning, a draft and a notice. */
  async function billed(handCredit = true) {
    const po = await seed(4)
    const invoice = await bill(po, 4)
    if (handCredit) await db.supplierCreditNote.create({ data: { poId: po.poId, purchaseInvoiceId: invoice.id, supplierId: supplier.id, amountForeign: 0.5, amountBase: 0.5, currency: 'GBP', fxRateToBase: 1 } })
    return po
  }
  /** The booking commits and the process dies before anything after it. */
  async function bookAndDie(po: Po, requestId: string, scanner: boolean, opts: { outcome?: 'CREDIT' | 'REPLACEMENT'; settings?: Settings } = {}) {
    const order = await db.purchaseOrder.findUniqueOrThrow({ where: { id: po.poId }, select: { id: true, reference: true, supplierId: true, currency: true, lines: { select: { id: true, productId: true } } } })
    const accountingSettings = opts.settings ?? await getAccountingSettings()
    return db.$transaction(async (tx) => {
      if (scanner) await claimRequestId(tx, requestId, 'supplier_return')
      return purchaseReturns.returnPurchaseOrderInTx(tx, {
        po: order, lines: [{ poLineId: po.lineId, qtyReturned: 3, warehouseId: gic.id }], reason: scanner ? 'Damaged' : 'faulty', notes: null,
        idempotencyKey: requestId, ...(scanner ? { reasonId: 'srr_damaged' } : {}), outcome: scanner ? 'CREDIT' : opts.outcome, userId: device.user.id, accountingSettings,
      })
    }, purchaseReturns.PURCHASE_RETURN_TX_OPTIONS)
  }
  const entries = (po: Po) => db.activityLog.findMany({ where: { entityId: po.poId, action: { in: ['return_overbilled_bill', 'return_credit_check_hand_entered', 'return_credit_check_earlier', 'return_credit_suppressed', 'supplier_return_journal_not_queued'] } }, orderBy: { createdAt: 'asc' }, select: { action: true, level: true, description: true } })
  const actionsLogged = async (po: Po) => (await entries(po)).map((r) => r.action).sort()
  const overBilled = async (po: Po) => (await entries(po)).filter((r) => r.action === 'return_overbilled_bill').at(-1)!
  const waiting = async (po: Po) => (await db.purchaseReturn.findMany({ where: { poId: po.poId }, select: { pendingReports: true } })).filter((r) => r.pendingReports !== null).length
  const again = (po: Po, key: string) => asIms(() => actions.returnPurchaseOrder(po.poId, [{ poLineId: po.lineId, qtyReturned: 3, warehouseId: gic.id }], 'faulty', undefined, key))
  const BOTH = ['return_credit_check_hand_entered', 'return_overbilled_bill']

  await t.test('a page return that runs through: reported once, nothing left waiting, an ordinary repeat says nothing', async () => {
    const po = await billed()
    const key = randomUUID()
    const first = await again(po, key)
    assert.equal(first.success, true, first.error)
    assert.match(first.notice ?? '', /hand-entered credit note/)
    assert.deepEqual(await actionsLogged(po), BOTH)
    assert.equal(await waiting(po), 0)
    const repeat = await again(po, key)
    assert.deepEqual(repeat, { success: true })
    assert.deepEqual(await actionsLogged(po), BOTH)
  })
  await t.test('a page repeat after the process died writes the warnings once and shows the notice', async () => {
    const po = await billed()
    const key = randomUUID()
    await bookAndDie(po, key, false)
    assert.deepEqual(await actionsLogged(po), [])
    assert.equal(await waiting(po), 1)
    const repeat = await again(po, key)
    assert.equal(repeat.success, true, repeat.error)
    assert.match(repeat.notice ?? '', /hand-entered credit note/)
    assert.deepEqual(await actionsLogged(po), BOTH)
    assert.equal(await waiting(po), 0)
    assert.deepEqual(await again(po, key), { success: true })
    assert.deepEqual(await actionsLogged(po), BOTH)
  })
  await t.test('several repeats at once write the warnings once', async () => {
    const po = await billed()
    const key = randomUUID()
    await bookAndDie(po, key, false)
    const answers = await Promise.all([again(po, key), again(po, key), again(po, key), again(po, key)])
    assert.equal(answers.every((a) => a.success), true)
    assert.equal(answers.filter((a) => a.notice).length, 1)
    assert.deepEqual(await actionsLogged(po), BOTH)
  })
  await t.test('a scanner repeat after the process died writes them once', async () => {
    const po = await billed()
    const requestId = randomUUID()
    await bookAndDie(po, requestId, true)
    assert.equal((await post(po, 3, requestId)).status, 200)
    assert.equal((await post(po, 3, requestId)).status, 200)
    assert.deepEqual(await actionsLogged(po), BOTH)
    assert.equal(await waiting(po), 0)
  })
  await t.test('a late repeat does not ask for the draft to be posted beside a credit recorded since', async () => {
    const po = await billed(false)
    const key = randomUUID()
    await bookAndDie(po, key, false)
    await db.supplierCreditNote.create({ data: { poId: po.poId, supplierId: supplier.id, amountForeign: 6, amountBase: 6, currency: 'GBP', fxRateToBase: 1 } })
    await again(po, key)
    const entry = await overBilled(po)
    assert.equal(entry.level, 'WARNING')
    assert.match(entry.description, /Check the supplier credit notes before raising a credit by hand/)
    assert.doesNotMatch(entry.description, /Raise a supplier credit|Post it to credit/)
  })
  await t.test('changing a replacement to a credit: the repeat after a death writes the warnings once and shows the notice', async () => {
    const po = await billed()
    const booked = await bookAndDie(po, randomUUID(), false, { outcome: 'REPLACEMENT' })
    const input = { poId: po.poId, returnId: booked.purchaseReturnId, requestId: randomUUID(), units: 3 }
    const accountingSettings = await getAccountingSettings()
    await db.$transaction((tx) => convertReplacementToCreditInTx(tx, { ...input, userId: device.user.id, accountingSettings }), purchaseReturns.PURCHASE_RETURN_TX_OPTIONS)
    assert.deepEqual(await actionsLogged(po), [])
    const convert = () => asIms(() => actions.convertReplacementToCredit(input.poId, input.returnId, input.requestId, input.units))
    const repeat = await convert()
    assert.equal(repeat.success, true, repeat.error)
    assert.match(repeat.notice ?? '', /hand-entered credit note/)
    assert.deepEqual(await actionsLogged(po), BOTH)
    const third = await convert()
    assert.deepEqual(third, { success: true })
    assert.deepEqual(await actionsLogged(po), BOTH)
  })

  const CHECK = /Check the supplier credit notes before raising a credit by hand/
  const giveBack = async (po: Po, lineId: string, qty: number) => {
    const res = await asIms(() => actions.returnPurchaseOrder(po.poId, [{ poLineId: lineId, qtyReturned: qty, warehouseId: gic.id }], 'faulty', undefined, randomUUID()))
    assert.equal(res.success, true, res.error)
  }
  const assertCheck = async (po: Po) => {
    const entry = await overBilled(po)
    assert.match(entry.description, CHECK)
    assert.doesNotMatch(entry.description, /Raise a supplier credit/)
    assert.match(entry.description, /excluding VAT/)
  }
  await t.test('the warning asks for a check: a return of another, unbilled line while a draft waits', async () => {
    const po = await seed(4)
    const other = await db.purchaseOrderLine.create({ data: { poId: po.poId, productId: (await mkProduct(`other${serial}`)).id, qty: 5, sortOrder: 1, unitCostForeign: 2, unitCostBase: 2, landedUnitCostBase: 2, totalForeign: 10, totalBase: 10 } })
    const got = await asIms(() => actions.receivePurchaseOrder(po.poId, [{ poLineId: other.id, qtyReceived: 5, warehouseId: gic.id }]))
    assert.equal(got.success, true, got.error)
    await bill(po, 4)
    await giveBack(po, po.lineId, 2)
    await giveBack(po, other.id, 1)
    await assertCheck(po)
  })
  await t.test('the warning asks for a check: a second bill for the same line', async () => {
    const po = await seed(5)
    await bill(po, 5)
    await giveBack(po, po.lineId, 1)
    assert.equal((await receive(po, 5)).success, true)
    await bill(po, 4)
    await giveBack(po, po.lineId, 1)
    assert.equal((await overBilled(po)).level === 'INFO', false)
    await assertCheck(po)
  })
  await t.test('the warning asks for a check: an older credit that records no units, and two bills', async () => {
    const po = await seed(5)
    await bill(po, 5)
    await giveBack(po, po.lineId, 1)
    await db.supplierCreditNote.updateMany({ where: { poId: po.poId }, data: { returnedUnits: Prisma.DbNull, amountForeign: 30 } })
    assert.equal((await receive(po, 5)).success, true)
    await bill(po, 4)
    await giveBack(po, po.lineId, 1)
    await assertCheck(po)
  })

  for (const status of ['POSTED', 'DRAFT'] as const) {
    await t.test(`beside an older hand-entered ${status} credit note the warning asks for a check of the draft, not for it to be posted`, async () => {
      const po = await billed(false)
      const invoice = await db.purchaseInvoice.findFirstOrThrow({ where: { poId: po.poId }, select: { id: true } })
      await db.supplierCreditNote.create({ data: { poId: po.poId, purchaseInvoiceId: invoice.id, supplierId: supplier.id, amountForeign: 0.5, amountBase: 0.5, currency: 'GBP', fxRateToBase: 1, status } })
      await giveBack(po, po.lineId, 3)
      const entry = await overBilled(po)
      assert.equal(entry.level, 'WARNING')
      assert.match(entry.description, /DRAFT supplier credit note of GBP 6\.00 was created for review\. Check it against the other supplier credit notes on the order before you post it/)
      assert.doesNotMatch(entry.description, /Post it to credit/)
      assert.deepEqual(await actionsLogged(po), BOTH)
    })
  }
  await t.test('beside an older return credit whose units are known the warning still says to post the draft', async () => {
    const po = await billed(false)
    await giveBack(po, po.lineId, 1)
    await giveBack(po, po.lineId, 1)
    const entry = await overBilled(po)
    assert.equal(entry.level, 'INFO')
    assert.match(entry.description, /a DRAFT supplier credit note of GBP 2\.00 was created for review\. Post it to credit the supplier bill\./)
    assert.equal((await actionsLogged(po)).some((a) => a.startsWith('return_credit_check')), false)
  })

  type Stored = { at: string; credit: Record<string, unknown>; fxNotQueued: unknown[] }
  const stored = async (returnId: string) => (await db.purchaseReturn.findUniqueOrThrow({ where: { id: returnId }, select: { pendingReports: true } })).pendingReports as unknown as Stored[] | null
  const store = (returnId: string, reports: unknown[]) => db.purchaseReturn.update({ where: { id: returnId }, data: { pendingReports: reports as never } })
  /** As if the order's bill could not take all of the cumulative return credit. */
  const suppress = async (returnId: string, amount: number) => {
    const kept = (await stored(returnId))?.[0]
    // A return that had nothing to say gets a report of the figure alone.
    const owner = await db.purchaseReturn.findUniqueOrThrow({ where: { id: returnId }, select: { po: { select: { id: true, reference: true, currency: true } } } })
    const report = kept ?? { at: new Date().toISOString(), userId: device.user.id, po: owner.po, chartConnector: null, fxNotQueued: [], credit: { overBilling: { hasInvoices: false, hasOverBilling: false }, creditNote: null, severalBills: false } }
    await store(returnId, [{ ...report, credit: { ...report.credit, suppressedReturnCredit: amount, handEnteredCredit: false } }])
  }
  const reportsModule = await import('@/lib/domain/purchasing/return-reports')
  const { writePendingReturnReports } = reportsModule
  const suppressedEntry = async (po: Po) => (await entries(po)).filter((r) => r.action === 'return_credit_suppressed').at(-1)!

  await t.test('a late report does not state an older return credit figure after a newer return', async () => {
    const alone = await billed(false)
    const only = await bookAndDie(alone, randomUUID(), false)
    await suppress(only.purchaseReturnId, 5)
    await writePendingReturnReports({ id: only.purchaseReturnId })
    assert.match((await suppressedEntry(alone)).description, /GBP 5\.00 of return credit \(cumulative\)/)

    const po = await billed(false)
    const first = await bookAndDie(po, randomUUID(), false)
    await suppress(first.purchaseReturnId, 5)
    await giveBack(po, po.lineId, 1)
    await writePendingReturnReports({ id: first.purchaseReturnId })
    const entry = await suppressedEntry(po)
    assert.doesNotMatch(entry.description, /5\.00|cumulative/)
    assert.match(entry.description, /worked out again since/)
  })
  await t.test('a late report is also superseded by a later change to a credit, and that change is not superseded by itself', async () => {
    const po = await billed(false)
    const replacement = await bookAndDie(po, randomUUID(), false, { outcome: 'REPLACEMENT' })
    const accountingSettings = await getAccountingSettings()
    await receive(po, 3)
    const credit = await db.$transaction((tx) => purchaseReturns.returnPurchaseOrderInTx(tx, {
      po: { id: po.poId, reference: 'x', supplierId: supplier.id, currency: 'GBP', lines: [{ id: po.lineId, productId: po.productId }] } as never,
      lines: [{ poLineId: po.lineId, qtyReturned: 1, warehouseId: gic.id }], reason: 'faulty', notes: null, idempotencyKey: randomUUID(), userId: device.user.id, accountingSettings,
    }), purchaseReturns.PURCHASE_RETURN_TX_OPTIONS)
    await suppress(credit.purchaseReturnId, 5)
    const open = await db.purchaseReturnReplacementValue.findMany({ where: { returnLine: { returnId: replacement.purchaseReturnId } }, select: { qty: true, qtyReplaced: true } })
    const units = open.reduce((sum, row) => sum + Number(row.qty) - Number(row.qtyReplaced), 0)
    await db.$transaction((tx) => convertReplacementToCreditInTx(tx, { poId: po.poId, returnId: replacement.purchaseReturnId, requestId: randomUUID(), units, userId: device.user.id, accountingSettings }), purchaseReturns.PURCHASE_RETURN_TX_OPTIONS)
    await writePendingReturnReports({ id: credit.purchaseReturnId })
    assert.match((await suppressedEntry(po)).description, /worked out again since/)
    await suppress(replacement.purchaseReturnId, 4)
    await writePendingReturnReports({ id: replacement.purchaseReturnId })
    assert.match((await suppressedEntry(po)).description, /GBP 4\.00 of return credit/)
  })

  for (const since of ['posted', 'deleted'] as const) {
    await t.test(`a late report does not call a credit note that was ${since} since a draft to discard or post`, async () => {
      const po = await billed()
      const key = randomUUID()
      const booked = await bookAndDie(po, key, false)
      const where = { id: booked.creditNote!.id }
      if (since === 'posted') await db.supplierCreditNote.update({ where, data: { status: 'POSTED' } })
      else await db.supplierCreditNote.delete({ where })
      const repeat = await again(po, key)
      const entry = (await entries(po)).find((r) => r.action === 'return_credit_check_hand_entered')!
      for (const text of [repeat.notice ?? '', entry.description]) {
        assert.match(text, new RegExp(`has been (posted|deleted) since`))
        assert.ok(text.includes(since), text)
        assert.doesNotMatch(text, /discard it|post the return draft|leave the return draft|DRAFT|draft supplier/)
      }
    })
  }

  await t.test('the "returned" entries of a page return are there although it stopped right after its commit', async () => {
    const po = await billed()
    crash.afterCommit = true
    const res = await again(po, randomUUID())
    assert.equal(res.success, false)
    assert.equal(await waiting(po), 1, 'booked')
    const logged = await db.activityLog.findMany({ where: { entityId: po.poId, action: { in: ['returned', 'purchase_return'] }, level: 'INFO' }, select: { action: true } })
    assert.deepEqual(logged.map((r) => r.action).sort(), ['purchase_return', 'returned'])
    await writePendingReturnReports({ id: (await db.purchaseReturn.findFirstOrThrow({ where: { poId: po.poId } })).id })
  })

  const countOf = (po: Po, action: string) => db.activityLog.count({ where: { entityId: po.poId, action } })
  await t.test('a report that cannot be finished leaves no entry behind, so the retry does not double it', async () => {
    const po = await billed()
    const booked = await bookAndDie(po, randomUUID(), false)
    const [report] = (await stored(booked.purchaseReturnId))!
    const fx = { ...report!, fxNotQueued: [{ invoiceId: 'x', invoiceNumber: null, transitDelta: '1', outcome: { queued: false, reason: 'refused' } }] }
    await store(booked.purchaseReturnId, [fx, { at: report!.at }])
    assert.deepEqual(await writePendingReturnReports({ id: booked.purchaseReturnId }), [])
    assert.equal(await countOf(po, 'purchase_fx_variance_not_queued'), 0)
    await store(booked.purchaseReturnId, [fx])
    await writePendingReturnReports({ id: booked.purchaseReturnId })
    assert.equal(await countOf(po, 'purchase_fx_variance_not_queued'), 1)
    assert.equal(await waiting(po), 0)
  })

  await t.test('the sweep writes what was never repeated, leaves a fresh one, and is not held up by one that fails', async () => {
    const { sweepPendingReturnReports } = reportsModule
    const anHourAgo = new Date(Date.now() - 3_600_000).toISOString()
    const age = async (returnId: string) => store(returnId, (await stored(returnId))!.map((report) => ({ ...report, at: anHourAgo })))
    const fresh = await billed()
    await bookAndDie(fresh, randomUUID(), false)
    const due = await billed()
    const dueReturn = await bookAndDie(due, randomUUID(), false)
    await age(dueReturn.purchaseReturnId)
    const bad = await billed()
    const badReturn = await bookAndDie(bad, randomUUID(), false)
    await store(badReturn.purchaseReturnId, [{ at: anHourAgo }])
    try {
      const swept = await sweepPendingReturnReports()
      assert.equal(swept.failures.filter((text) => text.includes(badReturn.purchaseReturnId)).length, 1)
      assert.deepEqual(await actionsLogged(due), BOTH)
      assert.equal(await waiting(due), 0)
      assert.equal(await waiting(fresh), 1)
      assert.deepEqual(await actionsLogged(fresh), [])

      // Bounded: of two that are due, one run of one row takes at most one.
      const other = await billed()
      const otherReturn = await bookAndDie(other, randomUUID(), false)
      await age(otherReturn.purchaseReturnId)
      const freshReturn = await db.purchaseReturn.findFirstOrThrow({ where: { poId: fresh.poId } })
      await age(freshReturn.id)
      await store(badReturn.purchaseReturnId, [{ at: new Date().toISOString() }])
      await sweepPendingReturnReports({ limit: 1 })
      assert.equal(await waiting(other) + await waiting(fresh), 1)

      // The accounting sync cron runs it.
      const previousSecret = process.env.CRON_SECRET
      process.env.CRON_SECRET = 'supplier-return-sweep-test'
      try {
        const { GET } = await import('../../app/api/cron/accounting-sync/route')
        const response = await GET(new Request('http://localhost/api/cron/accounting-sync', { headers: { authorization: 'Bearer supplier-return-sweep-test' } }))
        assert.equal(response.status, 200)
        assert.equal(await waiting(other) + await waiting(fresh), 0)
      } finally {
        if (previousSecret === undefined) delete process.env.CRON_SECRET
        else process.env.CRON_SECRET = previousSecret
      }
    } finally {
      await db.purchaseReturn.update({ where: { id: badReturn.purchaseReturnId }, data: { pendingReports: Prisma.DbNull } })
    }
  })

  await t.test('a refused return journal is in the exception inbox from the booking, reported once, and left alone once handled', async () => {
    const keys = ['plugin_xero_enabled']
    const before = await db.setting.findMany({ where: { key: { in: keys } } })
    try {
      for (const key of keys) await db.setting.upsert({ where: { key }, create: { key, value: 'false' }, update: { value: 'false' } })
      // The codes were read from Xero's chart, which is switched off by the time of the enqueue: it refuses.
      const settings = { ...await getAccountingSettings(), syncEnabled: true, connector: 'xero', transitAccount: '1', inventoryAccount: '2' } as Settings
      const inbox = (returnId: string) => db.accountingPostingRefusal.findMany({ where: { referenceId: returnId }, select: { id: true, resolvedAt: true, remedy: true, refusedCount: true } })
      const open = await billed(false)
      const key = randomUUID()
      const booked = await bookAndDie(open, key, false, { settings })
      assert.equal((await inbox(booked.purchaseReturnId)).length, 1)
      await again(open, key)
      await again(open, key)
      assert.equal((await actionsLogged(open)).filter((a) => a === 'supplier_return_journal_not_queued').length, 1)
      const [row] = await inbox(booked.purchaseReturnId)
      assert.deepEqual([row!.resolvedAt, row!.refusedCount], [null, 1])
      assert.match(row!.remedy, /Post it by hand/)

      const handled = await billed(false)
      const handledKey = randomUUID()
      const second = await bookAndDie(handled, handledKey, false, { settings })
      await db.accountingPostingRefusal.updateMany({ where: { referenceId: second.purchaseReturnId }, data: { resolvedAt: new Date(), resolution: 'handled' } })
      await again(handled, handledKey)
      assert.equal((await actionsLogged(handled)).includes('supplier_return_journal_not_queued'), false)
      assert.notEqual((await inbox(second.purchaseReturnId))[0]!.resolvedAt, null)

      // While somebody is settling the posting, nothing is reported; once it is marked handled, it stays so.
      const { lockPostingKey } = await import('@/lib/domain/accounting/posting-suppression')
      const busy = await billed(false)
      const third = await bookAndDie(busy, randomUUID(), false, { settings })
      const row3 = await db.accountingPostingRefusal.findFirstOrThrow({ where: { referenceId: third.purchaseReturnId } })
      await db.$transaction(async (tx) => {
        await lockPostingKey(tx as never, { type: row3.type, referenceType: row3.referenceType, referenceId: row3.referenceId, scope: row3.scope })
        await tx.accountingPostingRefusal.update({ where: { id: row3.id }, data: { resolvedAt: new Date(), resolution: 'handled' } })
        assert.deepEqual(await writePendingReturnReports({ id: third.purchaseReturnId }), [])
      }, { timeout: 60_000 })
      assert.equal(await waiting(busy), 1)
      assert.equal(await countOf(busy, 'supplier_return_journal_not_queued'), 0)
      await writePendingReturnReports({ id: third.purchaseReturnId })
      assert.equal(await waiting(busy), 0)
      assert.equal(await countOf(busy, 'supplier_return_journal_not_queued'), 0)
      assert.notEqual((await inbox(third.purchaseReturnId))[0]!.resolvedAt, null)
    } finally {
      await db.setting.deleteMany({ where: { key: { in: keys } } })
      for (const setting of before) await db.setting.create({ data: { key: setting.key, value: setting.value } })
    }
  })
})
