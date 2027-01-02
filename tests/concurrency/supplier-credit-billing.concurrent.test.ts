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
  const extraTaxRateIds: string[] = []
  const extraSupplierIds: string[] = []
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
    await db.taxRate.deleteMany({ where: { id: { in: [taxRate.id, ...extraTaxRateIds] } } })
    await db.supplier.deleteMany({ where: { id: { in: extraSupplierIds } } })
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
  /**
   * Posts a draft, saying "post anyway" when asked: a return's draft that credits more than the order is still over-billed by (goods received
   * since the return, an older draft) is asked about, and these tests are about what the post then does.
   */
  async function postDraft(id: string) {
    const first = await asIms(() => actions.postSupplierCreditNote(id))
    if (!first.needsConfirmation) return ok(first)
    return ok(await asIms(() => actions.postSupplierCreditNote(id, { confirmedStillOverBilled: first.stillOverBilled })))
  }
  async function postAll(po: Po) {
    for (const note of await drafts(po)) await postDraft(note.id)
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
    assert.match(String(refused.error), /does not say how many units[\s\S]*ask Finance to check/)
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

  // ── Several lines at different prices: what one line was credited must never come off another ──────────────────────────
  type Line = { qty: number; price: number }
  type Multi = { poId: string; lines: Array<{ id: string; productId: string; price: number }>; currency: string; vat: number }
  async function multiOrder(defs: Line[], options: { currency?: string; rate?: number; vatRateId?: string; vat?: number; supplierId?: string } = {}): Promise<Multi> {
    serial += 1
    const rate = options.rate ?? 1
    const vat = options.vat ?? 0
    const currency = options.currency ?? 'GBP'
    const rows = []
    for (const [i, def] of defs.entries()) {
      const product = await mkProduct(`m${serial}x${i}`)
      const total = def.qty * def.price
      rows.push({ productId: product.id, qty: def.qty, sortOrder: i, taxRateId: options.vatRateId ?? taxRate.id, unitCostForeign: def.price, unitCostBase: def.price / rate, landedUnitCostBase: def.price / rate, totalForeign: total, totalBase: total / rate, taxForeign: total * vat, taxBase: (total * vat) / rate })
    }
    const net = defs.reduce((sum, d) => sum + d.qty * d.price, 0)
    const po = await db.purchaseOrder.create({
      data: {
        reference: `${run}-PO${serial}`, supplierId: options.supplierId ?? supplier.id, currency, fxRateToBase: rate, status: 'PO_SENT',
        subtotalForeign: net, subtotalBase: net / rate, taxForeign: net * vat, taxBase: (net * vat) / rate, totalForeign: net * (1 + vat), totalBase: (net * (1 + vat)) / rate,
        destinationWarehouseId: gic.id, lines: { create: rows },
      },
      include: { lines: { orderBy: { sortOrder: 'asc' } } },
    })
    poIds.push(po.id)
    return { poId: po.id, currency, vat, lines: po.lines.map((l, i) => ({ id: l.id, productId: l.productId, price: defs[i]!.price })) }
  }
  const receiveLine = async (po: Multi, i: number, qty: number) => ok(await asIms(() => actions.receivePurchaseOrder(po.poId, [{ poLineId: po.lines[i]!.id, qtyReceived: qty, warehouseId: gic.id }])))
  const returnLine = async (po: Multi, i: number, qty: number, outcome: 'CREDIT' | 'REPLACEMENT' = 'CREDIT') => ok(await asIms(() => actions.returnPurchaseOrder(
    po.poId, [{ poLineId: po.lines[i]!.id, qtyReturned: qty, warehouseId: gic.id }], 'faulty', undefined, randomUUID(), outcome,
  )))
  const billLines = (po: Multi, quantities: number[]) => asIms(() => actions.createInvoice(po.poId, {
    invoiceNumber: `${run}-${randomUUID().slice(0, 8)}`, invoiceDate: new Date().toISOString().slice(0, 10),
    lines: quantities.flatMap((qty, i) => (qty > 0 ? [{ kind: 'product' as const, poLineId: po.lines[i]!.id, qtyBilled: qty, unitCostForeign: po.lines[i]!.price }] : [])),
  }))
  const postAllMulti = async (po: Multi) => {
    for (const note of await db.supplierCreditNote.findMany({ where: { poId: po.poId, status: 'DRAFT' }, orderBy: { createdAt: 'asc' } })) await postDraft(note.id)
  }
  const creditsOf = async (po: Multi) => (await db.supplierCreditNote.findMany({ where: { poId: po.poId }, orderBy: { createdAt: 'asc' } }))
    .map((n) => ({ amount: Number(n.amountForeign), units: n.returnedUnits ? po.lines.map((l) => Number((n.returnedUnits as Record<string, string>)[l.id] ?? 0)) : null, posted: n.status === 'POSTED' }))
  const round = (value: number) => Math.round(value * 100) / 100 + 0
  /** Billed less posted credits, tax included, against the value of what is kept: 0 when the supplier is paid exactly. */
  async function overpaid(po: Multi) {
    const bills = await db.purchaseInvoice.findMany({ where: { poId: po.poId } })
    const posted = await db.supplierCreditNote.findMany({ where: { poId: po.poId, status: 'POSTED' } })
    const lines = await db.purchaseOrderLine.findMany({ where: { poId: po.poId }, orderBy: { sortOrder: 'asc' } })
    const kept = lines.reduce((sum, l, i) => sum + (Number(l.qtyReceived) - Number(l.qtyReturned)) * po.lines[i]!.price, 0)
    return round(bills.reduce((sum, b) => sum + Number(b.totalForeign), 0) - posted.reduce((sum, n) => sum + Number(n.amountForeign), 0) - kept * (1 + po.vat))
  }
  const grirOf = async (po: Multi) => (await grir({ poId: po.poId, productId: '', lineId: '' })).map((value) => value + 0)

  /** 10 X and 4 Y; 4 of each received and billed; 1 X returned and credited. */
  async function twoLines(x: number, y: number, options: Parameters<typeof multiOrder>[1] = {}) {
    const po = await multiOrder([{ qty: 10, price: x }, { qty: 4, price: y }], options)
    await receiveLine(po, 0, 4)
    await receiveLine(po, 1, 4)
    ok(await billLines(po, [4, 4]))
    await returnLine(po, 0, 1)
    await postAllMulti(po)
    await receiveLine(po, 0, 6)
    return po
  }

  const vatRate = await db.taxRate.create({ data: { name: `${run} standard`, rate: 0.2, accountingTaxType: 'INPUT2' } })
  extraTaxRateIds.push(vatRate.id)
  for (const [name, x, y, options] of [
    ['10 and 100', 10, 100, {}],
    ['100 and 10', 100, 10, {}],
    ['10 and 100 with 20% VAT', 10, 100, { vatRateId: vatRate.id, vat: 0.2 }],
    ['10 and 100 in euros', 10, 100, { currency: 'EUR', rate: 1.17 }],
  ] as const) {
    for (const rebillFirst of [false, true]) {
      await t.test(`a return on a second line is credited at its own price (${name}, ${rebillFirst ? 'billed again before' : 'billed again after'} the return)`, async () => {
        const po = await twoLines(x, y, options)
        const gross = 1 + po.vat
        if (rebillFirst) ok(await billLines(po, [6, 0]))
        await returnLine(po, 1, 1)
        assert.deepEqual((await creditsOf(po)).map((n) => [round(n.amount), n.units]), [[round(x * gross), [1, 0]], [round(y * gross), [0, 1]]])
        await postAllMulti(po)
        if (!rebillFirst) ok(await billLines(po, [6, 0]))
        assert.equal((await billLines(po, [1, 0])).success, false)
        assert.equal(await overpaid(po), 0)
        assert.deepEqual(await grirOf(po), [0, 0])
        if (po.currency !== 'GBP') {
          // The list of foreign bills Xero received outside IMS must not show the credited unit as still on its way.
          for (const bill of await db.purchaseInvoice.findMany({ where: { poId: po.poId } })) {
            await db.purchaseInvoice.update({ where: { id: bill.id }, data: { accountingInvoiceId: `xero-${randomUUID()}` } })
          }
          const { listNonImsBills } = await import('@/lib/domain/purchasing/purchase-fx-non-ims-bills')
          const listed = (await listNonImsBills()).candidates.filter((c) => c.poId === po.poId)
          assert.deepEqual(listed.map((c) => c.notReceived.qty), [])
          await db.purchaseInvoice.updateMany({ where: { poId: po.poId }, data: { accountingInvoiceId: null } })
        }
      })
    }
  }

  await t.test('the credit follows the price on the bill, not the price on the order', async () => {
    const po = await multiOrder([{ qty: 10, price: 10 }, { qty: 4, price: 100 }])
    await receiveLine(po, 0, 4)
    await receiveLine(po, 1, 4)
    ok(await billLines({ ...po, lines: po.lines.map((l, i) => ({ ...l, price: i === 0 ? 12 : 90 })) }, [4, 4]))
    await returnLine(po, 0, 1)
    await returnLine(po, 1, 2)
    assert.deepEqual((await creditsOf(po)).map((n) => [n.amount, n.units]), [[12, [1, 0]], [180, [0, 2]]])
  })

  await t.test('units returned one at a time are credited for exactly what was billed, rounding included', async () => {
    const po = await multiOrder([{ qty: 3, price: 1.11 }], { vatRateId: vatRate.id, vat: 0.2 })
    await receiveLine(po, 0, 3)
    ok(await billLines(po, [3]))
    for (let i = 0; i < 3; i++) await returnLine(po, 0, 1)
    const amounts = (await creditsOf(po)).map((n) => n.amount)
    const billedGross = Number((await db.purchaseInvoice.findFirstOrThrow({ where: { poId: po.poId } })).totalForeign)
    assert.equal(amounts.length, 3)
    assert.equal(Math.round(amounts.reduce((sum, a) => sum + a, 0) * 10_000), Math.round(billedGross * 10_000))
  })

  await t.test('a unit returned before it was billed is topped up by a later draft on the same bill, and posting it clears both lines', async () => {
    const prepaid = await db.supplier.create({ data: { name: `${run} prepaid`, currency: 'GBP', prepaid: true } })
    extraSupplierIds.push(prepaid.id)
    const po = await multiOrder([{ qty: 10, price: 10 }, { qty: 4, price: 100 }], { supplierId: prepaid.id })
    await receiveLine(po, 0, 4)
    await returnLine(po, 0, 1)
    ok(await billLines(po, [10, 4]))
    await receiveLine(po, 0, 6)
    await receiveLine(po, 1, 4)
    await returnLine(po, 1, 1)
    assert.deepEqual((await creditsOf(po)).map((n) => [n.amount, n.units]), [[110, [1, 1]]])
    await postAllMulti(po)
    assert.equal(await overpaid(po), 0)
    assert.deepEqual(await grirOf(po), [0, 0])
    const refused = await billLines(po, [1, 0])
    assert.equal(refused.success, false)
    assert.doesNotMatch(String(refused.error), /credit/i, 'a credit frees nothing for a prepaid supplier, so none is mentioned')
  })

  await t.test('a prepaid bill ahead of receipt: the credit is for the returned unit only, not the units still to come', async () => {
    const prepaid = await db.supplier.create({ data: { name: `${run} prepaid ahead`, currency: 'GBP', prepaid: true } })
    extraSupplierIds.push(prepaid.id)
    const po = await multiOrder([{ qty: 10, price: 2 }], { supplierId: prepaid.id })
    ok(await billLines(po, [10]))
    await receiveLine(po, 0, 4)
    await returnLine(po, 0, 1)
    assert.deepEqual((await creditsOf(po)).map((n) => [n.amount, n.units]), [[2, [1]]])
  })

  // ── A credit note entered by hand records no units: the draft after it must never pay again for what it may have paid ──
  const handCredit = (po: Multi, amountForeign: number, purchaseInvoiceId: string) => asIms(() => actions.recordSupplierFreightCreditNote({ poId: po.poId, amountForeign, reason: 'by hand', purchaseInvoiceId }))

  /** X 10 at 10, Y 4 at 100, Z 4 at 50: four of each on bill A, six more X on bill B; 1 X and 1 Y returned (two bills: no draft). */
  async function handCredited() {
    const po = await multiOrder([{ qty: 10, price: 10 }, { qty: 4, price: 100 }, { qty: 4, price: 50 }])
    for (let i = 0; i < 3; i++) await receiveLine(po, i, 4)
    ok(await billLines(po, [4, 4, 4]))
    await receiveLine(po, 0, 6)
    ok(await billLines(po, [6, 0, 0]))
    const booked = ok(await asIms(() => actions.returnPurchaseOrder(
      po.poId, [0, 1].map((i) => ({ poLineId: po.lines[i]!.id, qtyReturned: 1, warehouseId: gic.id })), 'faulty', undefined, randomUUID(), 'CREDIT',
    )))
    assert.match(String(booked.notice), /more than one bill/)
    assert.equal((await creditsOf(po)).length, 0)
    const billA = (await db.purchaseInvoice.findFirstOrThrow({ where: { poId: po.poId }, orderBy: { createdAt: 'asc' } })).id
    return { po, billA }
  }
  const returnAgain = async (po: Multi, i: number) => ok(await asIms(() => actions.returnPurchaseOrder(
    po.poId, [{ poLineId: po.lines[i]!.id, qtyReturned: 1, warehouseId: gic.id }], 'faulty', undefined, randomUUID(), 'CREDIT',
  )))

  for (const [name, line, amount, units, posted] of [
    ['the same line again, hand note posted', 1, 100, [0, 1, 0], true],
    ['another line, hand note posted', 2, 50, [0, 0, 1], true],
    ['another line, hand note still a draft', 2, 50, [0, 0, 1], false],
  ] as const) {
    await t.test(`after a hand-entered credit only the new return is drafted: ${name}`, async () => {
      const { po, billA } = await handCredited()
      ok(await handCredit(po, 110, billA))
      if (posted) await postAllMulti(po)
      const booked = await returnAgain(po, line)
      const notes = await creditsOf(po)
      assert.deepEqual(notes.slice(1).map((n) => [n.amount, n.units]), [[amount, units]])
      assert.match(String(booked.notice), /hand-entered credit note[\s\S]*covers only this return[\s\S]*returned earlier[\s\S]*may still need/)
      assert.equal(await db.activityLog.count({ where: { entityId: po.poId, action: 'return_credit_check_hand_entered', level: 'WARNING' } }), 1)
      await postAllMulti(po)
      assert.equal(Math.round((await creditsOf(po)).reduce((sum, n) => sum + n.amount, 0)), 110 + amount)
    })
  }

  await t.test('a hand-entered credit that uses up most of the bill leaves only what is left, and records no units', async () => {
    const { po, billA } = await handCredited()
    ok(await handCredit(po, 600, billA))
    const booked = await returnAgain(po, 1)
    assert.deepEqual((await creditsOf(po)).slice(1).map((n) => [n.amount, n.units]), [[40, null]])
    assert.match(String(booked.notice), /less than is owed[\s\S]*hand-entered credit note/)
  })

  // ── An earlier return credit with no recorded units is still money already taken back ──────────────────────────────
  const forgetUnits = async (po: Multi) => {
    const { Prisma } = await import('@/app/generated/prisma/client')
    await db.supplierCreditNote.updateMany({ where: { poId: po.poId, isReturnGenerated: true }, data: { returnedUnits: Prisma.DbNull } })
  }
  const creditTotalOf = async (po: Multi) => round((await creditsOf(po)).reduce((sum, n) => sum + n.amount, 0))
  const handOnFirstBill = async (po: Multi, amount: number) => {
    const bill = await db.purchaseInvoice.findFirstOrThrow({ where: { poId: po.poId }, orderBy: { createdAt: 'asc' } })
    ok(await handCredit(po, amount, bill.id))
    await postAllMulti(po)
  }

  for (const [name, options, otherBill] of [
    ['in pounds', {}, false],
    ['in euros', { currency: 'EUR', rate: 1.17 }, false],
    ['with another line billed on a second bill', {}, true],
  ] as const) {
    await t.test(`a prepaid credit without units is not paid again after a hand-entered one (${name})`, async () => {
      const prepaid = await db.supplier.create({ data: { name: `${run} prepaid ${name}`, currency: options.currency ?? 'GBP', prepaid: true } })
      extraSupplierIds.push(prepaid.id)
      const po = await multiOrder([{ qty: 10, price: 10 }, { qty: 4, price: 100 }, { qty: 4, price: 50 }], { ...options, supplierId: prepaid.id })
      ok(await billLines(po, [10, 4, 0]))
      await receiveLine(po, 0, 4)
      await receiveLine(po, 1, 4)
      await returnLine(po, 1, 1) // billed ahead of receipt: the draft is for the returned unit only
      assert.deepEqual((await creditsOf(po)).map((n) => [n.amount, n.units]), [[100, [0, 1, 0]]])
      // An older draft paid all the over-billed money, the units still to come included, and recorded no units. Write it as it was left.
      const { Prisma } = await import('@/app/generated/prisma/client')
      await db.supplierCreditNote.updateMany({ where: { poId: po.poId, isReturnGenerated: true }, data: { returnedUnits: Prisma.DbNull, amountForeign: 160, amountBase: round(160 / ('rate' in options ? options.rate : 1)) } })
      await postAllMulti(po)
      assert.equal(await creditTotalOf(po), 160)
      await handOnFirstBill(po, 20)
      await receiveLine(po, 0, 6)
      // A later bill for something else is billed ahead of receipt too: it is not part of this bill's figure.
      if (otherBill) ok(await billLines(po, [0, 0, 4]))
      const booked = await returnAgain(po, 1)
      await postAllMulti(po)
      assert.equal((await creditsOf(po)).at(-1)!.amount, 40)
      assert.equal(await creditTotalOf(po), 220)
      assert.match(String(booked.notice), /taken into account and the draft is for less/)
    })
  }

  await t.test('an older credit without units that leaves no draft is said, with no hand-entered note, and nobody is told to raise one', async () => {
    const prepaid = await db.supplier.create({ data: { name: `${run} prepaid older`, currency: 'GBP', prepaid: true } })
    extraSupplierIds.push(prepaid.id)
    const po = await multiOrder([{ qty: 10, price: 2 }], { supplierId: prepaid.id })
    ok(await billLines(po, [10]))
    await receiveLine(po, 0, 8)
    await returnLine(po, 0, 1)
    // The older draft paid for the two units still to come as well, and recorded no units.
    const { Prisma } = await import('@/app/generated/prisma/client')
    await db.supplierCreditNote.updateMany({ where: { poId: po.poId, isReturnGenerated: true }, data: { returnedUnits: Prisma.DbNull, amountForeign: 6, amountBase: 6 } })
    const booked = await returnAgain(po, 0)
    assert.equal((await creditsOf(po)).length, 1, 'no second draft')
    assert.match(String(booked.notice), /does not say which units it covers[\s\S]*before anything is raised by hand/)
    const logged = async (action: string) => (await db.activityLog.findMany({ where: { entityId: po.poId, action } })).map((row) => row.description)
    assert.equal((await logged('return_credit_check_earlier')).length, 1)
    assert.equal((await logged('return_credit_check_hand_entered')).length, 0)
    const overBilled = await logged('return_overbilled_bill')
    assert.match(overBilled.at(-1)!, /2 returned unit\(s\) still billed[\s\S]*Check the supplier credit notes before raising a credit by hand/)
  })

  await t.test('an old credit that already pays for a returned unit leaves no draft after a re-delivery', async () => {
    const po = await multiOrder([{ qty: 5, price: 100 }, { qty: 4, price: 10 }])
    await receiveLine(po, 0, 4)
    await receiveLine(po, 1, 4)
    ok(await billLines(po, [4, 4]))
    await returnLine(po, 0, 1)
    await forgetUnits(po)
    await postAllMulti(po)
    await receiveLine(po, 0, 1)
    await handOnFirstBill(po, 5)
    const booked = await returnAgain(po, 0)
    await postAllMulti(po)
    assert.equal(await creditTotalOf(po), 105)
    assert.match(String(booked.notice), /no draft was created for this return/)
  })

  await t.test('an old credit for one line does not shrink the credit for units it did not pay for', async () => {
    const po = await multiOrder([{ qty: 4, price: 100 }, { qty: 4, price: 10 }])
    await receiveLine(po, 0, 4)
    await receiveLine(po, 1, 4)
    ok(await billLines(po, [4, 4]))
    await returnLine(po, 0, 1)
    await forgetUnits(po)
    await postAllMulti(po)
    await handOnFirstBill(po, 5)
    await returnLine(po, 1, 1)
    await returnLine(po, 0, 1)
    assert.deepEqual((await creditsOf(po)).map((n) => n.amount), [100, 5, 10, 100])
  })

  await t.test('random histories over two and three lines match a model that knows nothing of the code', async () => {
    let histories = 0, posted = 0, billsAfterCredit = 0, byHand = 0, handNotes = 0, draftsAfterHandNote = 0
    for (let seed = 1; seed <= 80; seed++) {
      let state = seed * 2654435761 % 2147483647
      const rnd = (n: number) => { state = (state * 48271) % 2147483647; return state % n }
      const prices = [10, 100, 3.5].slice(0, 2 + rnd(2))
      if (rnd(2)) prices.reverse()
      const po = await multiOrder(prices.map((price) => ({ qty: 10, price })))
      // Per line: ordered units received, units awaited as replacements, returned for credit, billed, the bills it is on, units a
      // credit note pays for (drafted / posted), and whether a return of it ever got no draft.
      const m = prices.map(() => ({ ordinary: 0, awaited: 0, credit: 0, billed: 0, bills: 0, drafted: 0, posted: 0, byHand: false }))
      type M = (typeof m)[number]
      const kept = (l: M) => l.ordinary - l.credit
      const room = (l: M) => Math.max(0, kept(l) - (l.billed - l.posted))
      const log: string[] = []
      // Every second history has Finance entering credit notes by hand, for no more than is still missing.
      const withHand = seed % 2 === 0
      let handed = false
      const creditTotal = async () => (await creditsOf(po)).reduce((sum, n) => sum + n.amount, 0)
      /** The value of the units returned for credit that the supplier was paid (billed) for. */
      const owedValue = () => m.reduce((sum, l, i) => sum + Math.max(0, Math.min(l.billed - kept(l), l.credit)) * prices[i]!, 0)
      /** However the notes came about, together they never credit more than the returned, billed units are worth. */
      const neverTooMuch = async () => {
        const value = m.reduce((sum, l, i) => sum + Math.min(l.billed, l.credit) * prices[i]!, 0)
        const total = await creditTotal()
        assert.ok(total <= value + 0.001, `seed ${seed}: credited ${total} for ${value} of returned billed units: ${log.join(', ')}`)
      }
      let pending: number[][] = []
      let notesSeen = 0
      /** After a return (or a conversion) of line i: the draft, if one is owed, pays each of its units at that line's price. */
      const checkDraft = async (returned: number[]) => {
        const owed = (l: M) => Math.max(0, Math.min(l.billed - kept(l), l.credit) - l.drafted)
        const notes = await creditsOf(po)
        const fresh = notes.slice(notesSeen)
        notesSeen = notes.length
        const where = `seed ${seed}: ${log.join(', ')}`
        assert.ok(fresh.length <= 1, where)
        const note = fresh[0]
        await neverTooMuch()
        const lines = returned.flatMap((qty, i) => (qty > 0 ? [i] : []))
        if (handed) {
          // This return only, up to its own quantities; a short or missing draft is possible where the hand notes use the bill.
          if (!note) return
          const most = m.map((l, i) => Math.min(returned[i]!, owed(l)))
          assert.ok(round(note.amount) <= round(most.reduce((sum, units, i) => sum + units * prices[i]!, 0)), `after a hand note: ${where}`)
          draftsAfterHandNote += 1
          if (!note.units) return
          assert.deepEqual(note.units, most, `units after a hand note: ${where}`)
          most.forEach((units, i) => { m[i]!.drafted += units })
          pending.push(note.units)
          return
        }
        if (!note) {
          const unpaid = lines.filter((i) => owed(m[i]!) > 0)
          if (unpaid.length > 0) {
            assert.ok(unpaid.some((i) => m[i]!.bills >= 2), `no draft although lines ${unpaid} are owed and each is on one bill: ${where}`)
            for (const i of unpaid) m[i]!.byHand = true
            byHand += 1
          }
          return
        }
        assert.ok(note.units, where)
        for (const i of lines) assert.equal(note.units[i], owed(m[i]!), `units of line ${i}: ${where}`)
        note.units.forEach((units, line) => assert.ok(units <= owed(m[line]!), `line ${line} paid for more than it is owed: ${where}`))
        assert.equal(round(note.amount), round(note.units.reduce((sum, units, line) => sum + units * prices[line]!, 0)), `money: ${where}`)
        note.units.forEach((units, line) => { m[line]!.drafted += units })
        pending.push(note.units)
      }
      const post = async () => {
        await postAllMulti(po)
        for (const units of pending) { units.forEach((u, line) => { m[line]!.posted += u }); posted += 1 }
        pending = []
        log.push('post')
      }
      const tryBill = async (quantities: number[]) => {
        const expected = quantities.every((qty, i) => qty <= room(m[i]!))
        const result = await billLines(po, quantities)
        assert.equal(result.success, expected, `seed ${seed}: bill ${quantities} after ${log.join(', ')}: ${result.error}`)
        if (!result.success) return
        if (m.some((l) => l.posted > 0)) billsAfterCredit += 1
        quantities.forEach((qty, i) => { if (qty > 0) { m[i]!.billed += qty; m[i]!.bills += 1 } })
        log.push(`bill ${quantities}`)
      }
      // One bill for part of every line, then anything.
      for (let i = 0; i < m.length; i++) {
        const first = 2 + rnd(5)
        await receiveLine(po, i, first)
        m[i]!.ordinary = first
        log.push(`receive ${i}:${first}`)
      }
      await tryBill(m.map((l) => (withHand ? l.ordinary : 1 + rnd(l.ordinary))))
      // Histories with hand-entered notes start with the first line on two bills, where a return gets no draft and Finance credits by hand.
      if (withHand) {
        for (let i = 0; i < m.length; i++) {
          const more = 1 + rnd(10 - m[i]!.ordinary)
          await receiveLine(po, i, more)
          m[i]!.ordinary += more
          log.push(`receive ${i}:${more}`)
        }
        await tryBill(m.map((l, i) => (i === 0 ? room(l) : 0)))
      }
      for (let step = 0; step < 14; step++) {
        const op = (withHand ? [0, 1, 2, 2, 2, 3, 4, 5, 6, 6, 6] : [0, 1, 2, 2, 2, 3, 4, 5, 5])[rnd(withHand ? 11 : 9)]!
        const i = rnd(m.length)
        const l = m[i]!
        const onHand = kept(l) - l.awaited
        if (op === 0 && 10 - l.ordinary + l.awaited > 0) {
          const qty = 1 + rnd(10 - l.ordinary + l.awaited)
          await receiveLine(po, i, qty)
          const ordinary = Math.min(qty, 10 - l.ordinary)
          l.ordinary += ordinary
          l.awaited -= qty - ordinary
          log.push(`receive ${i}:${qty}`)
        } else if (op === 1 && room(l) > 0) {
          await tryBill(m.map((line, n) => (n === i ? 1 + rnd(room(line)) : 0)))
        } else if (op === 2 && onHand > 0) {
          // With hand notes in play, some returns take a second line along: one of them may be on two bills.
          const returned = m.map(() => 0)
          returned[i] = 1 + rnd(onHand)
          const other = i === 0 ? 1 : 0
          if (withHand && rnd(3) > 0 && kept(m[other]!) - m[other]!.awaited > 0) returned[other] = 1
          ok(await asIms(() => actions.returnPurchaseOrder(
            po.poId, returned.flatMap((qty, n) => (qty > 0 ? [{ poLineId: po.lines[n]!.id, qtyReturned: qty, warehouseId: gic.id }] : [])), 'faulty', undefined, randomUUID(), 'CREDIT',
          )))
          returned.forEach((qty, n) => { m[n]!.credit += qty })
          log.push(`return ${returned}`)
          await checkDraft(returned)
        } else if (op === 3 && onHand > 0) {
          const qty = 1 + rnd(onHand)
          await returnLine(po, i, qty, 'REPLACEMENT')
          l.awaited += qty
          log.push(`replace ${i}:${qty}`)
        } else if (op === 4 && l.awaited > 0) {
          const open = await db.purchaseReturn.findMany({ where: { poId: po.poId, outcome: 'REPLACEMENT', lines: { some: { poLineId: po.lines[i]!.id } } }, include: { lines: { include: { replacementValues: true } } }, orderBy: { createdAt: 'asc' } })
          const target = open.map((r) => ({ id: r.id, units: r.lines.flatMap((line) => line.replacementValues).reduce((sum, v) => sum + Number(v.qty) - Number(v.qtyReplaced) - Number(v.qtyCancelled), 0) })).find((r) => r.units > 0)
          if (!target) continue
          ok(await asIms(() => actions.convertReplacementToCredit(po.poId, target.id, randomUUID(), target.units)))
          l.awaited -= target.units
          l.credit += target.units
          log.push(`convert ${i}:${target.units}`)
          await checkDraft(m.map((_, n) => (n === i ? target.units : 0)))
        } else if (op === 5 && pending.length > 0) {
          await post()
        } else if (op === 6) {
          const missing = owedValue() - await creditTotal()
          if (missing < 1) continue
          const bills = await db.purchaseInvoice.findMany({ where: { poId: po.poId }, include: { supplierCreditNotes: true }, orderBy: { createdAt: 'asc' } })
          const free = bills.map((b) => ({ id: b.id, left: Number(b.totalForeign) - b.supplierCreditNotes.reduce((sum, n) => sum + Number(n.amountForeign), 0) }))
            .find((b) => b.left >= 1)
          if (!free) continue
          const amount = round(Math.min(free.left, rnd(4) ? missing : missing / 2))
          ok(await handCredit(po, amount, free.id))
          notesSeen += 1
          handed = true
          handNotes += 1
          log.push(`hand ${amount}`)
          if (rnd(2)) await post()
        }
      }
      await post()
      // Everything still to come arrives, then the rest is billed.
      for (let i = 0; i < m.length; i++) {
        const l = m[i]!
        const rest = 10 - l.ordinary + l.awaited
        if (rest > 0) {
          await receiveLine(po, i, rest)
          l.ordinary = 10
          l.awaited = 0
        }
      }
      if (m.some((l) => room(l) > 0)) await tryBill(m.map(room))
      await tryBill(m.map((_, i) => (i === 0 ? 1 : 0)))
      // Money: what is billed less what is credited is what is kept, but for units whose credit had to be raised by hand.
      const where = `seed ${seed}: ${log.join(', ')}`
      await neverTooMuch()
      histories += 1
      if (handed) continue
      const handOwed = m.reduce((sum, l, i) => {
        const unpaid = Math.max(0, l.billed - l.posted - kept(l))
        assert.ok(unpaid === 0 || l.byHand, `line ${i} is over-billed by ${unpaid} with a draft never refused: ${where}`)
        return sum + unpaid * prices[i]!
      }, 0)
      assert.equal(await overpaid(po), round(handOwed), where)
      if (handOwed === 0) assert.deepEqual(await grirOf(po), [0, 0], where)
    }
    t.diagnostic(`${histories} histories, ${posted} credits posted, ${billsAfterCredit} bills after a posted credit, ${byHand} returns left to hand, ${handNotes} hand-entered notes, ${draftsAfterHandNote} drafts after one`)
    assert.ok(handNotes >= 20 && draftsAfterHandNote >= 5, `the histories must exercise hand-entered notes (${handNotes} notes, ${draftsAfterHandNote} drafts after one)`)
    assert.ok(posted >= 30 && billsAfterCredit >= 20, `the histories must exercise credits (${posted} posted, ${billsAfterCredit} bills after one)`)
  })
})
