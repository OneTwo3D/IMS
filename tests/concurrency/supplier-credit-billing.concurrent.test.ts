import './scratch-database-setup' // FIRST: refuses to load unless the scratch DB was verified
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test, { mock } from 'node:test'

/**
 * BILLING LATER DELIVERIES AFTER A SUPPLIER CREDIT, on real Postgres: the units a POSTED return credit covers no longer count as
 * billed, a draft or a money-only credit frees nothing, two bills at once cannot both take the room, and GR/IR ends at zero over
 * random histories judged against a model that knows nothing of the code.
 */
const RUN = process.env.RUN_DB_CONCURRENCY_TESTS === '1'
const SKIP = { skip: !RUN && 'set RUN_DB_CONCURRENCY_TESTS=1' } as const

mock.module('@/lib/auth', { namedExports: { auth: async () => null } })
mock.module('next/cache', { namedExports: { revalidatePath: () => {}, revalidateTag: () => {} } })
mock.module('@/lib/shopping', { namedExports: { enqueueStockSync: async () => {} } })
mock.module('@/lib/notifications', { namedExports: { notify: async () => {} } })

test('billing later deliveries after a supplier credit', SKIP, async (t) => {
  const { loadEnv } = await import('./po-landed-fixtures')
  loadEnv()
  const { mobileFixtures } = await import('../helpers/mobile-api-fixtures')
  const fx = await mobileFixtures()
  const { db, run, mkDevice, mkWarehouse, mkProduct } = fx
  const actions = await import('../../app/actions/purchase-orders')
  const { runAsMobilePrincipal } = await import('@/lib/mobile/principal')

  const poIds: string[] = []
  const supplier = await db.supplier.create({ data: { name: `${run} supplier`, currency: 'GBP' } })
  t.after(async () => {
    const products = (await db.product.findMany({ where: { sku: { startsWith: run } }, select: { id: true } })).map((p) => p.id)
    const byProduct = { productId: { in: products } }
    const byPo = { poId: { in: poIds } }
    const movements = (await db.stockMovement.findMany({ where: byProduct, select: { id: true } })).map((m) => m.id)
    const returnIds = (await db.purchaseReturn.findMany({ where: byPo, select: { id: true } })).map((r) => r.id)
    const invoiceIds = (await db.purchaseInvoice.findMany({ where: byPo, select: { id: true } })).map((r) => r.id)
    const creditIds = (await db.supplierCreditNote.findMany({ where: byPo, select: { id: true } })).map((r) => r.id)
    const entityIds = [...poIds, ...products, ...movements, ...returnIds, ...invoiceIds, ...creditIds]
    await db.activityLog.deleteMany({ where: { entityId: { in: entityIds } } })
    const logs = await db.accountingSyncLog.findMany({ where: { referenceId: { in: entityIds } }, select: { id: true } })
    for (const log of logs) await db.integrationOutbox.deleteMany({ where: { idempotencyKey: { contains: log.id } } })
    await db.accountingSyncLog.deleteMany({ where: { referenceId: { in: entityIds } } })
    await db.grirSubledgerMovement.deleteMany({ where: byPo })
    await db.transitSubledgerMovement.deleteMany({ where: { sourceRef: { in: entityIds } } })
    await db.supplierCreditNote.deleteMany({ where: byPo })
    await db.purchaseInvoiceLine.deleteMany({ where: { invoiceId: { in: invoiceIds } } })
    await db.purchaseInvoice.deleteMany({ where: byPo })
    await db.cogsEntry.deleteMany({ where: { costLayer: byProduct } })
    await db.costLayer.deleteMany({ where: byProduct })
    await db.stockMovement.deleteMany({ where: byProduct })
    await db.purchaseReturnReplacementValue.deleteMany({ where: { poLine: byPo } })
    await db.purchaseReturnLine.deleteMany({ where: { returnId: { in: returnIds } } })
    await db.purchaseReturn.deleteMany({ where: byPo })
    await db.purchaseReceiptLine.deleteMany({ where: { poLine: byPo } })
    await db.purchaseReceipt.deleteMany({ where: byPo })
    await db.purchaseOrderLine.deleteMany({ where: byPo })
    await db.purchaseOrder.deleteMany({ where: { id: { in: poIds } } })
    await db.supplier.deleteMany({ where: { id: supplier.id } })
    await db.stockLevel.deleteMany({ where: byProduct })
    await db.productSyncMark.deleteMany({ where: byProduct })
    await db.product.deleteMany({ where: { id: { in: products } } })
    await db.warehouse.deleteMany({ where: { code: { startsWith: run } } })
    await db.taxRate.deleteMany({ where: { id: taxRate.id } })
    await fx.restore()
  })

  const device = await mkDevice({ requirePin: false })
  const admin = { user: { id: device.user.id, email: device.user.email, name: 'x', role: 'ADMIN', supplierId: null, totpEnabled: false, totpVerified: true } } as never
  const asIms = <T,>(fn: () => Promise<T>) => runAsMobilePrincipal(admin, fn)
  const gic = await mkWarehouse('gic')
  // Its own mapped VAT rate: with an accounting connector switched on by an earlier file, a bill line with no tax type is refused.
  const taxRate = await db.taxRate.create({ data: { name: `${run} zero`, rate: 0, accountingTaxType: 'ZERORATEDINPUT' } })

  let serial = 0
  type Po = { poId: string; productId: string; lineId: string }
  async function order(): Promise<Po> {
    serial += 1
    const product = await mkProduct(`p${serial}`)
    const po = await db.purchaseOrder.create({
      data: {
        reference: `${run}-PO${serial}`, supplierId: supplier.id, currency: 'GBP', fxRateToBase: 1, status: 'PO_SENT',
        subtotalForeign: 20, subtotalBase: 20, totalForeign: 20, totalBase: 20, destinationWarehouseId: gic.id,
        lines: { create: [{ productId: product.id, qty: 10, sortOrder: 0, taxRateId: taxRate.id, unitCostForeign: 2, unitCostBase: 2, landedUnitCostBase: 2, totalForeign: 20, totalBase: 20 }] },
      },
      include: { lines: true },
    })
    poIds.push(po.id)
    return { poId: po.id, productId: product.id, lineId: po.lines[0]!.id }
  }
  const ok = <T extends { success: boolean; error?: string }>(result: T): T => { assert.equal(result.success, true, result.error); return result }
  const receive = async (po: Po, qty: number) => ok(await asIms(() => actions.receivePurchaseOrder(po.poId, [{ poLineId: po.lineId, qtyReceived: qty, warehouseId: gic.id }])))
  const giveBack = async (po: Po, qty: number, outcome: 'CREDIT' | 'REPLACEMENT' = 'CREDIT') => ok(await asIms(() => actions.returnPurchaseOrder(
    po.poId, [{ poLineId: po.lineId, qtyReturned: qty, warehouseId: gic.id }], 'faulty', undefined, randomUUID(), outcome,
  )))
  const billInput = (po: Po, qty: number) => ({
    invoiceNumber: `${run}-${randomUUID().slice(0, 8)}`, invoiceDate: new Date().toISOString().slice(0, 10),
    lines: [{ kind: 'product' as const, poLineId: po.lineId, qtyBilled: qty, unitCostForeign: 2 }],
  })
  const bill = (po: Po, qty: number) => asIms(() => actions.createInvoice(po.poId, billInput(po, qty)))
  const drafts = (po: Po) => db.supplierCreditNote.findMany({ where: { poId: po.poId, status: 'DRAFT' }, orderBy: { createdAt: 'asc' } })
  async function postAll(po: Po) {
    for (const note of await drafts(po)) ok(await asIms(() => actions.postSupplierCreditNote(note.id)))
  }
  /** GR/IR of the order: the balance, in money and in units. */
  async function grir(po: Po) {
    const rows = await db.grirSubledgerMovement.findMany({ where: { poId: po.poId, sourceType: { notIn: ['BILL_PRICE_VARIANCE', 'BILL_FX_VARIANCE'] } } })
    const sum = (values: unknown[]) => Math.round(values.reduce<number>((total, v) => total + Number(v ?? 0), 0) * 10_000) / 10_000
    return [sum(rows.map((r) => r.baseDelta)), sum(rows.map((r) => r.qtyDelta))]
  }
  const billed = async (po: Po) => (await db.purchaseInvoiceLine.findMany({ where: { poLineId: po.lineId } })).reduce((sum, l) => sum + Number(l.qtyBilled), 0)

  /** 10 ordered, 4 received and billed, 1 returned for credit: the draft credit is waiting. */
  async function headline(): Promise<Po> {
    const po = await order()
    await receive(po, 4)
    ok(await bill(po, 4))
    await giveBack(po, 1)
    assert.deepEqual((await drafts(po)).map((n) => [Number(n.amountForeign), n.returnedUnits]), [[2, { [po.lineId]: '1' }]])
    return po
  }

  await t.test('4 billed, 1 credited and posted, 6 more arrive: the 6 are billed and GR/IR ends at zero', async () => {
    const po = await headline()
    await postAll(po)
    await receive(po, 6)
    const refused = await bill(po, 7)
    assert.equal(refused.success, false)
    assert.match(String(refused.error), /exceeds net received qty 9 \(4 already billed, 1 of them credited by the supplier\)/)
    ok(await bill(po, 6))
    assert.equal(await billed(po), 10)
    assert.deepEqual(await grir(po), [0, 0])
    assert.equal((await bill(po, 1)).success, false, 'nothing is left to bill')
    const read = await asIms(() => actions.getPurchaseOrder(po.poId))
    assert.deepEqual([read!.lines[0]!.qtyCredited, read!.lines[0]!.qtyKept, read!.lines[0]!.qtyBilled], [1, 9, 10])
  })

  await t.test('the credit posted only after the 6 have arrived: the same', async () => {
    const po = await headline()
    await receive(po, 6)
    await postAll(po)
    ok(await bill(po, 6))
    assert.deepEqual(await grir(po), [0, 0])
  })

  await t.test('a draft credit frees nothing: only 5 of the 6 may be billed, and the refusal says to post it', async () => {
    const po = await headline()
    await receive(po, 6)
    const refused = await bill(po, 6)
    assert.equal(refused.success, false)
    assert.match(String(refused.error), /exceeds net received qty 9 \(4 already billed\)[\s\S]*draft supplier credit note[\s\S]*not posted/)
    ok(await bill(po, 5))
    assert.equal((await bill(po, 1)).success, false)
  })

  await t.test('without a credit the second bill is still a double bill: 10 ordered, 4 billed, 6 received more, 7 refused', async () => {
    const po = await order()
    await receive(po, 4)
    ok(await bill(po, 4))
    await receive(po, 6)
    assert.equal((await bill(po, 7)).success, false)
    ok(await bill(po, 6))
    assert.equal((await bill(po, 1)).success, false)
  })

  await t.test('a money-only credit frees no units, however much it is for', async () => {
    const po = await order()
    await receive(po, 4)
    ok(await bill(po, 4))
    ok(await asIms(() => actions.recordSupplierFreightCreditNote({ poId: po.poId, amountForeign: 2, reason: 'goodwill' })))
    await postAll(po)
    await receive(po, 6)
    const refused = await bill(po, 7)
    assert.equal(refused.success, false)
    ok(await bill(po, 6))
    assert.equal((await bill(po, 1)).success, false)
  })

  await t.test('a posted credit that records no units frees nothing, and the refusal says what to do', async () => {
    const po = await headline()
    await db.$executeRaw`UPDATE supplier_credit_notes SET returned_units = NULL WHERE "poId" = ${po.poId}`
    await postAll(po)
    await receive(po, 6)
    const refused = await bill(po, 6)
    assert.equal(refused.success, false)
    assert.match(String(refused.error), /does not say how many units[\s\S]*ask Finance/)
    ok(await bill(po, 5))
  })

  await t.test('returns before any bill and replacement returns change nothing', async () => {
    const po = await order()
    await receive(po, 4)
    await giveBack(po, 1)
    assert.equal((await drafts(po)).length, 0)
    assert.equal((await bill(po, 4)).success, false)
    ok(await bill(po, 3))
    await giveBack(po, 1, 'REPLACEMENT')
    assert.equal((await drafts(po)).length, 0)
    assert.equal((await bill(po, 1)).success, false, 'a unit awaited again stays billed')
    await receive(po, 7)
    assert.equal((await bill(po, 7)).success, false)
    ok(await bill(po, 6))
    assert.deepEqual(await grir(po), [0, 0])
  })

  await t.test('a replacement turned into a credit, posted: the later delivery is billed and GR/IR ends at zero', async () => {
    const po = await order()
    await receive(po, 4)
    ok(await bill(po, 4))
    await giveBack(po, 2, 'REPLACEMENT')
    const returned = await db.purchaseReturn.findFirstOrThrow({ where: { poId: po.poId } })
    ok(await asIms(() => actions.convertReplacementToCredit(po.poId, returned.id, randomUUID(), 2)))
    assert.deepEqual((await drafts(po)).map((n) => n.returnedUnits), [{ [po.lineId]: '2' }])
    await postAll(po)
    await receive(po, 6)
    assert.equal((await bill(po, 7)).success, false)
    ok(await bill(po, 6))
    assert.deepEqual(await grir(po), [0, 0])
  })

  await t.test('two bills for the freed room at the same time: one is saved', async () => {
    for (let round = 0; round < 5; round++) {
      const po = await headline()
      await postAll(po)
      await receive(po, 6)
      const results = await Promise.all([bill(po, 6), bill(po, 6)])
      assert.equal(results.filter((r) => r.success).length, 1, results.map((r) => r.error).join(' / '))
      assert.equal(await billed(po), 10)
    }
  })

  await t.test('editing the later bill keeps to the same room', async () => {
    const po = await headline()
    await postAll(po)
    await receive(po, 6)
    ok(await bill(po, 5))
    const second = await db.purchaseInvoice.findFirstOrThrow({ where: { poId: po.poId, lines: { some: { qtyBilled: 5 } } }, include: { lines: true } })
    const edit = (qty: number) => asIms(() => actions.updateInvoice(second.id, {
      invoiceNumber: second.invoiceNumber ?? undefined, invoiceDate: second.invoiceDate.toISOString().slice(0, 10),
      lines: [{ id: second.lines[0]!.id, qtyBilled: qty, unitCostForeign: 2 }],
    }))
    assert.equal((await edit(7)).success, false)
    ok(await edit(6))
    assert.deepEqual(await grir(po), [0, 0])
  })

  await t.test('random histories end with GR/IR at zero and agree with the model at every bill', async () => {
    let histories = 0
    let posted = 0
    let billsAfterCredit = 0
    for (let seed = 1; seed <= 25; seed++) {
      let state = seed * 2654435761 % 2147483647
      const rnd = (n: number) => { state = (state * 48271) % 2147483647; return state % n }
      const po = await order()
      // The model: ordered units received, units awaited as replacements, units returned for credit, units billed, and credit notes.
      const m = { ordinary: 0, awaited: 0, credit: 0, billed: 0, bills: 0, notes: [] as Array<{ units: number; posted: boolean }> }
      const kept = () => m.ordinary - m.credit
      const covered = () => m.notes.reduce((sum, n) => sum + n.units, 0)
      const room = () => Math.max(0, kept() - (m.billed - m.notes.filter((n) => n.posted).reduce((sum, n) => sum + n.units, 0)))
      const log: string[] = []
      const draftCredit = () => {
        const units = Math.min(Math.max(0, m.billed - kept()), m.credit) - covered()
        if (units > 0) m.notes.push({ units, posted: false })
      }
      const post = async () => {
        await postAll(po)
        for (const note of m.notes) if (!note.posted) { note.posted = true; posted += 1 }
        log.push('post')
      }
      const tryBill = async (qty: number) => {
        const expected = qty <= room()
        const result = await bill(po, qty)
        assert.equal(result.success, expected, `seed ${seed}: bill ${qty} with room ${room()} after ${log.join(', ')}: ${result.error}`)
        if (!result.success) return
        if (m.notes.some((n) => n.posted)) billsAfterCredit += 1
        m.billed += qty
        m.bills += 1
        log.push(`bill ${qty}`)
      }
      // Start from the state credits come out of: some received and billed, some of it sent back.
      const first = 2 + rnd(5)
      await receive(po, first)
      m.ordinary = first
      log.push(`receive ${first}`)
      await tryBill(1 + rnd(first))
      for (let step = 0; step < 12; step++) {
        const op = [0, 1, 2, 2, 3, 4, 5, 5][rnd(8)]!
        const onHand = kept() - m.awaited
        if (op === 0 && 10 - m.ordinary + m.awaited > 0) {
          const qty = 1 + rnd(10 - m.ordinary + m.awaited)
          await receive(po, qty)
          const ordinary = Math.min(qty, 10 - m.ordinary)
          m.ordinary += ordinary
          m.awaited -= qty - ordinary
          log.push(`receive ${qty}`)
        } else if (op === 1 && room() > 0) {
          await tryBill(1 + rnd(room() + 1))
        } else if (op === 2 && onHand > 0) {
          const qty = 1 + rnd(onHand)
          // A credit over more than one bill is raised by hand (no draft, so no units): such a return is left out of these histories.
          if (m.bills >= 2 && m.billed > kept() - qty) continue
          await giveBack(po, qty)
          m.credit += qty
          log.push(`return ${qty} for credit`)
          draftCredit()
        } else if (op === 3 && onHand > 0) {
          const qty = 1 + rnd(onHand)
          await giveBack(po, qty, 'REPLACEMENT')
          m.awaited += qty
          log.push(`return ${qty} for replacement`)
        } else if (op === 4 && m.awaited > 0 && !(m.bills >= 2 && m.billed > kept() - m.awaited)) {
          const open = await db.purchaseReturn.findMany({ where: { poId: po.poId, outcome: 'REPLACEMENT' }, include: { lines: { include: { replacementValues: true } } } })
          const target = open.map((r) => ({ id: r.id, units: r.lines.flatMap((l) => l.replacementValues).reduce((sum, v) => sum + Number(v.qty) - Number(v.qtyReplaced) - Number(v.qtyCancelled), 0) })).find((r) => r.units > 0)
          if (!target) continue
          ok(await asIms(() => actions.convertReplacementToCredit(po.poId, target.id, randomUUID(), target.units)))
          m.awaited -= target.units
          m.credit += target.units
          log.push(`convert ${target.units}`)
          draftCredit()
        } else if (op === 5 && m.notes.some((n) => !n.posted)) {
          await post()
        }
      }
      await post()
      // Everything still to come arrives, then the rest is billed.
      const rest = 10 - m.ordinary + m.awaited
      if (rest > 0) {
        await receive(po, rest)
        m.ordinary = 10
        m.awaited = 0
      }
      if (room() > 0) await tryBill(room())
      await tryBill(1)
      const [value, units] = await grir(po)
      assert.deepEqual([value, units], [0, 0], `seed ${seed}: ${log.join(', ')}`)
      assert.deepEqual((await db.supplierCreditNote.findMany({ where: { poId: po.poId }, orderBy: { createdAt: 'asc' } })).map((n) => Number((n.returnedUnits as Record<string, string> | null)?.[po.lineId] ?? -1)), m.notes.map((n) => n.units), `seed ${seed}: ${log.join(', ')}`)
      histories += 1
    }
    t.diagnostic(`${histories} histories, ${posted} credits posted, ${billsAfterCredit} bills after a posted credit`)
    assert.ok(posted >= 8 && billsAfterCredit >= 8, `the histories must exercise credits (${posted} posted, ${billsAfterCredit} bills after one)`)
  })
})
