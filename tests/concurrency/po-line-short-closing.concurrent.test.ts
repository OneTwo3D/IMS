import './scratch-database-setup' // FIRST: refuses to load unless the scratch DB was verified
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test from 'node:test'

import { shortClosingFixtures, type ShortOrder } from '../helpers/po-short-closing-fixtures'

/**
 * CLOSING MISSING PURCHASE ORDER UNITS AT THE SAME TIME AS OTHER WRITES, on real Postgres with the real locks. Each race is forced by
 * holding the order's row until both writers wait, so the second reads what the first left. A deadlock shows as a failure of either
 * writer. The arithmetic itself is tests/db/po-line-short-closing.test.ts.
 */
const RUN = process.env.RUN_DB_CONCURRENCY_TESTS === '1'
const SKIP = { skip: !RUN && 'set RUN_DB_CONCURRENCY_TESTS=1' } as const

type Settled = { ok: boolean; error: string; value: unknown }
/** A service call throws its refusal; an action returns it. One shape for both. */
async function settle(promise: Promise<unknown>): Promise<Settled> {
  try {
    const value = await promise
    const result = value as { success?: boolean; error?: string }
    return { ok: result?.success !== false, error: result?.error ?? '', value }
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error), value: null }
  }
}

test('closing missing units at the same time as other writes', SKIP, async (t) => {
  const { loadEnv } = await import('./po-landed-fixtures')
  loadEnv()
  const f = await shortClosingFixtures()
  const { db } = f
  t.after(async () => { await f.cleanup() })

  /** Until `n` backends wait for a lock. */
  async function waiting(n: number) {
    for (let i = 0; i < 400; i++) {
      const rows = await db.$queryRaw<Array<{ n: bigint }>>`SELECT count(*) AS n FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'`
      if (Number(rows[0]!.n) >= n) return
      await new Promise((r) => setTimeout(r, 25))
    }
    assert.fail(`never saw ${n} waiting backends`)
  }
  /** Starts `first`, then `second`, both behind the order's row lock, and lets them through in that order. */
  async function race(po: ShortOrder, first: () => Promise<unknown>, second: () => Promise<unknown>): Promise<[Settled, Settled]> {
    let release: () => void = () => {}
    const held = new Promise<void>((resolve) => { release = resolve })
    let locked: () => void = () => {}
    const taken = new Promise<void>((resolve) => { locked = resolve })
    const holder = db.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM purchase_orders WHERE id = ${po.id} FOR UPDATE`
      locked()
      await held
    }, { timeout: 30_000 })
    await taken
    let a: Promise<Settled> | undefined
    let b: Promise<Settled> | undefined
    try {
      a = settle(first())
      await waiting(1)
      b = settle(second())
      await waiting(2)
    } finally {
      release()
      await holder
    }
    return [await a!, await b!]
  }

  /** The line against its live closings, the pieces against the billed units, stock against the layers. */
  async function consistent(po: ShortOrder) {
    const closings = await db.purchaseOrderLineShortClosing.findMany({ where: { poLineId: po.lineId, undoneAt: null }, include: { bills: true } })
    const line = await f.lineFacts(po)
    assert.equal(line.closed, closings.reduce((sum, c) => sum + Number(c.qty), 0), 'qtyClosedShort against the closings')
    assert.equal(line.closedBilled, closings.reduce((sum, c) => sum + Number(c.billedQty), 0), 'qtyClosedBilled against the closings')
    for (const c of closings) assert.equal(c.bills.reduce((sum, b) => sum + Number(b.qty), 0), Number(c.billedQty), 'pieces against the closing')
    const billed = Number((await db.purchaseInvoiceLine.aggregate({ where: { poLineId: po.lineId }, _sum: { qtyBilled: true } }))._sum.qtyBilled ?? 0)
    assert.ok(billed <= 10 - (line.closed - line.closedBilled) + 0.0001, `billed ${billed} above the cap`)
    if (line.closedBilled > 0) assert.equal(billed, 10 - (line.closed - line.closedBilled), 'a closed billed unit means the line is billed to its cap')
    assert.ok(line.received + line.closed <= 10.0001, `received ${line.received} + closed ${line.closed}`)
  }
  async function seed(options: { billed?: number; received?: number } = {}) {
    const po = await f.mkOrder()
    await f.receive(po, options.received ?? 8)
    if (options.billed) await f.bill(po, options.billed)
    return po
  }
  const closeRun = async (po: ShortOrder, qty = 2, requestId = randomUUID(), resolution: 'WRITTEN_OFF' | 'SUPPLIER_REFUND' = 'WRITTEN_OFF') => {
    const input = await f.closeInput(po, { qty, requestId, resolution })
    return () => f.service.closePoLineShort(input)
  }

  await t.test('two closings of the same units: one closes them', async () => {
    const po = await seed({ billed: 10 })
    const [a, b] = await race(po, await closeRun(po), await closeRun(po))
    assert.deepEqual([a.ok, b.ok], [true, false], `${a.error} / ${b.error}`)
    assert.match(b.error, /Only 0 are still missing|part received/)
    assert.equal((await f.journals(po)).length, 1)
    assert.deepEqual([await f.sit(po), await f.grir(po)], [0, 0])
    await consistent(po)
  })

  await t.test('the same request twice at once closes once and both get the answer', async () => {
    const po = await seed({ billed: 10 })
    const requestId = randomUUID()
    const [a, b] = await race(po, await closeRun(po, 1, requestId), await closeRun(po, 1, requestId))
    assert.deepEqual([a.ok, b.ok], [true, true], `${a.error} / ${b.error}`)
    assert.equal((b.value as { replayed: boolean }).replayed, true)
    assert.equal((await f.lineFacts(po)).closed, 1)
    assert.equal((await f.journals(po)).length, 1)
    await consistent(po)
  })

  for (const order of ['closing', 'other'] as const) {
    await t.test(`closing against a receipt of the same units, ${order} first: one of them wins`, async () => {
      const po = await seed({ billed: 10 })
      const close = await closeRun(po)
      const receipt = () => f.tryReceive(po, 2)
      const [a, b] = order === 'closing' ? await race(po, close, receipt) : await race(po, receipt, close)
      assert.deepEqual([a.ok, b.ok], [true, false], `${a.error} / ${b.error}`)
      assert.deepEqual([await f.sit(po), await f.grir(po)], [0, 0])
      await consistent(po)
    })

    await t.test(`closing against a bill, ${order} first`, async () => {
      const po = await seed()
      const close = await closeRun(po)
      const bill = () => f.tryBill(po, 10)
      const [a, b] = order === 'closing' ? await race(po, close, bill) : await race(po, bill, close)
      // Closing first: the units were not billed, so they can no longer be. Bill first: the closing settles them.
      assert.deepEqual([a.ok, b.ok], order === 'closing' ? [true, false] : [true, true], `${a.error} / ${b.error}`)
      assert.equal((await f.lineFacts(po)).closedBilled, order === 'closing' ? 0 : 2)
      await consistent(po)
    })

    await t.test(`closing against an edit of the bill, ${order} first`, async () => {
      const po = await seed({ billed: 10 })
      const invoice = await db.purchaseInvoice.findFirstOrThrow({ where: { poId: po.id }, include: { lines: true } })
      const close = await closeRun(po)
      const edit = () => f.orders.updateInvoice(invoice.id, { invoiceDate: new Date().toISOString().slice(0, 10), lines: [{ id: invoice.lines[0]!.id, qtyBilled: 8 }] })
      const [a, b] = order === 'closing' ? await race(po, close, edit) : await race(po, edit, close)
      if (order === 'closing') {
        assert.deepEqual([a.ok, b.ok], [true, false], `${a.error} / ${b.error}`)
        assert.match(b.error, /Undo the closed missing units/)
      } else {
        assert.deepEqual([a.ok, b.ok], [true, true], `${a.error} / ${b.error}`)
        assert.equal((await f.lineFacts(po)).closedBilled, 0, 'the closing saw the lowered bill')
      }
      await consistent(po)
    })

    await t.test(`closing against closing the whole order, ${order} first`, async () => {
      const po = await seed({ billed: 10 })
      const close = await closeRun(po)
      const whole = () => f.orders.advancePoStatus(po.id, 'CLOSED')
      const [a, b] = order === 'closing' ? await race(po, close, whole) : await race(po, whole, close)
      // A closing that fills the line leaves the order RECEIVED, which can still be closed; a closed order takes no closing.
      assert.deepEqual([a.ok, b.ok], order === 'closing' ? [true, true] : [true, false], `${a.error} / ${b.error}`)
      await consistent(po)
    })

    await t.test(`undo against posting the supplier's credit, ${order === 'closing' ? 'undo' : 'post'} first`, async () => {
      const po = await seed({ billed: 10 })
      const closed = await f.close(po, { qty: 2, resolution: 'SUPPLIER_REFUND' })
      const noteId = closed.creditNotes[0]!.id
      const undo = () => f.undo(closed.closingId)
      const post = () => f.orders.postSupplierCreditNote(noteId)
      const [a, b] = order === 'closing' ? await race(po, undo, post) : await race(po, post, undo)
      assert.deepEqual([a.ok, b.ok], [true, false], `${a.error} / ${b.error}`)
      const note = await db.supplierCreditNote.findUnique({ where: { id: noteId } })
      if (order === 'closing') assert.equal(note, null)
      else {
        assert.equal(note!.status, 'POSTED')
        assert.match(b.error, /already posted/)
        assert.deepEqual([await f.sit(po), await f.grir(po)], [0, 0])
      }
      await consistent(po)
    })
  }

  await t.test('two undos at once: one reverses, one journal', async () => {
    const po = await seed({ billed: 10 })
    const closed = await f.close(po, { qty: 2 })
    const [a, b] = await race(po, () => f.undo(closed.closingId), () => f.undo(closed.closingId))
    assert.deepEqual([a.ok, b.ok], [true, false], `${a.error} / ${b.error}`)
    assert.equal((await f.journals(po)).length, 2)
    assert.deepEqual([await f.sit(po), await f.grir(po)], [20, -20])
    await consistent(po)
  })

  await t.test('closing against a freight order being billed: both commit, no deadlock, the freight is on what arrived', async () => {
    for (let round = 0; round < 4; round++) {
      const po = await seed()
      const freightId = await f.freight(po, 20, false)
      const cost = await db.freightCostLine.findFirstOrThrow({ where: { poId: freightId } })
      const billFreight = () => f.orders.createInvoice(freightId, { invoiceDate: new Date().toISOString().slice(0, 10), invoiceNumber: `F-${randomUUID().slice(0, 8)}`, lines: [{ kind: 'cost', costLineId: cost.id, description: 'freight', amountForeign: 20 }] })
      const close = await closeRun(po)
      const [a, b] = await Promise.all(round % 2 ? [settle(close()), settle(billFreight())] : [settle(billFreight()), settle(close())])
      assert.deepEqual([a!.ok, b!.ok], [true, true], `${a!.error} / ${b!.error}`)
      assert.equal(await f.layerValue(po), 100)
      await consistent(po)
    }
  })

  await t.test('closing or undoing against a freight order created and billed at that moment: no deadlock', async () => {
    for (let round = 0; round < 30; round++) {
      const po = await seed({ billed: 10 })
      const undoing = round % 3 === 2
      const closed = undoing ? await f.close(po, { qty: 2 }) : null
      const close = undoing ? () => f.undo(closed!.closingId) : await closeRun(po)
      const late = async () => { await new Promise((r) => setTimeout(r, (round % 5) * 4)); return close() }
      const [a, b] = await Promise.all([settle(late()), settle(f.freight(po, 20))])
      assert.deepEqual([a.ok, b.ok], [true, true], `round ${round}: ${a.error} / ${b.error}`)
      await consistent(po)
    }
  })
})
