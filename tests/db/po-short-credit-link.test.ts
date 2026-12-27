/* eslint-disable @typescript-eslint/no-explicit-any -- action results and rows are asserted key by key */
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test from 'node:test'

import { near, shortClosingFixtures, type ShortOrder } from '../helpers/po-short-closing-fixtures.ts'

/**
 * SUPPLIER CREDIT NOTES ENTERED BY HAND, LINKED TO CLOSED MISSING UNITS, against a real database. The common case: 10 ordered at 10.00,
 * all billed, 8 arrive, 2 are closed as supplier refund (value 20.00, an IMS draft waits). GATED on RUN_DB_RETENTION_TESTS.
 */
const skip = process.env.RUN_DB_RETENTION_TESTS !== '1'

test('supplier credits entered by hand for closed missing units', { skip }, async (t) => {
  const f = await shortClosingFixtures()
  const { db } = f
  t.after(async () => { f.actAs('ADMIN'); await db.poShortCreditRequest.deleteMany({ where: { createdById: f.userId } }); await f.cleanup() })
  const actions = await import('../../app/actions/po-short-closing.ts')
  const { planGrirOpeningBalance } = await import('@/lib/domain/accounting/grir-opening-balance')

  async function billed(options: { lines?: Array<{ qty: number; unit: number }>; received?: number } = {}) {
    const po = await f.mkOrder(options.lines ? { lines: options.lines } : {})
    for (const line of po.lines) await f.receive(po, options.received ?? 8, line.lineId)
    const result = await f.orders.createInvoice(po.id, {
      invoiceDate: new Date().toISOString().slice(0, 10), invoiceNumber: `INV-${randomUUID().slice(0, 8)}`,
      lines: po.lines.map((line) => ({ kind: 'product' as const, poLineId: line.lineId, qtyBilled: 10, unitCostForeign: line.unit })),
    })
    assert.equal(result.success, true, result.error)
    const billId = (await db.purchaseInvoice.findFirstOrThrow({ where: { poId: po.id } })).id
    return { po, billId }
  }
  const refund = (po: ShortOrder, qty = 2, lineId = po.lineId) => f.close(po, { qty, resolution: 'SUPPLIER_REFUND', lineId })
  const piecesOf = (po: ShortOrder) => db.purchaseOrderLineShortClosingBill.findMany({
    where: { closing: { poLine: { poId: po.id }, undoneAt: null } }, orderBy: { closing: { seq: 'asc' } },
    select: { id: true, creditNoteId: true, creditNoteByHand: true, purchaseInvoiceId: true, closingId: true },
  })
  const notesOf = (po: ShortOrder) => db.supplierCreditNote.findMany({ where: { poId: po.id }, orderBy: { createdAt: 'asc' } })
  const record = (po: ShortOrder, billId: string, amountForeign: number, over: Record<string, unknown> = {}) =>
    f.orders.recordSupplierFreightCreditNote({ poId: po.id, purchaseInvoiceId: billId, amountForeign, creditNoteNumber: `CN-${randomUUID().slice(0, 8)}`, requestId: randomUUID(), ...over })
  /** A note a person entered that is linked to nothing. */
  const loose = async (po: ShortOrder, billId: string, amount: number) => {
    const result = await record(po, billId, amount, { notForClosedUnits: true })
    assert.equal(result.success, true, result.error)
    return result.id!
  }
  const link = (po: ShortOrder, billId: string, pieceIds: string[], creditNoteId: string | null, requestId = randomUUID()) =>
    actions.linkOrDraftPoShortCredit({ requestId, poId: po.id, billId, pieceIds, creditNoteId })
  const refundRows = async (po: ShortOrder) => (await f.grirRows(po)).filter((row) => row.idempotencyKey.startsWith('grir:short-refund'))
  const settled = async (po: ShortOrder) => {
    assert.deepEqual([await f.sit(po), await f.grir(po)], [0, 0])
    assert.deepEqual((await planGrirOpeningBalance(db)).rows.filter((row) => row.poId === po.id), [], 'no opening balance')
  }

  /** What the page sends back with a confirmation: the preview at this moment. */
  const shownFor = async (poLineId: string, resolution: 'SUPPLIER_REFUND' | 'WRITTEN_OFF' = 'SUPPLIER_REFUND') => {
    const previewed = await actions.previewPoShortClosing({ poLineId, qty: 2, resolution })
    assert.equal(previewed.success, true, JSON.stringify(previewed))
    return previewed.success ? previewed.preview.shown : assert.fail()
  }

  await t.test('ticked: the entered note replaces the draft, and posting it settles both ledgers', async () => {
    const { po, billId } = await billed()
    await refund(po)
    const [auto] = await notesOf(po)
    const [piece] = await piecesOf(po)
    const view = await actions.getPoShortClosingView(po.id)
    assert.deepEqual(view.waiting.map((w) => [w.id, w.billId, w.qty, w.gross, w.hasDraft]), [[piece!.id, billId, 2, 20, true]])
    const result = await record(po, billId, 20, { pieceIds: [piece!.id] })
    assert.equal(result.success, true, result.error)
    const notes = await notesOf(po)
    assert.deepEqual(notes.map((n) => [n.id, Number(n.amountForeign), n.status]), [[result.id, 20, 'DRAFT']])
    assert.notEqual(notes[0]!.id, auto!.id)
    assert.deepEqual((await piecesOf(po)).map((p) => [p.creditNoteId, p.creditNoteByHand]), [[result.id, true]])
    const order = await f.orders.getPurchaseOrder(po.id)
    assert.deepEqual(order?.supplierCreditNotes.map((n) => [n.isForClosedUnits, n.isDraftedByClosing]), [[true, false]])
    await f.post(result.id!)
    assert.equal((await refundRows(po)).length, 1, 'one piece, no price variance')
    await settled(po)
  })

  await t.test('the amount may differ by 0.05 and no more, on both sides', async () => {
    for (const [amount, ok] of [[20.05, true], [19.95, true], [20.06, false], [19.94, false]] as const) {
      // A bill line of 11 leaves room above the two closed units.
      const { po, billId } = await billed()
      await refund(po)
      const [piece] = await piecesOf(po)
      const before = await notesOf(po)
      const result = await record(po, billId, amount, { pieceIds: [piece!.id] })
      assert.equal(result.success, ok, `${amount}: ${result.error}`)
      if (!ok) {
        assert.equal(result.error, `The supplier credited ${amount.toFixed(2)}, but these 2 units are 20.00. Undo the closing, then close part of the units as supplier refund and part as written off, or record this credit note for something else.`)
        assert.deepEqual((await notesOf(po)).map((n) => n.id), before.map((n) => n.id), 'the draft stays')
        assert.equal((await piecesOf(po))[0]!.creditNoteId, before[0]!.id)
      }
      // The same bounds when the note is already on the order.
      const other = await billed()
      const noteId = await loose(other.po, other.billId, amount)
      const closing = f.close(other.po, { qty: 2, resolution: 'SUPPLIER_REFUND' })
      await closing
      const [p] = await piecesOf(other.po)
      const linked = await link(other.po, other.billId, [p!.id], noteId)
      assert.equal(linked.success, ok, `${amount} linked: ${JSON.stringify(linked)}`)
    }
  })

  await t.test('nothing ticked while units wait needs "for something else"', async () => {
    const { po, billId } = await billed()
    await refund(po)
    const asked = await record(po, billId, 5)
    assert.deepEqual([asked.success, asked.needsConfirmation], [false, true])
    assert.equal((await notesOf(po)).length, 1)
    assert.equal((await record(po, billId, 5, { notForClosedUnits: true })).success, true)
  })

  await t.test('one note covers the units of two lines; an undo unlinks it from both and keeps it', async () => {
    const { po, billId } = await billed({ lines: [{ qty: 10, unit: 10 }, { qty: 10, unit: 5 }] })
    const first = await refund(po, 2, po.lines[0]!.lineId)
    const second = await refund(po, 2, po.lines[1]!.lineId)
    const pieces = await piecesOf(po)
    const result = await record(po, billId, 30, { pieceIds: pieces.map((p) => p.id) })
    assert.equal(result.success, true, result.error)
    assert.deepEqual((await piecesOf(po)).map((p) => p.creditNoteId), [result.id, result.id])
    await f.undo(second.closingId)
    assert.deepEqual((await notesOf(po)).map((n) => [n.id, Number(n.amountForeign), n.status]), [[result.id, 30, 'DRAFT']], 'the note is kept')
    assert.deepEqual((await piecesOf(po)).map((p) => [p.closingId, p.creditNoteId, p.creditNoteByHand]), [[first.closingId, null, false]])
    const view = await actions.getPoShortClosingView(po.id)
    assert.deepEqual(view.closings.map((c) => [c.waitingForNote, c.noteByHand]), [[true, false]])
  })

  await t.test('pieces of another bill or order, an undone closing, a written-off one and one with a posted note are refused', async () => {
    const { po, billId } = await billed()
    const closed = await refund(po, 1)
    const [piece] = await piecesOf(po)
    const other = await billed()
    await refund(other.po, 1)
    const [foreign] = await piecesOf(other.po)
    const messages = async (bill: string, pieceId: string) => (await record(po, bill, 10, { pieceIds: [pieceId] })).error ?? ''
    assert.match(await messages(billId, foreign!.id), /not on this purchase order/)
    // A second bill of the same order, for something else.
    const second = await db.purchaseInvoice.create({ data: { poId: po.id, invoiceNumber: `INV2-${randomUUID().slice(0, 6)}`, invoiceDate: new Date(), subtotalForeign: 100, subtotalBase: 100, totalForeign: 100, totalBase: 100, fxRateToBase: 1 } })
    assert.match(await messages(second.id, piece!.id), /on another bill/)
    await db.purchaseInvoice.delete({ where: { id: second.id } })

    const posted = await record(po, billId, 10, { pieceIds: [piece!.id] })
    await f.post(posted.id!)
    assert.match(await messages(billId, piece!.id), /already have a credit note/)

    await f.close(po, { qty: 1 })
    const writtenOff = (await piecesOf(po)).find((p) => p.id !== piece!.id)!
    assert.match(await messages(billId, writtenOff.id), /written off/)

    const undone = await billed()
    const c = await refund(undone.po, 1)
    const [gone] = await piecesOf(undone.po)
    await f.undo(c.closingId)
    assert.match((await record(undone.po, undone.billId, 10, { pieceIds: [gone!.id] })).error ?? '', /has been undone/)
    assert.equal(closed.billedQty, 1)
  })

  await t.test('the same request again records and links nothing more; the id with another figure is refused', async () => {
    const { po, billId } = await billed()
    await refund(po)
    const [piece] = await piecesOf(po)
    const request = { requestId: randomUUID(), pieceIds: [piece!.id], creditNoteNumber: 'CN-REPEAT' }
    const first = await record(po, billId, 20, request)
    const again = await record(po, billId, 20, request)
    assert.deepEqual([first.success, again.success, again.id], [true, true, first.id])
    assert.equal((await notesOf(po)).length, 1)
    assert.match((await record(po, billId, 20.01, request)).error ?? '', /already used for a different request/)
    // Without any ticked unit the id works the same way.
    // The entered note is still a draft, so another one is asked about first.
    const asked = await record(po, billId, 1, { requestId: randomUUID() })
    assert.deepEqual([asked.success, asked.needsConfirmation], [false, true], asked.error)
    const plain = { requestId: randomUUID(), creditNoteNumber: 'CN-PLAIN', notForClosedUnits: true }
    const [one, two] = [await record(po, billId, 1, plain), await record(po, billId, 1, plain)]
    assert.deepEqual([one.success, two.success, two.id], [true, true, one.id], one.error)
    assert.equal((await notesOf(po)).length, 2)
    assert.match((await record(po, billId, 20, { pieceIds: [piece!.id], requestId: undefined })).error ?? '', /request id is required/)
  })

  await t.test('discarding a linked entered note leaves the units waiting; IMS\'s own draft cannot be discarded', async () => {
    const { po, billId } = await billed()
    await refund(po)
    const [auto] = await notesOf(po)
    assert.match((await f.orders.discardSupplierCreditNote(po.id, auto!.id)).error ?? '', /Undo that closing instead/)
    const [piece] = await piecesOf(po)
    const hand = await record(po, billId, 20, { pieceIds: [piece!.id] })
    const discarded = await f.orders.discardSupplierCreditNote(po.id, hand.id!)
    assert.equal(discarded.success, true, discarded.error)
    assert.deepEqual((await piecesOf(po)).map((p) => p.creditNoteId), [null])
    const view = await actions.getPoShortClosingView(po.id)
    assert.deepEqual([view.closings[0]!.waitingForNote, view.waiting.map((w) => w.hasDraft)], [true, [false]])

    // Link or draft: draft it, once.
    const requestId = randomUUID()
    const drafted = await link(po, billId, [piece!.id], null, requestId)
    assert.equal(drafted.success, true, JSON.stringify(drafted))
    assert.equal((await link(po, billId, [piece!.id], null, requestId)).success, true)
    assert.deepEqual((await notesOf(po)).map((n) => Number(n.amountForeign)), [20])
    assert.deepEqual((await piecesOf(po)).map((p) => p.creditNoteByHand), [false])
    assert.match((await link(po, billId, [piece!.id], null) as any).error, /already there/)
  })

  await t.test('closing with a draft already on the order links it instead of drafting; undo keeps it', async () => {
    const { po, billId } = await billed()
    const noteId = await loose(po, billId, 20)
    const preview = await actions.previewPoShortClosing({ poLineId: po.lineId, qty: 2, resolution: 'SUPPLIER_REFUND' })
    assert.equal(preview.success, true, JSON.stringify(preview))
    if (preview.success) assert.deepEqual(preview.preview.linkable.map((b) => [b.gross, b.notes.map((n) => n.id)]), [[20, [noteId]]])
    const request = { requestId: randomUUID(), poLineId: po.lineId, qty: 2, expectedMissing: 2, resolution: 'SUPPLIER_REFUND' as const, linkCreditNoteIds: [noteId], shown: await shownFor(po.lineId) }
    const closed = await actions.closePoShortUnits(request)
    assert.equal(closed.success, true, JSON.stringify(closed))
    assert.deepEqual(closed.success ? closed.warnings : null, [], 'a linked note is not warned about')
    assert.deepEqual([(await notesOf(po)).length, (await piecesOf(po))[0]!.creditNoteId], [1, noteId])
    assert.equal((await actions.closePoShortUnits(request)).success, true)
    assert.match(((await actions.closePoShortUnits({ ...request, linkCreditNoteIds: [] })) as any).error, /already used/)
    const closing = await db.purchaseOrderLineShortClosing.findFirstOrThrow({ where: { poLine: { poId: po.id } } })
    await f.undo(closing.id)
    assert.deepEqual((await notesOf(po)).map((n) => [n.id, n.status]), [[noteId, 'DRAFT']])
  })

  await t.test('linking a note that is already posted writes GR/IR once, dated today, and clears no more transit', async () => {
    for (const how of ['while closing', 'afterwards'] as const) {
      const { po, billId } = await billed()
      const noteId = await loose(po, billId, 20)
      await f.post(noteId)
      const sit = await f.sit(po)
      const requestId = randomUUID()
      if (how === 'while closing') {
        const request = { requestId, poLineId: po.lineId, qty: 2, expectedMissing: 2, resolution: 'SUPPLIER_REFUND' as const, linkCreditNoteIds: [noteId], shown: await shownFor(po.lineId) }
        for (let i = 0; i < 2; i += 1) assert.equal((await actions.closePoShortUnits(request)).success, true)
      } else {
        await refund(po)
        const [piece] = await piecesOf(po)
        const [auto] = await notesOf(po).then((all) => all.filter((n) => n.id !== noteId))
        for (let i = 0; i < 2; i += 1) assert.equal((await link(po, billId, [piece!.id], noteId, requestId)).success, true)
        assert.equal(await db.supplierCreditNote.count({ where: { id: auto!.id } }), 0, 'the draft is deleted')
      }
      const rows = await refundRows(po)
      assert.equal(rows.length, 1, how)
      near(rows.reduce((sum, r) => sum + Number(r.baseDelta), 0), 20)
      assert.equal(await f.sit(po), sit)
      await settled(po)
      const closing = await db.purchaseOrderLineShortClosing.findFirstOrThrow({ where: { poLine: { poId: po.id } } })
      await assert.rejects(f.undo(closing.id), /already posted/)
    }
  })

  await t.test('a return note and a note of another order cannot be linked; the warning stops once linked', async () => {
    const { po, billId } = await billed()
    await refund(po)
    const [piece] = await piecesOf(po)
    const other = await billed()
    const otherNote = await loose(other.po, other.billId, 20)
    assert.match((await link(po, billId, [piece!.id], otherNote) as any).error, /not on this purchase order/)
    await f.giveBack(po, 1)
    const returned = (await notesOf(po)).find((n) => n.isReturnGenerated)!
    assert.match((await link(po, billId, [piece!.id], returned.id) as any).error, /supplier return/)
    const view = await actions.getPoShortClosingView(po.id)
    assert.ok(!view.notes.some((n) => n.id === returned.id))
  })

  await t.test('one note cannot be linked twice, nor to units of another bill', async () => {
    const { po, billId } = await billed()
    const noteId = await loose(po, billId, 10)
    await refund(po, 1)
    await refund(po, 1)
    const [first, second] = await piecesOf(po)
    assert.equal((await link(po, billId, [first!.id], noteId)).success, true)
    assert.match((await link(po, billId, [second!.id], noteId) as any).error, /already linked/)
    assert.deepEqual((await piecesOf(po)).map((p) => p.creditNoteId === noteId), [true, false])

    const other = await db.purchaseInvoice.create({ data: { poId: po.id, invoiceNumber: `INV2-${randomUUID().slice(0, 6)}`, invoiceDate: new Date(), subtotalForeign: 100, subtotalBase: 100, totalForeign: 100, totalBase: 100, fxRateToBase: 1 } })
    const elsewhere = await loose(po, other.id, 10)
    assert.match((await link(po, billId, [second!.id], elsewhere) as any).error, /another bill/)
    assert.equal((await piecesOf(po))[1]!.creditNoteId === elsewhere, false)
  })

  await t.test('a draft IMS made that is queued to accounting is not replaced', async () => {
    const { po, billId } = await billed()
    const noteId = await loose(po, billId, 20)
    await refund(po)
    const [piece] = await piecesOf(po)
    const auto = (await notesOf(po)).find((n) => n.id !== noteId)!
    const queued = await db.accountingSyncLog.create({ data: { type: 'PURCHASE_CREDIT_NOTE', referenceType: 'SupplierCreditNote', referenceId: auto.id } })
    try {
      assert.match((await link(po, billId, [piece!.id], noteId) as any).error, /queued to accounting/)
      assert.match((await record(po, billId, 20, { pieceIds: [piece!.id] })).error ?? '', /queued to accounting/)
      assert.equal(await db.supplierCreditNote.count({ where: { id: auto.id } }), 1)
      assert.equal((await piecesOf(po))[0]!.creditNoteId, auto.id)
    } finally {
      await db.accountingSyncLog.delete({ where: { id: queued.id } })
    }
  })

  await t.test('closing with chosen notes refuses two for one bill, a write-off, and a note that is not on the order', async () => {
    const { po, billId } = await billed()
    const notes = [await loose(po, billId, 20), await loose(po, billId, 20)]
    const request = async (resolution: 'SUPPLIER_REFUND' | 'WRITTEN_OFF', linkCreditNoteIds: string[], order = po) => actions.closePoShortUnits({
      requestId: randomUUID(), poLineId: order.lineId, qty: 2, expectedMissing: 2, resolution, linkCreditNoteIds, shown: await shownFor(order.lineId, resolution),
    }) as Promise<any>
    assert.equal((await request('SUPPLIER_REFUND', notes)).error, 'Choose one credit note for each bill.')
    assert.match((await request('WRITTEN_OFF', [notes[0]!])).error, /only be linked to units closed as a supplier refund/)
    assert.equal(await db.purchaseOrderLineShortClosing.count({ where: { poLine: { poId: po.id } } }), 0)

    const unbilled = await f.mkOrder()
    await f.receive(unbilled, 8)
    assert.match((await request('SUPPLIER_REFUND', [notes[0]!], unbilled)).error, /against another bill than these units/)
    assert.equal(await db.purchaseOrderLineShortClosing.count({ where: { poLine: { poId: unbilled.id } } }), 0)
  })

  await t.test('a request id belongs to one thing: other figures, another kind of write, and a draft with no room', async () => {
    const { po, billId } = await billed()
    const shownBefore = await shownFor(po.lineId, 'WRITTEN_OFF')
    await refund(po)
    const [piece] = await piecesOf(po)
    const [auto] = await notesOf(po)
    await f.orders.recordSupplierFreightCreditNote({ poId: po.id, purchaseInvoiceId: billId, amountForeign: 20, pieceIds: [piece!.id], requestId: randomUUID() })
    const noteId = (await notesOf(po)).find((n) => n.id !== auto!.id)!.id
    await f.orders.discardSupplierCreditNote(po.id, noteId)
    const requestId = randomUUID()
    assert.equal((await link(po, billId, [piece!.id], null, requestId)).success, true)
    assert.match((await link(po, billId, [piece!.id], noteId, requestId) as any).error, /already used/)
    const closed = await actions.closePoShortUnits({ requestId, poLineId: po.lineId, qty: 1, expectedMissing: 0, resolution: 'WRITTEN_OFF', shown: shownBefore }) as any
    assert.match(closed.error, /already used/)

    // Every unit of the bill is credited already: there is nothing left to draft.
    const full = await billed()
    await loose(full.po, full.billId, 100)
    await refund(full.po)
    const [waiting] = await piecesOf(full.po)
    const id = randomUUID()
    assert.equal((await link(full.po, full.billId, [waiting!.id], null, id)).success, false)
    assert.equal(await db.poShortCreditRequest.count({ where: { requestId: id } }), 0, 'nothing is saved')
  })

  await t.test('per-event rates, billed above the order price: a note posted before it is linked leaves the difference in transit and says so', async () => {
    const currency = await f.mkCurrency(1.25)
    f.fxSettings.setPurchaseEventFxStepsCompleteForTests(true)
    await f.setSetting('purchase_event_fx_rates_enabled', 'true')
    try {
      for (const how of ['posted then linked', 'posted then chosen while closing', 'linked then posted'] as const) {
        const po = await f.mkOrder({ currency, rate: 1.25 })
        await f.receive(po, 8)
        await f.bill(po, 10, 11)
        const billId = (await db.purchaseInvoice.findFirstOrThrow({ where: { poId: po.id } })).id
        const noteId = await loose(po, billId, 22)
        const request = async () => ({ requestId: randomUUID(), poLineId: po.lineId, qty: 2, expectedMissing: 2, resolution: 'SUPPLIER_REFUND' as const, linkCreditNoteIds: [noteId], shown: await shownFor(po.lineId) })
        const expected = /1\.60 GBP too much was taken out of Stock in Transit.*debit Stock in Transit 1\.60 GBP, credit the purchase price variance account/
        let warnings: string[]
        if (how === 'posted then chosen while closing') {
          await f.post(noteId)
          const preview = await actions.previewPoShortClosing({ poLineId: po.lineId, qty: 2, resolution: 'SUPPLIER_REFUND' }) as any
          assert.match(preview.preview.linkable[0].notes[0].warning, expected)
          const sent = await request()
          const closed = await actions.closePoShortUnits(sent) as any
          assert.equal(closed.success, true, closed.error)
          warnings = closed.warnings
          assert.deepEqual(((await actions.closePoShortUnits(sent)) as any).warnings, warnings, 'said again on a repeat')
        } else {
          await refund(po)
          const [piece] = await piecesOf(po)
          if (how === 'posted then linked') await f.post(noteId)
          const requestId = randomUUID()
          const linked = await link(po, billId, [piece!.id], noteId, requestId) as any
          assert.equal(linked.success, true, linked.error)
          warnings = linked.warnings
          assert.deepEqual(((await link(po, billId, [piece!.id], noteId, requestId)) as any).warnings, warnings, 'said again on a repeat')
          if (how === 'linked then posted') await f.post(noteId)
        }
        near(await f.sit(po), how === 'linked then posted' ? 0 : -1.6, `SIT, ${how}`, 0.01)
        assert.equal(warnings.filter((w) => expected.test(w)).length, how === 'linked then posted' ? 0 : 1, `${how}: ${warnings.join(' | ')}`)
      }
    } finally {
      await f.setSetting('purchase_event_fx_rates_enabled', 'false')
    }
  })

  await t.test('the preview asks for the notes it offers to be chosen, not to avoid a refund; without the right to link it offers none', async () => {
    const { po, billId } = await billed()
    await loose(po, billId, 20)
    const read = async () => (await actions.previewPoShortClosing({ poLineId: po.lineId, qty: 2, resolution: 'SUPPLIER_REFUND' }) as any).preview
    const offered = await read()
    assert.equal(offered.linkable.length, 1)
    assert.match(offered.warnings.join(' '), /If it is for these units, choose it below\./)
    assert.doesNotMatch(offered.warnings.join(' '), /do not close them as a supplier refund/)
    const mismatch = await actions.closePoShortUnits({ requestId: randomUUID(), poLineId: po.lineId, qty: 1, expectedMissing: 2, resolution: 'SUPPLIER_REFUND', linkCreditNoteIds: [offered.linkable[0].notes[0].id], shown: (await actions.previewPoShortClosing({ poLineId: po.lineId, qty: 1, resolution: 'SUPPLIER_REFUND' }) as any).preview.shown }) as any
    assert.match(mismatch.error, /Close only the units this credit covers, or choose "No, draft a new credit note"\./)
    assert.doesNotMatch(mismatch.error, /Undo the closing/)
  })

  await t.test('a note entered for two closings: the question counts them together, and undoing one says it frees the other', async () => {
    const { po, billId } = await billed({ lines: [{ qty: 10, unit: 10 }, { qty: 10, unit: 5 }] })
    await refund(po, 2, po.lines[0]!.lineId)
    await refund(po, 2, po.lines[1]!.lineId)
    const pieces = await piecesOf(po)
    assert.equal((await record(po, billId, 30, { pieceIds: pieces.map((p) => p.id) })).success, true)
    const asked = await record(po, billId, 30)
    assert.match(asked.error ?? '', /has a credit note of GBP 30\.00 entered for 2 closed units of \S+ and 2 closed units of \S+, still a draft\. It can be posted or discarded\. Check that draft, and if it is this credit, post that one/)
    assert.doesNotMatch(asked.error ?? '', /undo the closing/i)
    assert.equal((asked.error!.match(/GBP 30\.00/g) ?? []).length, 1)
    const view = await actions.getPoShortClosingView(po.id)
    assert.deepEqual(view.closings.map((c) => c.sharedWith.length), [1, 1])
  })

  await t.test('units with no value on their bill: drafting is refused and nothing is saved; an incomplete request too', async () => {
    const { po, billId } = await billed({ lines: [{ qty: 10, unit: 0 }] })
    await refund(po)
    const [piece] = await piecesOf(po)
    const requestId = randomUUID()
    assert.match((await link(po, billId, [piece!.id], null, requestId) as any).error, /have no value on their bill, so there is nothing to credit/)
    assert.equal(await db.poShortCreditRequest.count({ where: { requestId } }), 0)
    for (const bad of [
      () => actions.linkOrDraftPoShortCredit({ requestId: randomUUID(), poId: po.id, billId, pieceIds: 'x' as any, creditNoteId: null }),
      () => actions.linkOrDraftPoShortCredit({ requestId: randomUUID(), poId: po.id, billId: { not: '' } as any, pieceIds: [piece!.id], creditNoteId: null }),
      async () => actions.closePoShortUnits({ requestId: randomUUID(), poLineId: po.lineId, qty: 1, expectedMissing: 0, resolution: 'SUPPLIER_REFUND', linkCreditNoteIds: [{}] as any, shown: { billedQty: 0, bills: [], drafts: [], writeOff: null, receivesOrder: false } }),
    ]) assert.match(((await bad()) as any).error, /did not arrive complete/)
    assert.match((await record(po, billId, 1, { pieceIds: [{ a: 1 }] })).error ?? '', /did not arrive complete/)
  })

  await t.test('a role that may not see purchase money gets no figures, and may not link', async () => {
    const { po, billId } = await billed()
    await loose(po, billId, 20)
    await refund(po)
    f.actAs('WAREHOUSE')
    try {
      const view = await actions.getPoShortClosingView(po.id)
      assert.deepEqual([view.waiting, view.notes, view.closings.length], [[], [], 1])
      const [piece] = await piecesOf(po)
      assert.match((await link(po, billId, [piece!.id], null) as any).error, /permission|Forbidden/i)
    } finally {
      f.actAs('ADMIN')
    }
  })
})
