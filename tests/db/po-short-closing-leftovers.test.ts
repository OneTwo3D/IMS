/* eslint-disable @typescript-eslint/no-explicit-any -- action results and rows are asserted key by key */
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test from 'node:test'

import { shortClosingFixtures, type ShortOrder } from '../helpers/po-short-closing-fixtures.ts'

/**
 * CLOSING MISSING UNITS, the corners: the expected credit on a bill with more than one VAT rate, a repeat of a discarded credit note, a
 * write-off journal held back from accounting, what the person is asked and told, and a confirmation that does not match. The common
 * case throughout: 10 ordered at 10.00, all billed, 8 arrive, 2 are closed. GATED on RUN_DB_RETENTION_TESTS.
 */
const skip = process.env.RUN_DB_RETENTION_TESTS !== '1'

test('closing missing units: mixed VAT, discarded notes, holds and wording', { skip }, async (t) => {
  const f = await shortClosingFixtures()
  const { db } = f
  t.after(async () => { f.actAs('ADMIN'); await db.poShortCreditRequest.deleteMany({ where: { createdById: f.userId } }); await f.cleanup(); await db.taxRate.deleteMany({ where: { id: { in: rates } } }).catch(() => {}) })
  const actions = await import('../../app/actions/po-short-closing.ts')

  const today = () => new Date().toISOString().slice(0, 10)
  /** Goods at 20% VAT and freight of 50.00 without VAT on one bill: 170.00, of which 2 units of goods are 24.00. */
  async function mixedBill(received = 8) {
    const po = await f.mkOrder({ vat: 0.2 })
    const freight = await db.freightCostLine.create({ data: { poId: po.id, description: 'carriage', amountForeign: 50, amountBase: 50, vatable: false } })
    await f.receive(po, received)
    const result = await f.orders.createInvoice(po.id, {
      invoiceDate: today(), invoiceNumber: `INV-${randomUUID().slice(0, 8)}`,
      lines: [{ kind: 'product', poLineId: po.lineId, qtyBilled: 10, unitCostForeign: 10 }, { kind: 'cost', costLineId: freight.id, description: 'carriage', amountForeign: 50 }],
    })
    assert.equal(result.success, true, result.error)
    const bill = await db.purchaseInvoice.findFirstOrThrow({ where: { poId: po.id } })
    assert.equal(Number(bill.totalForeign), 170)
    return { po, billId: bill.id }
  }
  /** One rate throughout: the bill of the common case. */
  async function plain(vat = 0) {
    const po = await f.mkOrder(vat ? { vat } : {})
    await f.receive(po, 8)
    const billId = await f.bill(po, 10)
    return { po, billId }
  }
  const refund = (po: ShortOrder, qty = 2) => f.close(po, { qty, resolution: 'SUPPLIER_REFUND' })
  const notesOf = (po: ShortOrder) => db.supplierCreditNote.findMany({ where: { poId: po.id }, orderBy: { createdAt: 'asc' } })
  const piecesOf = (po: ShortOrder) => db.purchaseOrderLineShortClosingBill.findMany({ where: { closing: { poLine: { poId: po.id }, undoneAt: null } } })
  const record = (po: ShortOrder, billId: string, amountForeign: number, over: Record<string, unknown> = {}) =>
    f.orders.recordSupplierFreightCreditNote({ poId: po.id, purchaseInvoiceId: billId, amountForeign, requestId: randomUUID(), ...over })
  /** The GR/IR value the credit for these closed units cleared. */
  const refundNet = async (po: ShortOrder) => {
    const rows = (await f.grirRows(po)).filter((row) => row.idempotencyKey.startsWith('grir:short-refund') && row.sourceType === 'SHORT_REFUND_CREDIT')
    return rows.reduce((sum, row) => sum + Number(row.baseDelta), 0)
  }
  const shownFor = async (po: ShortOrder, resolution: 'SUPPLIER_REFUND' | 'WRITTEN_OFF', qty = 2) => {
    const previewed = await actions.previewPoShortClosing({ poLineId: po.lineId, qty, resolution })
    assert.equal(previewed.success, true, JSON.stringify(previewed))
    return previewed.success ? previewed.preview : assert.fail()
  }
  const send = (po: ShortOrder, resolution: 'SUPPLIER_REFUND' | 'WRITTEN_OFF', shown: any) =>
    actions.closePoShortUnits({ requestId: randomUUID(), poLineId: po.lineId, qty: 2, expectedMissing: 2, resolution, note: null, shown })

  await t.test('mixed VAT: preview, draft and posted credit all take the goods line rate', async () => {
    const { po } = await mixedBill()
    const preview = await shownFor(po, 'SUPPLIER_REFUND')
    assert.deepEqual(preview.drafts.map((d) => d.amountForeign), [24])
    const closed = await send(po, 'SUPPLIER_REFUND', preview.shown)
    assert.equal(closed.success, true, JSON.stringify(closed))
    const [draft] = await notesOf(po)
    assert.equal(Number(draft!.amountForeign), 24)
    const view = await actions.getPoShortClosingView(po.id)
    assert.deepEqual(view.waiting.map((w) => w.gross), [24])

    await f.post(draft!.id)
    assert.equal(await refundNet(po), 20, 'GR/IR is cleared by the goods value')
    const transit = await db.transitSubledgerMovement.findFirstOrThrow({ where: { idempotencyKey: `supplier-credit-note:${draft!.id}` } })
    assert.equal(Number(transit.baseDelta), -20, 'Stock in Transit loses the goods value')
    const log = await db.accountingSyncLog.findFirstOrThrow({ where: { referenceType: 'SupplierCreditNote', referenceId: draft!.id } })
    const lines = (log.payload as any).lines
    assert.equal(lines.length, 1)
    assert.equal(lines[0].taxType, 'INPUT2')
  })

  await t.test('mixed VAT: a hand-entered credit of 24.00 is taken and 22.67 is not', async () => {
    const { po, billId } = await mixedBill()
    await refund(po)
    const [piece] = await piecesOf(po)
    const low = await record(po, billId, 22.67, { pieceIds: [piece!.id] })
    assert.equal(low.success, false)
    assert.match(low.error!, /these 2 units are 24\.00/)
    const right = await record(po, billId, 24, { pieceIds: [piece!.id] })
    assert.equal(right.success, true, right.error)
    await f.post(right.id!)
    assert.equal(await refundNet(po), 20)
  })

  await t.test('mixed VAT: a credit posted before it was linked clears the goods value', async () => {
    const { po, billId } = await mixedBill()
    await refund(po)
    const entered = await record(po, billId, 24, { notForClosedUnits: true })
    assert.equal(entered.success, true, entered.error)
    await f.setSetting('xero_sync_purchase_credit_note', 'off')
    try {
      await f.post(entered.id!)
      const [piece] = await piecesOf(po)
      await f.service.linkOrDraftShortCredit({ requestId: randomUUID(), poId: po.id, billId, pieceIds: [piece!.id], creditNoteId: entered.id!, userId: f.userId })
      assert.equal(await refundNet(po), 20)
    } finally {
      await f.setSetting('xero_sync_purchase_credit_note', 'submitted')
    }
  })

  await t.test('mixed VAT with reverse-charge goods: the credit is planned on the goods lines only', async () => {
    const { po, billId } = await mixedBill()
    // The goods line self-accounted, the carriage charged 20%: the supplier is owed 100 + 60, and nothing on the goods beyond their net.
    const goods = await db.purchaseInvoiceLine.findFirstOrThrow({ where: { invoiceId: billId, poLineId: po.lineId } })
    await db.purchaseInvoiceLine.update({ where: { id: goods.id }, data: { taxReverseCharge: true } })
    await db.purchaseInvoiceLine.updateMany({ where: { invoiceId: billId, costLineId: { not: null } }, data: { taxRateValue: 0.2, taxType: goods.taxType, taxRateId: goods.taxRateId } })
    await db.purchaseInvoice.update({ where: { id: billId }, data: { taxForeign: 30, totalForeign: 180 } })
    await refund(po)
    const [draft] = await notesOf(po)
    assert.equal(Number(draft!.amountForeign), 20)
    await f.post(draft!.id)
    const transit = await db.transitSubledgerMovement.findFirstOrThrow({ where: { idempotencyKey: `supplier-credit-note:${draft!.id}` } })
    assert.equal(Number(transit.baseDelta), -20)
    assert.equal(await refundNet(po), 20)
    const log = await db.accountingSyncLog.findFirstOrThrow({ where: { referenceType: 'SupplierCreditNote', referenceId: draft!.id } })
    assert.equal((log.payload as any).lines.length, 1, 'no share of it falls on the carriage')
  })

  await t.test('a bill line that does not store its VAT keeps the bill average', async () => {
    const { po, billId } = await mixedBill()
    await db.purchaseInvoiceLine.updateMany({ where: { invoiceId: billId }, data: { taxRateValue: null, taxBookedAt: null } })
    await refund(po)
    assert.deepEqual((await notesOf(po)).map((n) => Number(n.amountForeign)), [22.67])
  })

  await t.test('a repeat of a record request whose note was discarded says so', async () => {
    const { po, billId } = await plain()
    const requestId = randomUUID()
    const first = await record(po, billId, 5, { requestId })
    assert.equal(first.success, true, first.error)
    const gone = await f.orders.discardSupplierCreditNote(po.id, first.id!)
    assert.equal(gone.success, true, gone.error)
    const again = await record(po, billId, 5, { requestId })
    assert.equal(again.success, false, JSON.stringify(again))
    assert.equal(again.id, undefined)
    assert.match(again.error!, /has since been discarded/)
    assert.equal((await notesOf(po)).length, 0, 'and nothing is recorded again')
  })

  await t.test('a repeat of a link whose note was discarded says so', async () => {
    const { po, billId } = await plain()
    await refund(po)
    const entered = await record(po, billId, 20, { notForClosedUnits: true })
    const [piece] = await piecesOf(po)
    const link = () => actions.linkOrDraftPoShortCredit({ requestId, poId: po.id, billId, pieceIds: [piece!.id], creditNoteId: entered.id! })
    const requestId = randomUUID()
    assert.equal((await link()).success, true)
    assert.deepEqual((await notesOf(po)).map((n) => n.id), [entered.id], 'the draft IMS made is deleted')
    assert.equal((await f.orders.discardSupplierCreditNote(po.id, entered.id!)).success, true)
    const again = await link()
    assert.equal(again.success, false, JSON.stringify(again))
    assert.match(again.success ? '' : again.error, /has since been discarded/)
  })

  await t.test('a held write-off journal: the preview says it will not post, and the close goes through', async () => {
    const { po } = await plain()
    const saved = process.env.XERO_WRITES_LIVE_FROM
    process.env.PRODUCER_HOLD_ENFORCED_DESTINATIONS = 'xero'
    delete process.env.XERO_WRITES_LIVE_FROM
    try {
      const preview = await shownFor(po, 'WRITTEN_OFF')
      assert.equal(preview.writeOff?.posts, false)
      assert.equal(preview.warnings.filter((w) => /stay in Stock in Transit/.test(w)).length, 1, preview.warnings.join(' | '))
      assert.match(preview.warnings.join(' '), /on hold/)
      assert.doesNotMatch(preview.warnings.join(' '), /posting is off|turn posting on/i)
      const closed = await send(po, 'WRITTEN_OFF', preview.shown)
      assert.equal(closed.success, true, JSON.stringify(closed))
      const saved = await db.purchaseOrderLineShortClosing.findFirstOrThrow({ where: { poLineId: po.lineId } })
      const warnings = (saved.warnings as string[]).join(' ')
      assert.match(warnings, /on hold, so no journal was sent/)
      assert.doesNotMatch(warnings, /posting is off|turn posting on/i)
    } finally {
      delete process.env.PRODUCER_HOLD_ENFORCED_DESTINATIONS
      if (saved !== undefined) process.env.XERO_WRITES_LIVE_FROM = saved
    }
  })

  await t.test('a closed order: the question about a written-off closing does not advise an undo', async () => {
    const { po, billId } = await plain()
    await f.close(po, { qty: 2 })
    const open = await record(po, billId, 20)
    assert.match(open.error!, /undo the closing/)
    const closed = await f.orders.advancePoStatus(po.id, 'CLOSED' as any)
    assert.equal(closed.success, true, closed.error)
    const asked = await record(po, billId, 20)
    assert.equal(asked.needsConfirmation, true, JSON.stringify(asked))
    assert.doesNotMatch(asked.error!, /undo the closing/)
    assert.match(asked.error!, /CLOSED, so that closing cannot be undone/)
    assert.match(asked.error!, /debit Stock in Transit, credit the write-off account/)
  })

  await t.test('a closed order: the question about a draft does not advise an undo either', async () => {
    const { po, billId } = await plain()
    await refund(po)
    assert.equal((await f.orders.advancePoStatus(po.id, 'CLOSED' as any)).success, true)
    const asked = await record(po, billId, 5)
    assert.equal(asked.needsConfirmation, true, JSON.stringify(asked))
    assert.doesNotMatch(asked.error!, /undo/)
    assert.match(asked.error!, /do not record it here: post the draft/)
  })

  await t.test('undo is not advised where it would be refused: a later closing, or a posted note on another piece', async () => {
    const written = await plain()
    await f.close(written.po, { qty: 1 })
    await f.close(written.po, { qty: 1 })
    const asked = await record(written.po, written.billId, 5)
    assert.equal(asked.needsConfirmation, true, JSON.stringify(asked))
    assert.match(asked.error!, /undo the later closing of that line first/)

    const drafted = await plain()
    await refund(drafted.po, 1)
    await refund(drafted.po, 1)
    const earlier = await record(drafted.po, drafted.billId, 5)
    assert.equal(earlier.needsConfirmation, true, JSON.stringify(earlier))
    assert.match(earlier.error!, /post the draft, or undo the closing first/, 'the latest closing can be undone')
    assert.equal(earlier.error!.split('or undo the closing first').length, 2, 'and only that one is advised')

    // One closing over two bills: with one draft posted, the other cannot be got rid of by undoing.
    const po = await f.mkOrder({})
    await f.receive(po, 8)
    const large = await f.bill(po, 9)
    await f.bill(po, 1)
    await refund(po)
    const notes = await notesOf(po)
    assert.equal(notes.length, 2, 'precondition: a draft on each bill')
    await f.post(notes.find((n) => n.purchaseInvoiceId !== large)!.id)
    const open = await record(po, large, 5)
    assert.equal(open.needsConfirmation, true, JSON.stringify(open))
    assert.doesNotMatch(open.error!, /undo/)
  })

  await t.test('a later closing with a posted note cannot be undone, so no earlier one is advised to be', async () => {
    const written = await plain()
    await f.close(written.po, { qty: 1 })
    await refund(written.po, 1)
    await f.post((await notesOf(written.po))[0]!.id)
    const asked = await record(written.po, written.billId, 5)
    assert.equal(asked.needsConfirmation, true, JSON.stringify(asked))
    assert.doesNotMatch(asked.error!, /undo the|The order is/)
    assert.match(asked.error!, /already posted, so that closing cannot be undone/)
    assert.match(asked.error!, /debit Stock in Transit, credit the write-off account/)

    const drafted = await plain()
    await refund(drafted.po, 1)
    await refund(drafted.po, 1)
    await f.post((await notesOf(drafted.po))[1]!.id)
    const earlier = await record(drafted.po, drafted.billId, 5)
    assert.equal(earlier.needsConfirmation, true, JSON.stringify(earlier))
    assert.doesNotMatch(earlier.error!, /undo/)
  })

  await t.test('credits that cover all the units: said as covered, not as waiting for a refund', async () => {
    // A second bill, of another line, has room: a credit for it is asked about the closed units too.
    const po = await f.mkOrder({ lines: [{ qty: 10, unit: 10 }, { qty: 5, unit: 4 }] })
    await f.receive(po, 8)
    const billId = await f.bill(po, 10)
    const other = await f.bill(po, 5, 4, undefined, po.lines[1]!.lineId)
    assert.equal((await record(po, billId, 100)).success, true)
    await refund(po)
    const [row] = (await actions.getPoShortClosingView(po.id)).closings
    assert.deepEqual(row!.notDrafted.map((b) => b.why), ['covered'])
    const asked = await record(po, other, 5)
    assert.equal(asked.needsConfirmation, true, JSON.stringify(asked))
    assert.doesNotMatch(asked.error!, /waiting for the supplier's refund/)
    assert.match(asked.error!, /already cover the 2 closed units/)
  })

  await t.test('credits that cover part of the units: the page, the warning and the question say part', async () => {
    const { po, billId } = await plain()
    assert.equal((await record(po, billId, 90)).success, true)
    const preview = await shownFor(po, 'SUPPLIER_REFUND')
    assert.deepEqual(preview.drafts, [])
    assert.match(preview.warnings.join(' '), /leave only 10\.00/)
    const closed = await refund(po)
    assert.match(closed.warnings.join(' '), /has no room left for a supplier credit of 20\.00 GBP \(its credit notes leave only 10\.00 of it\)/)
    const [row] = (await actions.getPoShortClosingView(po.id)).closings
    assert.deepEqual(row!.notDrafted.map((b) => b.why), ['part_covered'])
    const asked = await record(po, billId, 10)
    assert.match(asked.error!, /leave only GBP 10\.00 of the GBP 20\.00/)
    assert.doesNotMatch(asked.error!, /waiting for the supplier's refund/)
  })

  const rates: string[] = []
  const taxRate = async (rate: number, accountingTaxType: string, reverseCharge = false) => {
    const row = await db.taxRate.create({ data: { name: `short-${randomUUID().slice(0, 8)}`, rate, usedFor: 'PURCHASE', accountingTaxType, countryCode: 'GB', reverseCharge } })
    rates.push(row.id)
    return row
  }
  type Rate = Awaited<ReturnType<typeof taxRate>>
  /** One bill over an order line per entry of `goods` (10 at 10.00 each, 8 and 5 arrived), and carriage where given; each line booked on its rate. */
  async function billOn(goods: Rate[], carriage?: Rate) {
    const po = await f.mkOrder({ vat: 0.2, lines: goods.map(() => ({ qty: 10, unit: 10 })) })
    const freight = carriage ? await db.freightCostLine.create({ data: { poId: po.id, description: 'carriage', amountForeign: 50, amountBase: 50, vatable: false } }) : null
    for (const [index, line] of po.lines.entries()) await f.receive(po, index === 0 ? 8 : 5, line.lineId)
    const result = await f.orders.createInvoice(po.id, {
      invoiceDate: today(), invoiceNumber: `INV-${randomUUID().slice(0, 8)}`,
      lines: [
        ...po.lines.map((line) => ({ kind: 'product' as const, poLineId: line.lineId, qtyBilled: 10, unitCostForeign: 10 })),
        ...(freight ? [{ kind: 'cost' as const, costLineId: freight.id, description: 'carriage', amountForeign: 50 }] : []),
      ],
    })
    assert.equal(result.success, true, result.error)
    const bill = await db.purchaseInvoice.findFirstOrThrow({ where: { poId: po.id }, include: { lines: true } })
    let tax = 0
    for (const line of bill.lines) {
      const at = po.lines.findIndex((l) => l.lineId === line.poLineId)
      const rate = at >= 0 ? goods[at]! : carriage!
      tax += Number(line.totalForeign) * Number(rate.rate)
      await db.purchaseInvoiceLine.update({ where: { id: line.id }, data: { taxRateId: rate.id, taxRateValue: rate.rate, taxType: rate.accountingTaxType, taxReverseCharge: rate.reverseCharge } })
    }
    await db.purchaseInvoice.update({ where: { id: bill.id }, data: { taxForeign: tax, totalForeign: Number(bill.subtotalForeign) + tax } })
    return { po, billId: bill.id }
  }
  /** Closes 2 units of the first line and 5 of the second; the ids of their pieces, IMS's drafts left as they are. */
  async function closeBoth(po: ShortOrder) {
    for (const [index, line] of po.lines.entries()) await f.close(po, { qty: index === 0 ? 2 : 5, resolution: 'SUPPLIER_REFUND', lineId: line.lineId })
    return (await piecesOf(po)).map((piece) => piece.id)
  }
  const sent = async (noteId: string) => {
    const log = await db.accountingSyncLog.findFirstOrThrow({ where: { referenceType: 'SupplierCreditNote', referenceId: noteId } })
    const payload = log.payload as any
    return { lines: payload.lines.map((line: any) => [line.taxType, line.unitAmount]).sort(), allocate: payload.allocateAmount }
  }
  const transitOf = async (noteId: string) => Number((await db.transitSubledgerMovement.findFirstOrThrow({ where: { idempotencyKey: `supplier-credit-note:${noteId}` } })).baseDelta)

  await t.test('one note over reverse-charge and standard-rated units splits as the units are', async () => {
    const { po, billId } = await billOn([await taxRate(0.2, 'REVERSECHARGES', true), await taxRate(0.2, 'INPUT2')])
    const pieceIds = await closeBoth(po)
    const note = await record(po, billId, 80, { pieceIds })
    assert.equal(note.success, true, note.error)
    await db.purchaseInvoice.update({ where: { id: billId }, data: { accountingInvoiceId: `xero-${randomUUID()}`, accountingInvoiceConnector: 'xero' } })
    await f.post(note.id!)
    assert.deepEqual((await sent(note.id!)).lines, [['INPUT2', 50], ['REVERSECHARGES', 20]])
    assert.equal((await sent(note.id!)).allocate, 80)
    assert.equal(await transitOf(note.id!), -70)
    assert.equal(await refundNet(po), 70)
  })

  await t.test('reverse-charge goods with carriage without VAT: the credit is all reverse charge', async () => {
    const { po } = await billOn([await taxRate(0.2, 'REVERSECHARGES', true)], await taxRate(0, 'NONE'))
    await refund(po)
    const [draft] = await notesOf(po)
    assert.equal(Number(draft!.amountForeign), 20)
    await f.post(draft!.id)
    assert.deepEqual((await sent(draft!.id)).lines, [['REVERSECHARGES', 20]])
    assert.equal(await transitOf(draft!.id), -20)
  })

  await t.test('zero-rated goods with carriage on the no-VAT code: the draft posts on the goods code', async () => {
    const { po } = await billOn([await taxRate(0, 'ZERORATEDINPUT')], await taxRate(0, 'NONE'))
    await refund(po)
    const [draft] = await notesOf(po)
    assert.equal(Number(draft!.amountForeign), 20)
    await f.post(draft!.id)
    assert.deepEqual((await sent(draft!.id)).lines, [['ZERORATEDINPUT', 20]])
    assert.equal(await transitOf(draft!.id), -20)
  })

  await t.test('one note over units at two VAT rates is refused when it is linked, and one per rate posts', async () => {
    const { po, billId } = await billOn([await taxRate(0.2, 'INPUT2'), await taxRate(0.05, 'RRINPUT')])
    const pieceIds = await closeBoth(po)
    const drafts = (await notesOf(po)).map((n) => n.id)
    const together = await record(po, billId, 76.5, { pieceIds })
    assert.equal(together.success, false, JSON.stringify(together))
    assert.match(together.error!, /one credit note per VAT rate/)
    assert.deepEqual((await notesOf(po)).map((n) => n.id), drafts, 'nothing saved, IMS drafts kept')
    const loose = await record(po, billId, 76.5, { notForClosedUnits: true })
    assert.equal(loose.success, true, loose.error)
    const linked = await actions.linkOrDraftPoShortCredit({ requestId: randomUUID(), poId: po.id, billId, pieceIds, creditNoteId: loose.id! })
    assert.equal(linked.success, false, JSON.stringify(linked))
    assert.match(linked.success ? '' : linked.error, /one credit note per VAT rate/)
    assert.equal((await f.orders.discardSupplierCreditNote(po.id, loose.id!)).success, true)
    const lineOf = new Map((await db.purchaseOrderLineShortClosingBill.findMany({ where: { id: { in: pieceIds } }, select: { id: true, closing: { select: { poLineId: true } } } })).map((p) => [p.closing.poLineId, p.id]))
    for (const [index, amount] of [24, 52.5].entries()) {
      const note = await record(po, billId, amount, { pieceIds: [lineOf.get(po.lines[index]!.lineId)!] })
      assert.equal(note.success, true, note.error)
      await f.post(note.id!)
    }
  })

  await t.test('a repeat of "draft now" after the undo deleted the draft says the note is gone', async () => {
    const { po, billId } = await plain()
    await refund(po)
    const [piece] = await piecesOf(po)
    // Back to waiting with no note: a hand note takes the draft's place and is discarded.
    const hand = await record(po, billId, 20, { pieceIds: [piece!.id] })
    assert.equal(hand.success, true, hand.error)
    assert.equal((await f.orders.discardSupplierCreditNote(po.id, hand.id!)).success, true)
    const requestId = randomUUID()
    const draftNow = () => actions.linkOrDraftPoShortCredit({ requestId, poId: po.id, billId, pieceIds: [piece!.id], creditNoteId: null })
    const made = await draftNow()
    assert.equal(made.success, true, JSON.stringify(made))
    assert.equal((await draftNow()).success, true, 'a repeat while the draft is there is still a success')
    const closing = await db.purchaseOrderLineShortClosing.findFirstOrThrow({ where: { poLineId: po.lineId } })
    await f.undo(closing.id)
    const again = await draftNow()
    assert.equal(again.success, false, JSON.stringify(again))
    assert.match(again.success ? '' : again.error, /has since been discarded/)
    assert.equal((await notesOf(po)).length, 0)
  })

  await t.test('a confirmation that did not arrive whole says nothing was saved', async () => {
    const { po } = await plain()
    const { shown } = await shownFor(po, 'WRITTEN_OFF')
    for (const [name, bad] of Object.entries({
      nullBill: { ...shown, bills: [null] }, badQty: { ...shown, billedQty: 'abc' }, noWriteOff: { ...shown, writeOff: undefined },
      emptyWriteOff: { ...shown, writeOff: {} }, nullQty: { ...shown, billedQty: null }, badDraft: { ...shown, drafts: [{}] },
      noReceives: { ...shown, receivesOrder: undefined }, nothing: null,
    })) {
      const result = await send(po, 'WRITTEN_OFF', bad)
      assert.equal(result.success, false, name)
      assert.match(result.success ? '' : result.error, /What you were shown did not arrive, so nothing was saved/, name)
    }
    assert.equal((await piecesOf(po)).length, 0)
  })

  await t.test('whether the order becomes Received is compared with what was shown', async () => {
    const po = await f.mkOrder({ lines: [{ qty: 10, unit: 10 }, { qty: 5, unit: 4 }] })
    await f.receive(po, 8)
    const preview = await shownFor(po, 'WRITTEN_OFF')
    assert.equal(preview.receivesOrder, false)
    await f.receive(po, 5, po.lines[1]!.lineId)
    const stale = await send(po, 'WRITTEN_OFF', preview.shown)
    assert.equal(stale.success, false, JSON.stringify(stale))
    assert.match(stale.success ? '' : stale.error, /has changed since it was shown/)
    assert.equal(await f.status(po), 'PARTIALLY_RECEIVED')
    const fresh = await send(po, 'WRITTEN_OFF', (await shownFor(po, 'WRITTEN_OFF')).shown)
    assert.equal(fresh.success, true, JSON.stringify(fresh))
    assert.equal(await f.status(po), 'RECEIVED')
  })
})
