import './scratch-database-setup' // FIRST: refuses to load unless the scratch DB was verified
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test from 'node:test'

import { shortClosingFixtures, type ShortOrder } from '../helpers/po-short-closing-fixtures'

/**
 * A SUPPLIER RETURN'S DRAFT CREDIT AFTER THE BILL WAS CORRECTED: posting it asks first, and Recalculate works it out again. Through the
 * real actions on real Postgres; the races hold the order's row until both writers wait. GATED on RUN_DB_CONCURRENCY_TESTS.
 * Unless said otherwise: 10 ordered at 10.00 without VAT, all received and billed, 4 returned, so the draft is 40.
 *
 * [mutation: delete the question in postSupplierCreditNote, or `excludeCreditNoteId` in reworkReturnDraft, or the order lock in
 * recalculateReturnCreditNote]
 */
const RUN = process.env.RUN_DB_CONCURRENCY_TESTS === '1'
const SKIP = { skip: !RUN && 'set RUN_DB_CONCURRENCY_TESTS=1' } as const
const ROUNDS = 10

test('recalculating a supplier return draft credit note', SKIP, async (t) => {
  const { loadEnv } = await import('./po-landed-fixtures')
  loadEnv()
  const f = await shortClosingFixtures()
  const { db } = f
  const { Prisma } = await import('@/app/generated/prisma/client')
  const rateIds: string[] = []
  t.after(async () => { await f.cleanup(); await db.taxRate.deleteMany({ where: { id: { in: rateIds } } }) })

  const today = () => new Date().toISOString().slice(0, 10)
  const ok = <T extends { success: boolean; error?: string }>(result: T): T => { assert.equal(result.success, true, result.error); return result }

  /** An order of `ordered`, of which `arrived` are received and billed and `returned` go back for credit. */
  async function returned(options: { ordered?: number; arrived?: number; returned?: number } = {}) {
    const po = await f.mkOrder({ qty: options.ordered ?? 10, unit: 10 })
    const arrived = options.arrived ?? 10
    await f.receive(po, arrived)
    const billId = await f.bill(po, arrived)
    await f.giveBack(po, options.returned ?? 4)
    return { po, billId }
  }
  /** The supplier reissues the bill for `qty` units and it is edited to match. */
  async function correctBill(billId: string, qty: number) {
    const bill = await db.purchaseInvoice.findUniqueOrThrow({ where: { id: billId }, include: { lines: true } })
    return f.orders.updateInvoice(billId, {
      invoiceDate: bill.invoiceDate.toISOString().slice(0, 10), invoiceNumber: bill.invoiceNumber!,
      lines: [{ id: bill.lines[0]!.id, qtyBilled: qty, unitCostForeign: 10 }],
    })
  }
  const notes = (po: ShortOrder) => db.supplierCreditNote.findMany({ where: { poId: po.id }, orderBy: [{ createdAt: 'asc' }, { id: 'asc' }] })
  const theDraft = async (po: ShortOrder) => {
    const rows = await notes(po)
    assert.equal(rows.length, 1)
    return rows[0]!
  }
  const amounts = async (po: ShortOrder) => (await notes(po)).map((n) => Number(n.amountForeign))
  const recalc = (po: ShortOrder, id: string, confirmedAmount?: number) => f.orders.recalculateReturnCreditNote(po.id, id, confirmedAmount === undefined ? {} : { confirmedAmount })
  /** Looks at the plan, then confirms it. */
  async function apply(po: ShortOrder, id: string) {
    const preview = ok(await recalc(po, id))
    ok(await recalc(po, id, preview.plan!.newAmount))
    return preview.plan!
  }
  const handCredit = (po: ShortOrder, billId: string, amount: number) => db.supplierCreditNote.create({
    data: { poId: po.id, purchaseInvoiceId: billId, supplierId: po.supplierId, reference: po.reference, amountForeign: amount, amountBase: amount, currency: 'GBP', fxRateToBase: 1, status: 'DRAFT' },
  })
  const logs = (po: ShortOrder) => db.activityLog.findMany({ where: { entityId: po.id, action: 'supplier_credit_note_recalculated' }, orderBy: { createdAt: 'asc' } })

  await t.test('bill corrected for all the returned units: posting asks, Recalculate removes the draft, GR/IR nets to zero', async () => {
    const { po, billId } = await returned()
    ok(await correctBill(billId, 6))
    assert.equal(await f.grir(po), 0, 'the bill edit already took the returned units off GR/IR')
    const draft = await theDraft(po)
    assert.equal(Number(draft.amountForeign), 40)

    const asked = await f.orders.postSupplierCreditNote(draft.id)
    assert.equal(asked.success, false)
    assert.equal(asked.needsConfirmation, true)
    assert.equal(asked.stillOverBilled, 0)
    assert.match(asked.error!, /credits GBP 40\.00.*only GBP 0\.00.*Recalculate/)
    assert.equal((await theDraft(po)).status, 'DRAFT')
    assert.equal(await db.accountingSyncLog.count({ where: { referenceId: draft.id } }), 0)
    assert.equal(await f.grir(po), 0)

    const preview = ok(await recalc(po, draft.id))
    assert.deepEqual([preview.plan!.currentAmount, preview.plan!.newAmount, preview.plan!.unchanged], [40, 0, false])
    assert.match(preview.plan!.message, /would be removed.*received again but not yet billed/)
    assert.equal((await notes(po)).length, 1, 'looking writes nothing')
    assert.equal((await logs(po)).length, 0)

    ok(await recalc(po, draft.id, 0))
    assert.deepEqual(await amounts(po), [])
    assert.equal(await f.grir(po), 0)
    const [log] = await logs(po)
    assert.match(log!.description, /GBP 40\.00 removed/)
    const metadata = log!.metadata as Record<string, unknown>
    assert.deepEqual([metadata.creditNoteId, metadata.previousAmountForeign, metadata.amountForeign], [draft.id, 40, 0])
  })

  await t.test('confirmed all the same: the credit posts and credits the units a second time, as the question said', async () => {
    const { po, billId } = await returned()
    ok(await correctBill(billId, 6))
    const draft = await theDraft(po)
    const stale = await f.orders.postSupplierCreditNote(draft.id, { confirmedStillOverBilled: 25 })
    assert.equal(stale.needsConfirmation, true, 'a confirmation of another figure is asked again')
    ok(await f.orders.postSupplierCreditNote(draft.id, { confirmedStillOverBilled: 0 }))
    assert.equal((await theDraft(po)).status, 'POSTED')
    assert.equal(await f.grir(po), 40)
  })

  await t.test('bill corrected part way: the row is kept with the new amount, which posts within the cap', async () => {
    const { po, billId } = await returned()
    const before = await theDraft(po)
    ok(await correctBill(billId, 8))
    const stale = await recalc(po, before.id, 30)
    assert.equal(stale.success, false)
    assert.match(stale.error!, /changed since you looked.*to GBP 20\.00/)
    assert.equal(Number((await theDraft(po)).amountForeign), 40)

    const plan = await apply(po, before.id)
    assert.equal(plan.newAmount, 20)
    const after = await theDraft(po)
    assert.deepEqual(
      [after.id, after.createdAt, after.createdBy, after.reference, after.reason, after.purchaseInvoiceId, Number(after.amountForeign), Number(after.amountBase), after.returnedUnits],
      [before.id, before.createdAt, before.createdBy, before.reference, before.reason, billId, 20, 20, { [po.lineId]: '2' }],
    )
    const [log] = await logs(po)
    assert.equal(log!.userId, f.userId)
    assert.match(log!.description, /GBP 40\.00 to GBP 20\.00/)
    // The bill is 80 and the draft takes 20 of it.
    assert.equal((await f.orders.recordSupplierFreightCreditNote({ poId: po.id, purchaseInvoiceId: billId, amountForeign: 61 })).success, false)
    ok(await f.orders.postSupplierCreditNote(after.id))
    assert.equal(await f.grir(po), 0)
  })

  await t.test('nothing changed: Recalculate says so and writes nothing, and posting does not ask', async () => {
    const { po } = await returned()
    const draft = await theDraft(po)
    const preview = ok(await recalc(po, draft.id))
    assert.deepEqual([preview.plan!.newAmount, preview.plan!.unchanged], [40, true])
    ok(await recalc(po, draft.id, 40))
    assert.equal((await logs(po)).length, 0)
    ok(await f.orders.postSupplierCreditNote(draft.id))
    assert.equal(await f.grir(po), 0)
    assert.match((await recalc(po, draft.id)).error!, /has been posted/)
  })

  for (const firstIndex of [0, 1]) {
    await t.test(`two return drafts, draft ${firstIndex + 1} recalculated first: together never above what is owed`, async () => {
      const { po, billId } = await returned()
      await f.giveBack(po, 2)
      assert.deepEqual(await amounts(po), [40, 20])
      // 7 billed, 4 kept: 30 is owed.
      ok(await correctBill(billId, 7))
      const ids = (await notes(po)).map((n) => n.id)
      await apply(po, ids[firstIndex]!)
      await apply(po, ids[1 - firstIndex]!)
      assert.equal((await amounts(po)).reduce((sum, v) => sum + v, 0), 30)
      for (const note of await notes(po)) ok(await f.orders.postSupplierCreditNote(note.id))
      assert.equal(await f.grir(po), 0)
    })
  }

  await t.test('an earlier return credit already posted counts as credited', async () => {
    const { po, billId } = await returned()
    ok(await f.orders.postSupplierCreditNote((await theDraft(po)).id))
    await f.giveBack(po, 2)
    // 9 billed, 4 kept: 50 is owed, 40 is posted.
    ok(await correctBill(billId, 9))
    const draft = (await notes(po)).find((n) => n.status === 'DRAFT')!
    assert.equal((await apply(po, draft.id)).newAmount, 10)
    ok(await f.orders.postSupplierCreditNote(draft.id))
    assert.deepEqual(await amounts(po), [40, 10])
    assert.equal(await f.grir(po), 0)
  })

  await t.test('a draft that records no units is worked out from its return, and then records them', async () => {
    const { po, billId } = await returned()
    const draft = await theDraft(po)
    await db.supplierCreditNote.update({ where: { id: draft.id }, data: { returnedUnits: Prisma.DbNull } })
    ok(await correctBill(billId, 8))
    assert.equal((await apply(po, draft.id)).newAmount, 20)
    assert.deepEqual((await theDraft(po)).returnedUnits, { [po.lineId]: '2' })

    await db.supplierCreditNote.update({ where: { id: draft.id }, data: { returnedUnits: Prisma.DbNull, reference: 'no such return' } })
    assert.match((await recalc(po, draft.id)).error!, /does not say which returned units/)
    assert.equal(Number((await theDraft(po)).amountForeign), 20)
  })

  await t.test('4 returned and the rest received afterwards, second bill not in yet: posting asks, and the confirmed credit is right', async () => {
    const { po } = await returned({ arrived: 6 })
    await f.receive(po, 4)
    const draft = await theDraft(po)
    const preview = ok(await recalc(po, draft.id))
    assert.match(preview.plan!.message, /received again but not yet billed/)
    const asked = await f.orders.postSupplierCreditNote(draft.id)
    assert.equal(asked.needsConfirmation, true)
    ok(await f.orders.postSupplierCreditNote(draft.id, { confirmedStillOverBilled: asked.stillOverBilled }))
    await f.bill(po, 4)
    assert.equal(await f.grir(po), 0)
  })

  await t.test('units now billed on two bills: Recalculate says so and changes nothing, and posting does not ask', async () => {
    const { po } = await returned({ ordered: 20, arrived: 6 })
    await f.bill(po, 4)
    const draft = await theDraft(po)
    for (const confirmed of [undefined, 0]) {
      const result = await recalc(po, draft.id, confirmed)
      assert.equal(result.success, false)
      assert.match(result.error!, /more than one supplier bill/)
    }
    assert.equal(Number((await theDraft(po)).amountForeign), 40)
    ok(await f.orders.postSupplierCreditNote(draft.id))
  })

  await t.test('a credit entered by hand: what no longer fits is named, and a full bill leaves the draft alone', async () => {
    const { po, billId } = await returned()
    const draft = await theDraft(po)
    ok(await correctBill(billId, 9))
    const hand = await handCredit(po, billId, 75)
    const preview = ok(await recalc(po, draft.id))
    assert.equal(preview.plan!.newAmount, 15)
    assert.match(preview.plan!.message, /no room for GBP 15\.00/)

    await db.supplierCreditNote.update({ where: { id: hand.id }, data: { amountForeign: 90, amountBase: 90 } })
    for (const confirmed of [undefined, 0]) {
      const full = await recalc(po, draft.id, confirmed)
      assert.equal(full.success, false)
      assert.match(full.error!, /GBP 30\.00 of it does not fit/)
    }
    assert.equal(Number((await db.supplierCreditNote.findUniqueOrThrow({ where: { id: draft.id } })).amountForeign), 40)

    await db.supplierCreditNote.update({ where: { id: hand.id }, data: { amountForeign: 30, amountBase: 30 } })
    assert.equal((await apply(po, draft.id)).newAmount, 30)
  })

  await t.test('mixed VAT: a draft at the bill average is refused, Recalculate gives the units their own VAT, and it posts', async () => {
    const rate = async (value: number, accountingTaxType: string) => {
      const row = await db.taxRate.create({ data: { name: `rcr-${randomUUID().slice(0, 8)}`, rate: value, usedFor: 'PURCHASE', accountingTaxType, countryCode: 'GB' } })
      rateIds.push(row.id)
      return row
    }
    const goods = await rate(0.2, 'INPUT2')
    const exempt = await rate(0, 'NONE')
    const po = await f.mkOrder({ vat: 0.2, qty: 10, unit: 10 })
    const freight = await db.freightCostLine.create({ data: { poId: po.id, description: 'carriage', amountForeign: 50, amountBase: 50, vatable: false } })
    await f.receive(po, 10)
    ok(await f.orders.createInvoice(po.id, {
      invoiceDate: today(), invoiceNumber: `INV-${randomUUID().slice(0, 8)}`,
      lines: [
        { kind: 'product', poLineId: po.lineId, qtyBilled: 10, unitCostForeign: 10 },
        { kind: 'cost', costLineId: freight.id, description: 'carriage', amountForeign: 50 },
      ],
    }))
    const bill = await db.purchaseInvoice.findFirstOrThrow({ where: { poId: po.id }, include: { lines: true } })
    for (const line of bill.lines) {
      const own = line.poLineId ? goods : exempt
      await db.purchaseInvoiceLine.update({ where: { id: line.id }, data: { taxRateId: own.id, taxRateValue: own.rate, taxType: own.accountingTaxType, taxReverseCharge: false } })
    }
    await db.purchaseInvoice.update({ where: { id: bill.id }, data: { taxForeign: 20, totalForeign: 170 } })
    await f.giveBack(po, 2)
    const draft = await theDraft(po)
    assert.equal(Number(draft.amountForeign), 24)
    // As an older draft was written: at the bill's average rate, recording no units.
    await db.supplierCreditNote.update({ where: { id: draft.id }, data: { amountForeign: 22.6667, amountBase: 22.6667, returnedUnits: Prisma.DbNull } })
    assert.match((await f.orders.postSupplierCreditNote(draft.id)).error!, /Use Recalculate/)
    assert.equal((await apply(po, draft.id)).newAmount, 24)
    ok(await f.orders.postSupplierCreditNote(draft.id))
  })

  await t.test('only someone who may invoice, and only an unqueued return draft of this order', async () => {
    const { po, billId } = await returned()
    const draft = await theDraft(po)
    ok(await correctBill(billId, 6))
    f.actAs('WAREHOUSE')
    try {
      assert.equal((await recalc(po, draft.id)).success, false)
      assert.equal((await recalc(po, draft.id, 0)).success, false)
    } finally {
      f.actAs('ADMIN')
    }
    const elsewhere = await returned()
    assert.match((await recalc(elsewhere.po, draft.id, 0)).error!, /not found/)
    const hand = await handCredit(po, billId, 5)
    assert.match((await recalc(po, hand.id)).error!, /drafted by a supplier return/)
    await db.accountingSyncLog.create({ data: { type: 'PURCHASE_CREDIT_NOTE', referenceType: 'SupplierCreditNote', referenceId: draft.id, status: 'CANCELLED', connector: 'xero', payload: {} } })
    assert.match((await recalc(po, draft.id, 0)).error!, /queued to accounting/)
    assert.deepEqual(await amounts(po), [40, 5])
  })

  /** Starts `first`, then `second`, both behind the order's row lock, and lets them through in that order. */
  async function race<A, B>(po: ShortOrder, first: () => Promise<A>, second: () => Promise<B>): Promise<[A, B]> {
    const waiting = async (n: number) => {
      for (let i = 0; i < 400; i++) {
        const [row] = await db.$queryRaw<Array<{ n: number }>>`SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'`
        if (row!.n >= n) return
        await new Promise((resolve) => setTimeout(resolve, 25))
      }
      assert.fail(`never saw ${n} waiting backends`)
    }
    let a: Promise<A> | undefined
    let b: Promise<B> | undefined
    await db.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM purchase_orders WHERE id = ${po.id} FOR UPDATE`
      a = first()
      await waiting(1)
      b = second()
      await waiting(2)
    }, { timeout: 30_000 })
    return Promise.all([a!, b!])
  }

  await t.test('two Recalculates at once: the draft is changed once', async () => {
    for (let round = 0; round < ROUNDS; round++) {
      const { po, billId } = await returned()
      const draft = await theDraft(po)
      ok(await correctBill(billId, 8))
      const [a, b] = await race(po, () => recalc(po, draft.id, 20), () => recalc(po, draft.id, 20))
      ok(a)
      ok(b)
      assert.deepEqual(await amounts(po), [20])
      assert.equal((await logs(po)).length, 1)
    }
  })

  await t.test('Recalculate against posting, both orders: exactly one of them takes effect', async () => {
    for (let round = 0; round < ROUNDS; round++) {
      const { po, billId } = await returned()
      const draft = await theDraft(po)
      ok(await correctBill(billId, 8))
      const recalculating = () => recalc(po, draft.id, 20)
      // The person has already said "post anyway".
      const posting = () => f.orders.postSupplierCreditNote(draft.id, { confirmedStillOverBilled: 20 })
      const recalcFirst = round % 2 === 0
      const [a, b] = await race<{ success: boolean; error?: string }, { success: boolean; error?: string }>(po, recalcFirst ? recalculating : posting, recalcFirst ? posting : recalculating)
      assert.equal(a.success, true, a.error)
      assert.equal(b.success, false)
      const note = await theDraft(po)
      assert.deepEqual([note.status, Number(note.amountForeign)], recalcFirst ? ['DRAFT', 20] : ['POSTED', 40])
      assert.equal(await db.accountingSyncLog.count({ where: { referenceId: draft.id } }), recalcFirst ? 0 : 1)
    }
  })

  await t.test('Recalculate against a bill edit, both orders: never applied on a bill it was not worked out from', async () => {
    for (let round = 0; round < ROUNDS; round++) {
      const { po, billId } = await returned()
      const draft = await theDraft(po)
      ok(await correctBill(billId, 8))
      const recalculating = () => recalc(po, draft.id, 20)
      const editing = () => correctBill(billId, 6)
      const recalcFirst = round % 2 === 0
      const [a, b] = await race<{ success: boolean; error?: string }, { success: boolean; error?: string }>(po, recalcFirst ? recalculating : editing, recalcFirst ? editing : recalculating)
      assert.equal(a.success, true, a.error)
      if (recalcFirst) {
        assert.equal(b.success, true, b.error)
        assert.deepEqual(await amounts(po), [20])
      } else {
        assert.equal(b.success, false)
        assert.match(b.error!, /changed since you looked/)
        assert.deepEqual(await amounts(po), [40])
      }
    }
  })
})
