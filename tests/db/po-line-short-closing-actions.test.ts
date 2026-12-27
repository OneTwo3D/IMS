import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test from 'node:test'

import { ACCOUNTS, shortClosingFixtures, type ShortOrder } from '../helpers/po-short-closing-fixtures.ts'

/**
 * THE ORDER PAGE'S ACTIONS for closing missing units: who may call them, that the preview writes nothing, repeats, refusals in words, the
 * write-off reason setting and the confirmation before another credit note on a bill that waits for a refund. The bookkeeping itself is
 * tests/db/po-line-short-closing. GATED on RUN_DB_RETENTION_TESTS.
 */
const skip = process.env.RUN_DB_RETENTION_TESTS !== '1'

test('the order page actions for closing missing units', { skip }, async (t) => {
  const f = await shortClosingFixtures()
  const { db } = f
  t.after(async () => { f.actAs('ADMIN'); await f.cleanup() })
  const actions = await import('../../app/actions/po-short-closing.ts')

  /** 10 ordered at 10.00, 8 arrived, all 10 billed. */
  const billedOrder = async () => {
    const po = await f.mkOrder()
    await f.receive(po, 8)
    const billId = await f.bill(po, 10)
    return { po, billId }
  }
  /** Everything a closing could write for this order. */
  const written = async (po: ShortOrder) => ({
    line: await f.lineFacts(po),
    status: await f.status(po),
    closings: await db.purchaseOrderLineShortClosing.count({ where: { poLine: { poId: po.id } } }),
    notes: await db.supplierCreditNote.count({ where: { poId: po.id } }),
    grir: (await f.grirRows(po)).length,
    journals: (await f.journals(po)).length,
    activity: await db.activityLog.count({ where: { entityId: po.id } }),
  })
  /** A confirmation as the page sends it: with what the preview showed at this moment. */
  const input = async (po: ShortOrder, over: Partial<Parameters<typeof actions.closePoShortUnits>[0]> = {}) => {
    const request = { requestId: randomUUID(), poLineId: po.lineId, qty: 2, expectedMissing: 2, resolution: 'WRITTEN_OFF' as const, ...over }
    const previewed = await actions.previewPoShortClosing({ poLineId: request.poLineId, qty: request.qty, resolution: request.resolution })
    return { ...request, shown: previewed.success ? previewed.preview.shown : { billedQty: 0, bills: [], drafts: [], writeOff: null, receivesOrder: false } }
  }

  await t.test('each action needs the create permission itself', async () => {
    const { po } = await billedOrder()
    const closed = await actions.closePoShortUnits(await input(po, { qty: 1 }))
    assert.equal(closed.success, true, JSON.stringify(closed))
    const closingId = (await db.purchaseOrderLineShortClosing.findFirstOrThrow({ where: { poLineId: po.lineId } })).id
    const before = await written(po)
    for (const role of ['WAREHOUSE', 'READONLY']) {
      f.actAs(role)
      for (const result of [
        await actions.previewPoShortClosing({ poLineId: po.lineId, qty: 1, resolution: 'WRITTEN_OFF' }),
        await actions.closePoShortUnits(await input(po, { qty: 1, expectedMissing: 1 })),
        await actions.undoPoShortClosing({ requestId: randomUUID(), closingId }),
      ]) {
        assert.equal(result.success, false)
        assert.match(result.success ? '' : result.error, /permission|Forbidden/i)
      }
    }
    f.actAs('MANAGER')
    await assert.rejects(actions.savePoShortWriteOffReason(null), /permission|Forbidden/i)
    f.actAs('ADMIN')
    assert.deepEqual(await written(po), before)
  })

  await t.test('the preview says what would happen and writes nothing', async () => {
    const { po, billId } = await billedOrder()
    const number = (await db.purchaseInvoice.findUniqueOrThrow({ where: { id: billId } })).invoiceNumber
    const before = await written(po)
    const writeOff = await actions.previewPoShortClosing({ poLineId: po.lineId, qty: null, resolution: 'WRITTEN_OFF' })
    assert.equal(writeOff.success, true, JSON.stringify(writeOff))
    if (writeOff.success) {
      assert.deepEqual([writeOff.preview.missing, writeOff.preview.qty, writeOff.preview.billedQty, writeOff.preview.billNumbers], [2, 2, 2, [number]])
      assert.equal(writeOff.preview.writeOff?.accountCode, ACCOUNTS.writeOff)
    }
    const refund = await actions.previewPoShortClosing({ poLineId: po.lineId, qty: 2, resolution: 'SUPPLIER_REFUND' })
    assert.equal(refund.success, true, JSON.stringify(refund))
    if (refund.success) assert.deepEqual(refund.preview.drafts.map(({ billId, ...draft }) => (assert.ok(billId), draft)), [{ billNumber: number, amountForeign: 20, currency: 'GBP' }])
    const tooMany = await actions.previewPoShortClosing({ poLineId: po.lineId, qty: 3, resolution: 'SUPPLIER_REFUND' })
    assert.deepEqual(tooMany, { success: false, error: 'Only 2 are still missing.' })
    assert.deepEqual(await written(po), before)
  })

  await t.test('a changed remainder is refused and writes nothing', async () => {
    const po = await f.mkOrder()
    await f.receive(po, 7)
    const shown = await input(po, { qty: 3, expectedMissing: 3 })
    await f.receive(po, 1)
    const before = await written(po)
    const result = await actions.closePoShortUnits(shown)
    assert.deepEqual(result, { success: false, error: 'The number of missing units changed while this was open: 2 are missing now, not 3. Close this and start again.' })
    assert.deepEqual(await written(po), before)
  })

  await t.test('the same request again changes nothing, for closing and for undo', async () => {
    const { po } = await billedOrder()
    const request = await input(po)
    const first = await actions.closePoShortUnits(request)
    assert.equal(first.success, true, JSON.stringify(first))
    const afterFirst = await written(po)
    const again = await actions.closePoShortUnits(request)
    assert.equal(again.success, true, JSON.stringify(again))
    assert.match(again.success ? again.notice : '', /already been saved/)
    assert.deepEqual(await written(po), afterFirst)

    const closing = await db.purchaseOrderLineShortClosing.findFirstOrThrow({ where: { poLineId: po.lineId } })
    const undoRequest = { requestId: randomUUID(), closingId: closing.id }
    assert.equal((await actions.undoPoShortClosing(undoRequest)).success, true)
    const afterUndo = await written(po)
    assert.equal((await actions.undoPoShortClosing(undoRequest)).success, true)
    assert.deepEqual(await written(po), afterUndo)
    assert.deepEqual([afterUndo.line.closed, afterUndo.status], [0, 'PARTIALLY_RECEIVED'])
  })

  await t.test('the view offers Undo on the latest closing only, and says why nothing can be written off', async () => {
    const { po } = await billedOrder()
    for (const expectedMissing of [2, 1]) {
      const result = await actions.closePoShortUnits(await input(po, { qty: 1, expectedMissing, resolution: 'SUPPLIER_REFUND' }))
      assert.equal(result.success, true, JSON.stringify(result))
    }
    const view = await actions.getPoShortClosingView(po.id)
    assert.deepEqual(view.closings.map((row) => [row.credit, row.canUndo]), [['draft', false], ['draft', true]])
    assert.equal(view.writeOffProblem, null)
    await f.setSetting('po_short_write_off_reason_id', '')
    try {
      assert.match((await actions.getPoShortClosingView(po.id)).writeOffProblem ?? '', /No write-off reason is set/)
    } finally {
      await f.setSetting('po_short_write_off_reason_id', f.reason.id)
    }
  })

  await t.test('another credit note on a bill waiting for a refund of closed units needs a confirmation', async () => {
    const { po, billId } = await billedOrder()
    const closed = await actions.closePoShortUnits(await input(po, { resolution: 'SUPPLIER_REFUND' }))
    assert.equal(closed.success, true, JSON.stringify(closed))
    const order = await f.orders.getPurchaseOrder(po.id)
    assert.deepEqual(order?.supplierCreditNotes.map((note) => note.isForClosedUnits), [true])

    const record = { poId: po.id, purchaseInvoiceId: billId, amountForeign: 5, creditNoteNumber: `CN-${randomUUID().slice(0, 6)}` }
    const asked = await f.orders.recordSupplierFreightCreditNote(record)
    assert.deepEqual([asked.success, asked.needsConfirmation], [false, true])
    assert.match(asked.error ?? '', /waiting for the supplier's refund of 2 closed units of/)
    assert.equal(await db.supplierCreditNote.count({ where: { poId: po.id } }), 1)
    const confirmed = await f.orders.recordSupplierFreightCreditNote({ ...record, notForClosedUnits: true })
    assert.equal(confirmed.success, true, confirmed.error)
    assert.equal(await db.supplierCreditNote.count({ where: { poId: po.id } }), 2)
  })

  await t.test('the warning after a whole-order close does not advise what a closed order cannot do', async () => {
    const { po } = await billedOrder()
    const result = await f.orders.advancePoStatus(po.id, 'CLOSED')
    assert.equal(result.success, true, result.error)
    assert.match((result.warnings ?? []).join(' '), /Billed ahead of receipt/)
    assert.doesNotMatch((result.warnings ?? []).join(' '), /close the missing units/)
  })

  await t.test('the write-off reason setting takes only a usable reason', async () => {
    const stored = async () => (await db.setting.findUnique({ where: { key: 'po_short_write_off_reason_id' } }))?.value ?? null
    try {
      const transit = await f.mkReason({ accountCode: ACCOUNTS.transit })
      const refused = await actions.savePoShortWriteOffReason(transit.id)
      assert.equal(refused.ok, false)
      assert.match(refused.message ?? '', /is the Stock in Transit account/)
      assert.equal((await actions.savePoShortWriteOffReason((await f.mkReason({ direction: 'ADDS' })).id)).ok, false)
      assert.equal(await stored(), f.reason.id)
      const other = await f.mkReason()
      assert.deepEqual(await actions.savePoShortWriteOffReason(other.id), { ok: true })
      assert.equal(await stored(), other.id)
      assert.deepEqual(await actions.savePoShortWriteOffReason(null), { ok: true })
      assert.equal(await stored(), null)
    } finally {
      await f.setSetting('po_short_write_off_reason_id', f.reason.id)
    }
  })
})
