import './scratch-database-setup' // FIRST: refuses to load unless the scratch DB was verified
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test from 'node:test'

import { shortClosingFixtures, type ShortOrder } from '../helpers/po-short-closing-fixtures'

/**
 * LINKING A SUPPLIER CREDIT ENTERED BY HAND TO CLOSED UNITS, AT THE SAME TIME AS ANOTHER WRITE, on real Postgres with the real locks. As
 * in po-line-short-closing: each race holds the order's row until both writers wait. GATED on RUN_DB_CONCURRENCY_TESTS.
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

test('linking supplier credits at the same time as other writes', SKIP, async (t) => {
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

  const link = await import('@/lib/domain/purchasing/po-line-short-closing')
  t.after(async () => { await db.poShortCreditRequest.deleteMany({ where: { createdById: f.userId } }) })

  /** 10 billed, 8 arrived. */
  async function billed() {
    const po = await f.mkOrder()
    await f.receive(po, 8)
    const billId = await f.bill(po, 10)
    return { po, billId }
  }
  const pieceOf = (po: ShortOrder) => db.purchaseOrderLineShortClosingBill.findFirstOrThrow({ where: { closing: { poLineId: po.lineId, undoneAt: null } } })
  const enter = async (po: ShortOrder, billId: string) => {
    const result = await f.orders.recordSupplierFreightCreditNote({ poId: po.id, purchaseInvoiceId: billId, amountForeign: 20, creditNoteNumber: `CN-${randomUUID().slice(0, 8)}`, notForClosedUnits: true })
    assert.equal(result.success, true, result.error)
    return result.id!
  }
  const linkRun = (po: ShortOrder, billId: string, pieceId: string, noteId: string | null) => () =>
    link.linkOrDraftShortCredit({ requestId: randomUUID(), poId: po.id, billId, pieceIds: [pieceId], creditNoteId: noteId, userId: f.userId })

  /** A linked piece's note exists and its amount is the units'; a posted linked note has its GR/IR row exactly once, and no other has one. */
  async function linkedRight(po: ShortOrder) {
    const pieces = await db.purchaseOrderLineShortClosingBill.findMany({ where: { closing: { poLineId: po.lineId, undoneAt: null } }, include: { creditNote: true } })
    for (const piece of pieces) if (piece.creditNote) assert.equal(Number(piece.creditNote.amountForeign), 20)
    const rows = (await f.grirRows(po)).filter((row) => row.idempotencyKey.startsWith('grir:short-refund:'))
    assert.equal(rows.length, pieces.filter((p) => p.creditNote?.status === 'POSTED').length, 'GR/IR rows of posted linked notes')
    return pieces
  }

  await t.test('two people link the same piece: one wins, the other is told', async () => {
    for (const second of ['entered', 'draft'] as const) {
      const { po, billId } = await billed()
      const notes = [await enter(po, billId), await enter(po, billId)]
      await f.close(po, { qty: 2, resolution: 'SUPPLIER_REFUND' })
      const piece = await pieceOf(po)
      const [a, b] = await race(po, linkRun(po, billId, piece.id, notes[0]!), linkRun(po, billId, piece.id, second === 'entered' ? notes[1]! : null))
      assert.equal(a.ok, true, a.error)
      assert.equal(b.ok, false)
      assert.match(b.error, /already (have|there)/)
      assert.equal((await linkedRight(po))[0]!.creditNoteId, notes[0])
    }
  })

  await t.test('record with ticked units against the same record: the second is refused and leaves no note', async () => {
    const { po, billId } = await billed()
    await f.close(po, { qty: 2, resolution: 'SUPPLIER_REFUND' })
    const piece = await pieceOf(po)
    const record = () => f.orders.recordSupplierFreightCreditNote({ poId: po.id, purchaseInvoiceId: billId, amountForeign: 20, pieceIds: [piece.id], requestId: randomUUID() })
    const [a, b] = await race(po, record, record)
    assert.deepEqual([a.ok, b.ok], [true, false], `${a.error} | ${b.error}`)
    assert.equal(await db.supplierCreditNote.count({ where: { poId: po.id } }), 1)
    await linkedRight(po)
  })

  await t.test('the same request twice at once records once', async () => {
    const { po, billId } = await billed()
    await f.close(po, { qty: 2, resolution: 'SUPPLIER_REFUND' })
    const piece = await pieceOf(po)
    const requestId = randomUUID()
    const record = () => f.orders.recordSupplierFreightCreditNote({ poId: po.id, purchaseInvoiceId: billId, amountForeign: 20, pieceIds: [piece.id], requestId, creditNoteNumber: 'CN-TWICE' })
    const [a, b] = await Promise.all([settle(record()), settle(record())])
    assert.deepEqual([a.ok, b.ok], [true, true], `${a.error} | ${b.error}`)
    assert.equal(await db.supplierCreditNote.count({ where: { poId: po.id } }), 1)
  })

  await t.test('link against undo, both orders', async () => {
    for (const linkFirst of [true, false]) {
      const { po, billId } = await billed()
      const noteId = await enter(po, billId)
      const closed = await f.close(po, { qty: 2, resolution: 'SUPPLIER_REFUND' })
      const piece = await pieceOf(po)
      const linking = linkRun(po, billId, piece.id, noteId)
      const undoing = () => f.undo(closed.closingId)
      const [a, b] = await race(po, linkFirst ? linking : undoing, linkFirst ? undoing : linking)
      assert.equal(a.ok, true, a.error)
      assert.equal(b.ok, linkFirst, b.error)
      if (!linkFirst) assert.match(b.error, /has been undone|not on this purchase order/)
      const note = await db.supplierCreditNote.findUniqueOrThrow({ where: { id: noteId }, include: { shortClosingBills: { include: { closing: true } } } })
      assert.ok(note.shortClosingBills.every((p) => p.closing.undoneAt !== null), 'the kept note is linked to nothing live')
      await linkedRight(po)
    }
  })

  await t.test('link against posting the note, both orders: GR/IR exactly once or the post is refused', async () => {
    for (const linkFirst of [true, false]) {
      const { po, billId } = await billed()
      const noteId = await enter(po, billId)
      await f.close(po, { qty: 2, resolution: 'SUPPLIER_REFUND' })
      const piece = await pieceOf(po)
      const linking = linkRun(po, billId, piece.id, noteId)
      const posting = () => f.orders.postSupplierCreditNote(noteId)
      const [a, b] = await race(po, linkFirst ? linking : posting, linkFirst ? posting : linking)
      assert.equal(a.ok, true, a.error)
      const note = await db.supplierCreditNote.findUniqueOrThrow({ where: { id: noteId } })
      const [linked] = await linkedRight(po)
      assert.equal(linked!.creditNoteId, noteId)
      // A post that read the note before the link is refused and can simply be done again.
      if (!b.ok) assert.equal(note.status, 'DRAFT', b.error)
      if (note.status === 'DRAFT') {
        const again = await f.orders.postSupplierCreditNote(noteId)
        assert.equal(again.success, true, again.error)
        await linkedRight(po)
      }
      assert.deepEqual([await f.sit(po), await f.grir(po)], [0, 0])
    }
  })

  await t.test('link against posting the draft it replaces: never both', async () => {
    for (const linkFirst of [true, false]) {
      const { po, billId } = await billed()
      const noteId = await enter(po, billId)
      const closed = await f.close(po, { qty: 2, resolution: 'SUPPLIER_REFUND' })
      const piece = await pieceOf(po)
      const linking = linkRun(po, billId, piece.id, noteId)
      const posting = () => f.orders.postSupplierCreditNote(closed.creditNotes[0]!.id)
      const [a, b] = await race(po, linkFirst ? linking : posting, linkFirst ? posting : linking)
      assert.equal(a.ok, true, a.error)
      assert.equal(b.ok, false, 'the second of the two is refused')
      await linkedRight(po)
    }
  })
})
