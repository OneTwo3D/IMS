import assert from 'node:assert/strict'
import test from 'node:test'

import { shortClosingFixtures, round, type ShortOrder } from '../helpers/po-short-closing-fixtures.ts'

/**
 * RANDOM HISTORIES of one order line: receive, bill, return (credit or replacement), close, undo, post credit notes, and enter, link,
 * discard or draft a supplier credit for closed units, in any order,
 * with or without per-event FX rates (at one constant rate) and a prepaid supplier. After EVERY step the database is compared with a
 * model that knows only quantities and the goods unit value; the module under test is never asked. SHORT_RANDOM_RUNS sets the number
 * of histories, SHORT_RANDOM_SEED the first seed; a failure prints its seed and its steps. GATED on RUN_DB_RETENTION_TESTS.
 */
const skip = process.env.RUN_DB_RETENTION_TESTS !== '1'
const RUNS = Number(process.env.SHORT_RANDOM_RUNS ?? 80)
const FIRST_SEED = Number(process.env.SHORT_RANDOM_SEED ?? 1)

function random(seed: number) {
  let a = seed >>> 0
  const next = () => {
    a = (a + 0x6D2B79F5) >>> 0
    let t = Math.imul(a ^ (a >>> 15), 1 | a)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
  return { next, int: (min: number, max: number) => min + Math.floor(next() * (max - min + 1)) }
}

test('random histories of closing missing units', { skip }, async (t) => {
  const f = await shortClosingFixtures()
  const { db } = f
  t.after(async () => { await db.poShortCreditRequest.deleteMany({ where: { createdById: f.userId } }); await f.cleanup() })
  const service = await import('@/lib/domain/purchasing/po-line-short-closing')
  const currency = await f.mkCurrency(1.25)
  const tally: Record<string, number> = {}

  for (let seed = FIRST_SEED; seed < FIRST_SEED + RUNS; seed++) {
    const r = random(seed)
    const perEvent = r.next() < 0.3
    const prepaid = r.next() < 0.6
    if (perEvent) f.fxSettings.setPurchaseEventFxStepsCompleteForTests(true)
    await f.setSetting('purchase_event_fx_rates_enabled', perEvent ? 'true' : 'false')
    // The value of one unit in base: 10.00, or 10.00 foreign at 1.25.
    const unit = perEvent ? 8 : 10
    const po: ShortOrder = await f.mkOrder({ prepaid, ...(perEvent ? { currency, rate: 1.25 } : {}) })
    const steps: string[] = []

    const model = { billed: 0, receipts: 0, returns: 0, awaiting: 0 }
    const liveClosings = () => db.purchaseOrderLineShortClosing.findMany({ where: { poLineId: po.lineId, undoneAt: null }, orderBy: { seq: 'asc' } })

    async function check() {
      const context = `seed ${seed} (perEvent ${perEvent}, prepaid ${prepaid}): ${steps.join(', ')}`
      const closings = await liveClosings()
      const notes = await db.supplierCreditNote.findMany({ where: { poId: po.id }, include: { shortClosingBills: { where: { closing: { undoneAt: null } } } } })
      const line = await f.lineFacts(po)
      const closed = closings.reduce((sum, c) => sum + Number(c.qty), 0)
      const closedBilled = closings.reduce((sum, c) => sum + Number(c.billedQty), 0)
      assert.deepEqual([line.closed, line.closedBilled], [closed, closedBilled], `line against live closings; ${context}`)
      if (closedBilled > 0) assert.equal(model.billed, 10 - (closed - closedBilled), `a closed billed unit means billed to the cap; ${context}`)
      // A linked note is worth exactly the units of its pieces.
      for (const note of notes.filter((n) => n.shortClosingBills.length > 0)) {
        assert.equal(Number(note.amountForeign), note.shortClosingBills.reduce((sum, p) => sum + Number(p.qty), 0) * 10, `linked note amount; ${context}`)
      }
      // Money: each unit of a note is `unit` in base (the only price in these histories). A posted note clears transit; it clears GR/IR
      // when it says which units it is for (a return's, or linked to closed units).
      const postedUnits = notes.filter((n) => n.status === 'POSTED').reduce((sum, n) => sum + Number(n.amountForeign) / 10, 0)
      const grirPosted = notes.filter((n) => n.status === 'POSTED' && (n.isReturnGenerated || n.shortClosingBills.length > 0)).reduce((sum, n) => sum + Number(n.amountForeign) / 10, 0)
      assert.equal(grirPosted, postedUnits, `every posted note says what it is for; ${context}`)
      const writtenOff = closings.filter((c) => c.resolution === 'WRITTEN_OFF').reduce((sum, c) => sum + Number(c.billedQty), 0)
      const grirUnits = model.receipts - model.returns - model.billed + grirPosted + writtenOff
      assert.equal(await f.grir(po), round(grirUnits * unit), `GR/IR; ${context}`)
      const sitUnits = model.billed - model.receipts + model.returns - postedUnits - writtenOff
      assert.ok(Math.abs(await f.sit(po) - sitUnits * unit) < 0.001, `SIT ${await f.sit(po)} against ${sitUnits * unit}; ${context}`)
      const level = await db.stockLevel.findMany({ where: { productId: po.productId } })
      const onHand = level.reduce((sum, l) => sum + Number(l.quantity), 0)
      assert.equal(onHand, model.receipts - model.returns, `stock; ${context}`)
      assert.equal(await f.layerValue(po), round(onHand * unit), `stock value against layers; ${context}`)
    }

    async function step(name: string, run: () => Promise<unknown>, apply: (value: unknown) => void) {
      try {
        const value = await run() as { success?: boolean; error?: string }
        if (value?.success === false) return false
        apply(value)
        steps.push(name)
        tally[name.split(' ')[0]!] = (tally[name.split(' ')[0]!] ?? 0) + 1
        return true
      } catch (error) {
        // A refusal of the service is an answer; anything else is a fault.
        if ((error as Error).name !== 'PoShortClosingRefusal') throw new Error(`seed ${seed}, ${steps.join(', ')}, then ${name}: ${(error as Error).stack}`)
        return false
      }
    }

    const receive = (qty: number) => step(`receive ${qty}`, () => f.tryReceive(po, qty), () => {
      model.receipts += qty
      model.awaiting = Math.max(0, model.awaiting - Math.max(0, qty - Math.max(0, 10 - (model.receipts - qty - (model.returns - model.awaiting)))))
    })
    const bill = (qty: number) => step(`bill ${qty}`, () => f.tryBill(po, qty), () => { model.billed += qty })
    const close = async (qty: number, resolution: 'SUPPLIER_REFUND' | 'WRITTEN_OFF') => {
      const before = await f.lineFacts(po)
      const expectedBilled = Math.max(0, Math.min(qty, model.billed - before.closedBilled - (10 - before.closed - qty)))
      return step(`close ${qty} ${resolution === 'WRITTEN_OFF' ? 'off' : 'refund'}`, () => f.close(po, { qty, resolution }), (value) => {
        assert.equal((value as { billedQty: number }).billedQty, expectedBilled, `unbilled units go first; seed ${seed}: ${steps.join(', ')}`)
      })
    }
    /** A draft a person entered that nothing links any more is thrown away, so every posted note is for something in the model. */
    const dropLoose = async () => {
      const loose = await db.supplierCreditNote.findMany({ where: { poId: po.id, status: 'DRAFT', isReturnGenerated: false, shortClosingBills: { none: { closing: { undoneAt: null } } } }, select: { id: true } })
      for (const note of loose) assert.equal((await f.orders.discardSupplierCreditNote(po.id, note.id)).success, true)
    }
    const undo = async () => {
      const closings = await liveClosings()
      if (closings.length === 0) return false
      const pick = r.next() < 0.8 ? closings.at(-1)! : closings[r.int(0, closings.length - 1)]!
      const done = await step('undo', () => f.undo(pick.id), () => {})
      await dropLoose()
      return done
    }
    const piecesWhere = (where: object) => db.purchaseOrderLineShortClosingBill.findMany({
      where: { closing: { poLineId: po.lineId, undoneAt: null, resolution: 'SUPPLIER_REFUND' }, ...where }, orderBy: { id: 'asc' },
    })
    /** Enter a credit note for one or two waiting pieces of one bill, ticking them. */
    const enter = async () => {
      const waiting = await piecesWhere({ OR: [{ creditNoteId: null }, { creditNoteByHand: false, creditNote: { status: 'DRAFT' } }] })
      if (waiting.length === 0) return false
      const first = waiting[r.int(0, waiting.length - 1)]!
      const ticked = waiting.filter((p) => p.purchaseInvoiceId === first.purchaseInvoiceId).slice(0, r.int(1, 2))
      const amount = ticked.reduce((sum, p) => sum + Number(p.qty), 0) * 10
      return step('enter', () => f.orders.recordSupplierFreightCreditNote({
        poId: po.id, purchaseInvoiceId: first.purchaseInvoiceId!, amountForeign: amount, pieceIds: ticked.map((p) => p.id), requestId: `${po.id}-enter-${steps.length}-${r.int(0, 1e9)}`,
      }), () => {})
    }
    /** A note a person entered without ticking anything, sometimes posted first, then linked to a waiting piece. */
    const linkLater = async () => {
      const waiting = await piecesWhere({ OR: [{ creditNoteId: null }, { creditNoteByHand: false, creditNote: { status: 'DRAFT' } }] })
      if (waiting.length === 0) return false
      const piece = waiting[r.int(0, waiting.length - 1)]!
      const postFirst = r.next() < 0.5
      const done = await step(postFirst ? 'linkposted' : 'link', async () => {
        const note = await f.orders.recordSupplierFreightCreditNote({ poId: po.id, purchaseInvoiceId: piece.purchaseInvoiceId!, amountForeign: Number(piece.qty) * 10, notForClosedUnits: true })
        if (!note.success) return note
        if (postFirst) {
          const posted = await f.orders.postSupplierCreditNote(note.id!)
          if (!posted.success) return posted
        }
        return service.linkOrDraftShortCredit({ requestId: `${note.id}-link`, poId: po.id, billId: piece.purchaseInvoiceId!, pieceIds: [piece.id], creditNoteId: note.id!, userId: f.userId })
      }, () => {})
      await dropLoose()
      return done
    }
    /** Discard the entered note of a piece: its units wait again. */
    const discard = async () => {
      const linked = await piecesWhere({ creditNoteByHand: true, creditNote: { status: 'DRAFT' } })
      if (linked.length === 0) return false
      return step('discard', () => f.orders.discardSupplierCreditNote(po.id, linked[r.int(0, linked.length - 1)]!.creditNoteId!), () => {})
    }
    const redraft = async () => {
      const bare = await piecesWhere({ creditNoteId: null })
      if (bare.length === 0) return false
      const piece = bare[r.int(0, bare.length - 1)]!
      return step('redraft', () => service.linkOrDraftShortCredit({
        requestId: `${po.id}-draft-${steps.length}-${r.int(0, 1e9)}`, poId: po.id, billId: piece.purchaseInvoiceId!, pieceIds: [piece.id], creditNoteId: null, userId: f.userId,
      }), () => {})
    }
    const post = async () => {
      const drafts = await f.drafts(po)
      if (drafts.length === 0) return false
      const pick = drafts[r.int(0, drafts.length - 1)]!
      return step('post', () => f.orders.postSupplierCreditNote(pick.id), () => {})
    }
    const giveBack = (qty: number, outcome: 'CREDIT' | 'REPLACEMENT') => step(
      `return ${qty} ${outcome.toLowerCase()}`,
      () => f.orders.returnPurchaseOrder(po.id, [{ poLineId: po.lineId, qtyReturned: qty, warehouseId: f.warehouseId }], 'faulty', undefined, `${seed}-${steps.length}-${po.id}`, outcome),
      () => { model.returns += qty; if (outcome === 'REPLACEMENT') model.awaiting += qty },
    )

    await receive(r.int(3, 8))
    await check()
    // Half the histories start billed to the cap with a unit closed for a refund, so there is something to enter credit notes for.
    if (r.next() < 0.5 && await bill(10)) {
      await check()
      await close(1, 'SUPPLIER_REFUND')
      await check()
    }
    const length = r.int(5, 14)
    for (let i = 0; i < length; i++) {
      const choice = r.next()
      if (choice < 0.13) await receive(r.int(1, 3))
      else if (choice < 0.30) await bill(r.int(1, 10 - model.billed > 0 ? 10 - model.billed : 1))
      else if (choice < 0.48) await close(r.int(1, 3), r.next() < 0.7 ? 'SUPPLIER_REFUND' : 'WRITTEN_OFF')
      else if (choice < 0.57) await undo()
      else if (choice < 0.66) await post()
      else if (choice < 0.74) await enter()
      else if (choice < 0.82) await linkLater()
      else if (choice < 0.87) {
        // Usually drafted again at once, or the units would rarely be seen waiting with no note.
        if (await discard() && r.next() < 0.7) { await check(); await redraft() }
      }
      else if (choice < 0.91) await redraft()
      else await giveBack(r.int(1, 2), r.next() < 0.7 ? 'CREDIT' : 'REPLACEMENT')
      await check()
    }

    // To the end: receive what can be received, bill to the cap, post what was drafted.
    for (let qty = 10; qty >= 1; qty--) if (await receive(qty)) await check()
    for (let qty = 10; qty >= 1; qty--) if (await bill(qty)) await check()
    for (let i = (await piecesWhere({ creditNoteId: null })).length; i > 0; i--) await redraft()
    for (let i = (await f.drafts(po)).length; i > 0; i--) await post()
    await check()
    const returned = steps.some((s) => s.startsWith('return') && s.endsWith('credit'))
    const line = await f.lineFacts(po)
    const settledToCap = model.billed === 10 - (line.closed - line.closedBilled) && model.receipts - (model.returns - model.awaiting) + line.closed >= 10
    // With no return for credit and everything received and billed, nothing is left on either ledger.
    if (!returned && settledToCap && model.awaiting === 0 && (await f.drafts(po)).length === 0 && (await piecesWhere({ creditNoteId: null })).length === 0) {
      tally.settled = (tally.settled ?? 0) + 1
      assert.deepEqual([await f.grir(po), round(await f.sit(po))], [0, 0], `seed ${seed} at the end: ${steps.join(', ')}`)
    }
    await f.setSetting('purchase_event_fx_rates_enabled', 'false')
  }
  t.diagnostic(`steps that took effect: ${JSON.stringify(tally)}`)
  if (RUNS >= 80) for (const kind of ['receive', 'bill', 'close', 'undo', 'post', 'return', 'enter', 'link', 'linkposted', 'discard', 'redraft', 'settled']) assert.ok((tally[kind] ?? 0) > 0, `the histories never did: ${kind}`)
})
