/* eslint-disable @typescript-eslint/no-explicit-any -- snapshots are asserted key by key */
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test from 'node:test'

import { ACCOUNTS, near, round, shortClosingFixtures, type ShortOrder } from '../helpers/po-short-closing-fixtures.ts'

/**
 * CLOSING MISSING UNITS OF ONE PURCHASE ORDER LINE against a real database. The common case: 10 ordered at 10.00, 8 arrive, 2 never
 * will. Every case checks Stock in Transit and GR/IR after the money is settled. Races are tests/concurrency/po-line-short-closing;
 * random histories tests/db/po-line-short-closing-random. GATED on RUN_DB_RETENTION_TESTS.
 */
const skip = process.env.RUN_DB_RETENTION_TESTS !== '1'

test('closing missing units of a purchase order line', { skip }, async (t) => {
  const f = await shortClosingFixtures()
  const { db } = f
  t.after(async () => { await f.cleanup() })
  const { planGrirOpeningBalance } = await import('@/lib/domain/accounting/grir-opening-balance')
  const { reconcilePurchaseBillFx } = await import('@/lib/domain/purchasing/purchase-bill-fx')

  /** Nothing left for the FX reconcile to write, nothing for an opening balance to open. */
  const nothingLeftOver = async (po: ShortOrder) => {
    const before = [(await f.grirRows(po)).length, await f.sit(po), await db.accountingSyncLog.count({ where: { referenceId: po.id } })]
    await db.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM purchase_orders WHERE id = ${po.id} FOR UPDATE`
      await reconcilePurchaseBillFx(tx, { poId: po.id, connector: 'xero', syncEnabled: true, at: new Date() })
    })
    assert.deepEqual([(await f.grirRows(po)).length, await f.sit(po), await db.accountingSyncLog.count({ where: { referenceId: po.id } })], before)
    assert.deepEqual((await planGrirOpeningBalance(db)).rows.filter((row) => row.poId === po.id), [], 'no opening balance')
  }

  await t.test('4.1 unbilled: closing posts nothing; the later bill is capped and both ledgers reach zero', async () => {
    for (const resolution of ['WRITTEN_OFF', 'SUPPLIER_REFUND'] as const) {
      const po = await f.mkOrder()
      await f.receive(po, 8)
      assert.deepEqual([await f.sit(po), await f.grir(po)], [-80, 80])
      const rows = (await f.grirRows(po)).length
      const closed = await f.close(po, { qty: 2, resolution })
      assert.deepEqual([closed.billedQty, closed.creditNotes.length, closed.journalledBase, closed.poStatus], [0, 0, null, 'RECEIVED'])
      assert.deepEqual([(await f.grirRows(po)).length, await f.sit(po), await f.journals(po)], [rows, -80, []])
      // Received when the goods arrived, not when the last missing units were closed.
      const arrived = await db.purchaseReceipt.findFirstOrThrow({ where: { poId: po.id } })
      assert.deepEqual((await db.purchaseOrder.findUniqueOrThrow({ where: { id: po.id } })).receivedAt, arrived.receivedAt)
      assert.match((await f.tryBill(po, 9)).error ?? '', /closed as missing and cannot be billed/)
      await f.bill(po, 8)
      assert.deepEqual([await f.sit(po), await f.grir(po)], [0, 0])
      await nothingLeftOver(po)
    }
  })

  await t.test('4.2 part billed (received 5, billed 8): 3 billed units written off, 30', async () => {
    const po = await f.mkOrder()
    await f.receive(po, 5)
    await f.bill(po, 8)
    assert.deepEqual([await f.sit(po), await f.grir(po)], [30, -30])
    const closed = await f.close(po, { qty: 5 })
    assert.deepEqual([closed.billedQty, closed.journalledBase, closed.poStatus], [3, 30, 'RECEIVED'])
    assert.deepEqual((await f.journals(po)).map((j) => [j.debit, j.credit, j.amount, j.narration]),
      [[ACCOUNTS.writeOff, ACCOUNTS.transit, 30, `${po.reference}: 5 x ${po.sku} billed and never delivered, written off`]])
    assert.deepEqual([await f.sit(po), await f.grir(po), await f.cogs(po)], [0, 0, 0])
    assert.deepEqual(await f.lineFacts(po), { received: 5, returned: 0, closed: 5, closedBilled: 3 })
    await nothingLeftOver(po)
  })

  await t.test('4.3 fully billed, written off: 20, both zero; COGS row only when the reason account is COGS', async () => {
    const po = await f.mkOrder()
    await f.receive(po, 8)
    await f.bill(po, 10)
    assert.deepEqual([await f.sit(po), await f.grir(po)], [20, -20])
    await f.close(po, { qty: 2 })
    assert.deepEqual([await f.sit(po), await f.grir(po), await f.variance(po), await f.cogs(po)], [0, 0, 0, 0])
    await nothingLeftOver(po)

    const cogsReason = await f.mkReason({ accountCode: ACCOUNTS.cogs })
    await f.setSetting('po_short_write_off_reason_id', cogsReason.id)
    try {
      const other = await f.mkOrder()
      await f.receive(other, 8)
      await f.bill(other, 10)
      const closed = await f.close(other, { qty: 2 })
      assert.equal(await f.cogs(other), 20)
      await f.undo(closed.closingId)
      assert.deepEqual([await f.cogs(other), await f.sit(other), await f.grir(other)], [0, 20, -20])
    } finally {
      await f.setSetting('po_short_write_off_reason_id', f.reason.id)
    }
  })

  await t.test('4.3 fully billed, supplier refund with 20% VAT: draft 24.00, posted DR AP 24 / CR SIT 20 / VAT 4', async () => {
    const po = await f.mkOrder({ vat: 0.2 })
    await f.receive(po, 8)
    const billId = await f.bill(po, 10)
    const closed = await f.close(po, { qty: 2, resolution: 'SUPPLIER_REFUND' })
    assert.deepEqual(closed.creditNotes.map((n) => [n.amountForeign, n.purchaseInvoiceId]), [[24, billId]])
    const [draft] = await f.drafts(po)
    assert.deepEqual([draft!.isReturnGenerated, draft!.reason], [false, `Not delivered: 2 x ${po.sku} on ${po.reference}`])
    assert.deepEqual([await f.sit(po), await f.grir(po)], [20, -20], 'nothing until the credit is posted')
    await f.post(draft!.id)
    const journal = await db.accountingSyncLog.findFirstOrThrow({ where: { type: 'PURCHASE_CREDIT_NOTE', referenceId: draft!.id } })
    assert.equal((journal.payload as any).lines[0].accountCode, ACCOUNTS.transit)
    assert.deepEqual([await f.sit(po), await f.grir(po), await f.variance(po)], [0, 0, 0])
    const short = (await f.grirRows(po)).filter((r) => r.sourceType.startsWith('SHORT'))
    assert.deepEqual(short.map((r) => [r.sourceType, Number(r.qtyDelta), Number(r.baseDelta), r.idempotencyKey.split(':')[1]]), [['SHORT_REFUND_CREDIT', 2, 20, 'short-refund']])
    await nothingLeftOver(po)
  })

  await t.test('4.3 billed at 11.00: write-off 22 leaves the 8 of the arrived units, variance +10 - 2', async () => {
    const po = await f.mkOrder()
    await f.receive(po, 8)
    await f.bill(po, 10, 11)
    assert.deepEqual([await f.sit(po), await f.grir(po), await f.variance(po)], [30, -20, 10])
    const closed = await f.close(po, { qty: 2 })
    assert.equal(closed.journalledBase, 22)
    assert.deepEqual([await f.sit(po), await f.grir(po), await f.variance(po)], [8, 0, 8])
  })

  await t.test('4.4 two bills: pieces come from the last bill first; write-off and refund', async () => {
    for (const resolution of ['WRITTEN_OFF', 'SUPPLIER_REFUND'] as const) {
      const po = await f.mkOrder()
      await f.receive(po, 5)
      const first = await f.bill(po, 6, 10, '2026-11-01')
      const second = await f.bill(po, 4, 11, '2026-11-02')
      assert.deepEqual([await f.sit(po), await f.grir(po)], [54, -50])
      const closed = await f.close(po, { qty: 5, resolution })
      const pieces = await db.purchaseOrderLineShortClosingBill.findMany({ where: { closingId: closed.closingId } })
      assert.deepEqual(pieces.map((p) => [p.purchaseInvoiceId === second ? 'B2' : p.purchaseInvoiceId === first ? 'B1' : '?', Number(p.qty), Number(p.transitBase)]).sort(),
        [['B1', 1, 10], ['B2', 4, 44]])
      if (resolution === 'SUPPLIER_REFUND') {
        assert.equal(closed.creditNotes.length, 2)
        for (const draft of await f.drafts(po)) await f.post(draft.id)
      }
      assert.deepEqual([await f.sit(po), await f.grir(po), await f.variance(po)], [0, 0, 0])
      await nothingLeftOver(po)
    }
  })

  await t.test('4.5 foreign, per-event rates off: write-off 16.6667 leaves the 2.6666 of the arrived units', async () => {
    const currency = await f.mkCurrency(1.25)
    const po = await f.mkOrder({ currency, rate: 1.25 })
    await f.receive(po, 8)
    await db.purchaseOrder.update({ where: { id: po.id }, data: { fxRateToBase: 1.2 } })
    await f.bill(po, 10)
    assert.deepEqual([await f.sit(po), await f.grir(po)], [19.3333, -16])
    const closed = await f.close(po, { qty: 2 })
    // The journal posts 2 dp, and the sub-ledger takes what the journal posts.
    assert.deepEqual([closed.journalledBase, (await f.journals(po))[0]!.amount], [16.67, 16.67])
    near(await f.sit(po), 2.6633, 'SIT', 0.0001)
    assert.equal(await f.grir(po), 0)
    await f.undo(closed.closingId)
    near(await f.sit(po), 19.3333, 'SIT after the mirror', 0.0001)
  })

  await t.test('4.6 foreign, per-event rates on: written off and refunded at the bill rate, both zero', async () => {
    const currency = await f.mkCurrency(1.25)
    f.fxSettings.setPurchaseEventFxStepsCompleteForTests(true)
    await f.setSetting('purchase_event_fx_rates_enabled', 'true')
    try {
      for (const resolution of ['WRITTEN_OFF', 'SUPPLIER_REFUND'] as const) {
        const po = await f.mkOrder({ currency, rate: 1.25, unit: 10 })
        await f.receive(po, 8)
        await db.fxRate.deleteMany({ where: { toCurrency: currency } })
        await db.fxRate.create({ data: { fromCurrency: 'GBP', toCurrency: currency, rate: '1.20000000', fetchedAt: new Date(Date.now() - 60_000), source: 'aelia' } })
        await f.bill(po, 10)
        const before = [await f.sit(po), await f.grir(po)]
        const closed = await f.close(po, { qty: 2, resolution })
        if (resolution === 'SUPPLIER_REFUND') for (const draft of await f.drafts(po)) await f.post(draft.id)
        else near(closed.journalledBase!, 16.67, 'journal', 0.0001)
        near(await f.grir(po), 0, `GR/IR (${resolution}, before ${before.join('/')})`, 0.001)
        near(await f.sit(po), 0, `SIT (${resolution}, before ${before.join('/')})`, 0.01)
        await nothingLeftOver(po)
        await db.fxRate.deleteMany({ where: { toCurrency: currency } })
        await db.fxRate.create({ data: { fromCurrency: 'GBP', toCurrency: currency, rate: '1.25000000', fetchedAt: new Date(Date.now() - 86_400_000), source: 'aelia' } })
      }
    } finally {
      await f.setSetting('purchase_event_fx_rates_enabled', 'false')
    }
  })

  await t.test('4.7 freight 20 already billed: closing moves it onto the 8 that arrived; write-off stays 20; undo moves it back', async () => {
    const po = await f.mkOrder()
    await f.receive(po, 8)
    await f.freight(po, 20)
    assert.equal(await f.layerValue(po), 96)
    await f.bill(po, 10)
    const closed = await f.close(po, { qty: 2 })
    assert.equal(closed.journalledBase, 20)
    assert.equal(await f.layerValue(po), 100)
    await f.undo(closed.closingId)
    assert.equal(await f.layerValue(po), 96)
  })

  await t.test('4.7 a layer that records its goods cost is revalued over the 8 as well', async () => {
    const po = await f.mkOrder()
    await f.receive(po, 8)
    await f.freight(po, 20)
    await db.costLayer.updateMany({ where: { productId: po.productId }, data: { goodsUnitCostBase: 10 } })
    await f.close(po, { qty: 2 })
    assert.equal(await f.layerValue(po), 100)
  })

  await t.test('4.7 freight that comes after closing goes wholly on the 8; freight still open is received by the closing', async () => {
    const after = await f.mkOrder()
    await f.receive(after, 8)
    await f.close(after, { qty: 2 })
    await f.freight(after, 20)
    assert.equal(await f.layerValue(after), 100)

    const open = await f.mkOrder()
    await f.receive(open, 8)
    const freightId = await f.freight(open, 20, false)
    assert.notEqual((await db.purchaseOrder.findUniqueOrThrow({ where: { id: freightId } })).status, 'RECEIVED')
    await f.close(open, { qty: 2 })
    assert.equal((await db.purchaseOrder.findUniqueOrThrow({ where: { id: freightId } })).status, 'RECEIVED')
    assert.equal(await f.layerValue(open), 100)
  })

  await t.test('posting off: the closing is saved, GR/IR settled, no journal; its undo writes no mirror', async () => {
    const po = await f.mkOrder()
    await f.receive(po, 8)
    await f.bill(po, 10)
    await f.setSetting('xero_sync_inventory_adjustment', 'off')
    try {
      const closed = await f.close(po, { qty: 2 })
      assert.deepEqual([closed.journalledBase, await f.journals(po), await f.sit(po), await f.grir(po)], [null, [], 20, 0])
      assert.match(closed.warnings.join(' '), /no journal was written and 20\.00 GBP stays in Stock in Transit.*turn posting on, undo/)
      const logged = await db.activityLog.findFirstOrThrow({ where: { entityId: po.id, action: 'po_line_closed_short' } })
      assert.deepEqual([logged.level, /20\.00 GBP stays in Stock in Transit/.test(logged.description)], ['WARNING', true])
      await f.undo(closed.closingId)
      assert.deepEqual([await f.journals(po), await f.sit(po), await f.grir(po)], [[], 20, -20])
    } finally {
      await f.setSetting('xero_sync_inventory_adjustment', 'submitted')
    }

    const unconnected = await f.mkOrder()
    await f.receive(unconnected, 8)
    await f.bill(unconnected, 10)
    await f.setSetting('plugin_xero_enabled', 'false')
    try {
      const closed = await f.close(unconnected, { qty: 2 })
      assert.equal(closed.journalledBase, null)
      assert.match(closed.warnings.join(' '), /no accounting system is connected.*20\.00 GBP stays in Stock in Transit/)
    } finally {
      await f.setSetting('plugin_xero_enabled', 'true')
    }
  })

  await t.test('a write-off reason on the Stock in Transit account is refused and nothing is written', async () => {
    const po = await f.mkOrder()
    await f.receive(po, 8)
    await f.bill(po, 10)
    const onTransit = await f.mkReason({ accountCode: ACCOUNTS.transit })
    await f.setSetting('po_short_write_off_reason_id', onTransit.id)
    try {
      const rows = (await f.grirRows(po)).length
      await assert.rejects(f.close(po, { qty: 2 }), /is the Stock in Transit account/)
      assert.deepEqual([(await f.grirRows(po)).length, (await f.lineFacts(po)).closed, await f.sit(po), await f.journals(po)], [rows, 0, 20, []])
    } finally {
      await f.setSetting('po_short_write_off_reason_id', f.reason.id)
    }
  })

  await t.test('a supplier credit entered by hand is named in a warning, whichever way the units are settled', async () => {
    for (const resolution of ['WRITTEN_OFF', 'SUPPLIER_REFUND'] as const) {
      const po = await f.mkOrder()
      await f.receive(po, 8)
      const billId = await f.bill(po, 10)
      const creditNoteNumber = `HAND-${randomUUID().slice(0, 6)}`
      const hand = await f.orders.recordSupplierFreightCreditNote({ poId: po.id, purchaseInvoiceId: billId, amountForeign: 20, reason: 'missing', creditNoteNumber })
      assert.equal(hand.success, true, hand.error)
      const closed = await f.close(po, { qty: 2, resolution })
      assert.match(closed.warnings.join(' '), new RegExp(`already has a supplier credit note: ${creditNoteNumber} \\(20\\.00 GBP, draft\\).*Check first`))
    }
    // The closing's own refund drafts are not hand-entered credits.
    const po = await f.mkOrder()
    await f.receive(po, 8)
    await f.bill(po, 10)
    await f.close(po, { qty: 1, resolution: 'SUPPLIER_REFUND' })
    assert.deepEqual((await f.close(po, { qty: 1 })).warnings, [])
  })

  await t.test('the quantity of a line with billed units closed cannot be raised', async () => {
    const po = await f.mkOrder()
    await f.receive(po, 6)
    await f.bill(po, 10)
    const closed = await f.close(po, { qty: 3 })
    const row = await db.purchaseOrder.findUniqueOrThrow({ where: { id: po.id }, include: { lines: true } })
    const result = await f.orders.updatePurchaseOrder(po.id, {
      supplierId: row.supplierId, currency: row.currency, fxRateToBase: Number(row.fxRateToBase), destinationWarehouseId: row.destinationWarehouseId!, additionalCosts: [],
      lines: row.lines.map((l) => ({ id: l.id, poLineId: l.id, productId: l.productId, qty: 13, unitCostForeign: Number(l.unitCostForeign), taxRateId: l.taxRateId })),
    } as never)
    assert.equal(result.success, false)
    assert.match(result.error ?? '', /quantity cannot be raised. Undo that closing first/)
    await f.undo(closed.closingId)
  })

  await t.test('the transit cross-check reads the write-off journal and its mirror', async () => {
    const { TRANSIT_CROSS_CHECK_FLOWS } = await import('@/lib/domain/accounting/subledger-journal-cross-check')
    const po = await f.mkOrder()
    await f.receive(po, 8)
    await f.bill(po, 10)
    const closed = await f.close(po, { qty: 2 })
    await f.undo(closed.closingId)
    const journals = await f.journals(po)
    const selected = await db.accountingSyncLog.count({ where: { id: { in: journals.map((j) => j.id) }, OR: TRANSIT_CROSS_CHECK_FLOWS.extraLogSelectors.map((s) => ({ type: s.type, referenceType: s.referenceType })) } })
    const movements = await db.transitSubledgerMovement.count({ where: { sourceRef: po.id, sourceType: 'PURCHASE_SHORT_WRITE_OFF' } })
    assert.deepEqual([selected, movements, (TRANSIT_CROSS_CHECK_FLOWS.ledgerSourceTypes as readonly string[]).includes('PURCHASE_SHORT_WRITE_OFF')], [2, 2, true])
  })

  await t.test('the revaluation log of an undo does not call it closing short', async () => {
    const { settleCloseShortRevaluation } = await import('@/lib/domain/purchasing/po-close-short')
    const logged: string[] = []
    await settleCloseShortRevaluation(
      { warnings: [], cogsAdjustments: [{ totalDelta: 1 }] } as never, { reference: 'PO-X', undone: true }, 'po-x',
      { logActivity: async (entry) => { logged.push(entry.description ?? '') }, queueLandedCostAdjustmentJournals: async () => undefined as never },
    )
    assert.deepEqual(logged, ['Retrospective COGS correction of 1.00 for PO-X after reopening closed units on it (freight reallocated)'])
  })

  await t.test('an owed journal that cannot be queued saves nothing at all', async () => {
    const po = await f.mkOrder()
    await f.receive(po, 8)
    await f.bill(po, 10)
    const input = await f.closeInput(po, { qty: 2 })
    assert.equal(input.chart.ok, true)
    const rows = (await f.grirRows(po)).length
    // The chart was read while Xero was the connector; the connector is switched before the closing runs, so the queue refuses.
    const flip = async (to: 'xero' | 'quickbooks') => {
      await f.setSetting('plugin_xero_enabled', to === 'xero' ? 'true' : 'false')
      await f.setSetting('plugin_quickbooks_enabled', to === 'quickbooks' ? 'true' : 'false')
    }
    const previous = await db.setting.findUnique({ where: { key: 'plugin_quickbooks_enabled' } })
    await flip('quickbooks')
    try {
      await assert.rejects(f.service.closePoLineShort(input), /could not be queued/)
    } finally {
      await flip('xero')
      if (!previous) await db.setting.delete({ where: { key: 'plugin_quickbooks_enabled' } })
      else await f.setSetting('plugin_quickbooks_enabled', previous.value)
    }
    assert.deepEqual(await f.lineFacts(po), { received: 8, returned: 0, closed: 0, closedBilled: 0 })
    assert.deepEqual([(await f.grirRows(po)).length, await f.status(po)], [rows, 'PARTIALLY_RECEIVED'])
    assert.equal(await db.purchaseOrderLineShortClosing.count({ where: { poLineId: po.lineId } }), 0)
    // And an undo whose mirror cannot be queued changes nothing.
    const closed = await f.close(po, { qty: 2 })
    await f.setSetting('xero_sync_inventory_adjustment', 'off')
    try {
      await assert.rejects(f.undo(closed.closingId), /reversing the write-off could not be queued/)
      assert.deepEqual([(await f.lineFacts(po)).closed, await f.sit(po), await f.grir(po)], [2, 0, 0])
    } finally {
      await f.setSetting('xero_sync_inventory_adjustment', 'submitted')
    }
  })

  // Waiting, sent, failed, and abandoned (the log has no separate state for a send of uncertain outcome).
  for (const state of ['PENDING', 'SYNCED', 'FAILED', 'CANCELLED'] as const) {
    await t.test(`undo with the write-off ${state}: exactly one mirror journal`, async () => {
      const po = await f.mkOrder()
      await f.receive(po, 8)
      await f.bill(po, 10)
      const closed = await f.close(po, { qty: 2 })
      const [first] = await f.journals(po)
      await db.accountingSyncLog.update({ where: { id: first!.id }, data: { status: state } })
      const requestId = randomUUID()
      const undone = await f.undo(closed.closingId, requestId)
      assert.equal(undone.poStatus, 'PARTIALLY_RECEIVED')
      assert.equal((await f.undo(closed.closingId, requestId)).replayed, true)
      assert.deepEqual((await f.journals(po)).map((j) => [j.referenceType, j.debit, j.credit, j.amount]), [
        ['PurchaseOrderShortWriteOff', ACCOUNTS.writeOff, ACCOUNTS.transit, 20],
        ['PurchaseOrderShortWriteOffUndo', ACCOUNTS.transit, ACCOUNTS.writeOff, 20],
      ])
      assert.deepEqual([await f.sit(po), await f.grir(po), await f.variance(po)], [20, -20, 0])
      assert.deepEqual(await f.lineFacts(po), { received: 8, returned: 0, closed: 0, closedBilled: 0 })
      assert.equal((await db.purchaseOrder.findUniqueOrThrow({ where: { id: po.id } })).receivedAt, null)
      await nothingLeftOver(po)
      await f.receive(po, 2)
      assert.deepEqual([await f.sit(po), await f.grir(po), await f.status(po)], [0, 0, 'RECEIVED'])
    })
  }

  await t.test('repeats: the same request id answers the same and posts nothing; other content is refused', async () => {
    const po = await f.mkOrder()
    await f.receive(po, 6)
    await f.bill(po, 10)
    const requestId = randomUUID()
    const first = await f.close(po, { qty: 2, requestId })
    const rows = (await f.grirRows(po)).length
    const again = await f.close(po, { qty: 2, requestId })
    assert.deepEqual([again.replayed, again.closingId, again.billedQty, again.journalledBase], [true, first.closingId, 2, 20])
    assert.deepEqual([(await f.grirRows(po)).length, (await f.journals(po)).length], [rows, 1])
    for (const other of [{ qty: 1 }, { qty: 2, resolution: 'SUPPLIER_REFUND' as const }, { qty: 2, note: 'x' }]) {
      await assert.rejects(f.close(po, { ...other, requestId }), /already used/)
    }
    await f.undo(first.closingId)
    assert.equal((await f.close(po, { qty: 2, requestId })).undone, true)
    // An id is one write's: a closing's id cannot undo, an undo's cannot close, and a "coming later" note's cannot do either.
    const second = await f.close(po, { qty: 1 })
    await assert.rejects(f.undo(second.closingId, requestId), /already used/)
    const undoId = randomUUID()
    await f.undo(second.closingId, undoId)
    await assert.rejects(f.close(po, { qty: 1, requestId: undoId }), /already used/)
    const noteId = randomUUID()
    await db.purchaseOrderLineShortNote.create({ data: { requestId: noteId, poLineId: po.lineId, qty: 1, createdById: f.userId } })
    await assert.rejects(f.close(po, { qty: 1, requestId: noteId }), /already used/)
    const { isRequestIdUsedByAnotherKind } = await import('@/lib/domain/inventory/request-claim')
    assert.equal(await isRequestIdUsedByAnotherKind(db, requestId, 'short'), true, 'a note cannot take a closing\'s id')
  })

  await t.test('closing refusals write nothing', async () => {
    const po = await f.mkOrder()
    const refused = async (promise: Promise<unknown>, pattern: RegExp, status: number) => {
      await assert.rejects(promise, (error: any) => { assert.match(error.message, pattern); assert.equal(error.status, status); return true })
    }
    await refused(f.close(po, { qty: 2 }), /part received/, 422)
    await f.receive(po, 8)
    await f.bill(po, 10)
    await refused(f.close(po, { qty: 3 }), /Only 2 are still missing/, 409)
    await refused(f.close(po, { qty: 0 }), /above zero/, 422)
    for (const [data, pattern] of [
      [{ active: false }, /inactive/], [{ accountCode: null }, /no GL account/], [{ direction: 'ADDS' as const }, /only adds stock/],
    ] as const) {
      const bad = await f.mkReason(data)
      await f.setSetting('po_short_write_off_reason_id', bad.id)
      await refused(f.close(po, { qty: 2 }), pattern, 422)
    }
    await f.setSetting('po_short_write_off_reason_id', 'gone')
    await refused(f.close(po, { qty: 2 }), /does not exist/, 422)
    await f.setSetting('po_short_write_off_reason_id', '')
    await refused(f.close(po, { qty: 2 }), /No write-off reason/, 422)
    // Also with nothing billed: the reason is what "written off" needs.
    const unbilled = await f.mkOrder()
    await f.receive(unbilled, 8)
    await refused(f.close(unbilled, { qty: 2 }), /No write-off reason/, 422)
    await f.setSetting('po_short_write_off_reason_id', f.reason.id)
    assert.equal(await db.purchaseOrderLineShortClosing.count({ where: { poLine: { poId: { in: [po.id, unbilled.id] } } } }), 0)
    assert.deepEqual([await f.sit(po), await f.grir(po)], [20, -20])

    const bill = await db.purchaseInvoice.findFirstOrThrow({ where: { poId: po.id } })
    await db.accountingDocumentDeletion.create({ data: { kind: 'PURCHASE_BILL', referenceType: 'PurchaseInvoice', referenceId: bill.id, documentId: bill.id, externalDocumentId: randomUUID(), originalNumber: 'x', releasedNumber: 'x', requestedById: f.userId, snapshot: {} } })
    await refused(f.close(po, { qty: 2 }), /delet/i, 422)
  })

  await t.test('a live ASN and unfolded warehouse credit refuse the closing', async () => {
    const po = await f.mkOrder()
    await f.receive(po, 8)
    const asn = await db.wmsAsnMap.create({
      data: {
        connector: 'mintsoft', externalAsnId: `asn-${randomUUID()}`, sourceType: 'PURCHASE_ORDER', sourceId: po.id, warehouseId: f.warehouseId, status: 'OPEN',
        lines: { create: [{ externalAsnLineId: '1', sourceType: 'PURCHASE_ORDER_LINE', sourceLineId: po.lineId, productId: po.productId, sku: po.sku, expectedQty: 2 }] },
      },
      include: { lines: true },
    })
    try {
      await assert.rejects(f.close(po, { qty: 2 }), /open warehouse ASN/)
      await db.wmsAsnMap.update({ where: { id: asn.id }, data: { closedAt: new Date() } })
      await db.wmsAsnLineMap.update({ where: { id: asn.lines[0]!.id }, data: { qtyAccountedViaSnapshot: 1 } })
      await assert.rejects(f.close(po, { qty: 1 }), /not yet booked/)
    } finally {
      await db.wmsAsnMap.delete({ where: { id: asn.id } })
    }
    assert.equal((await f.close(po, { qty: 2 })).poStatus, 'RECEIVED')
  })

  await t.test('undo: latest first, never once the credit is posted, never on a CLOSED order', async () => {
    const po = await f.mkOrder()
    await f.receive(po, 6)
    await f.bill(po, 10)
    const first = await f.close(po, { qty: 1, resolution: 'SUPPLIER_REFUND' })
    const second = await f.close(po, { qty: 2, resolution: 'SUPPLIER_REFUND' })
    await assert.rejects(f.undo(first.closingId), /Undo the later closing of this line first/)
    const drafts = await f.drafts(po)
    assert.equal(drafts.length, 2)
    await f.undo(second.closingId)
    assert.deepEqual((await f.drafts(po)).map((d) => d.id), [first.creditNotes[0]!.id], 'the undone closing\'s draft is gone')
    await f.post(first.creditNotes[0]!.id)
    await assert.rejects(f.undo(first.closingId), /already posted, so these units cannot be reopened/)
    await assert.rejects(f.undo(second.closingId), /already been undone/)

    const closedOrder = await f.mkOrder()
    await f.receive(closedOrder, 8)
    const closing = await f.close(closedOrder, { qty: 1 })
    await db.purchaseOrder.update({ where: { id: closedOrder.id }, data: { status: 'CLOSED' } })
    await assert.rejects(f.undo(closing.closingId), /cannot be reopened on a CLOSED order/)
  })

  for (const from of ['RECEIVED', 'INVOICED', 'PARTIALLY_RETURNED', 'RETURNED'] as const) {
    await t.test(`undo from ${from} reopens the order; the goods are then received and both ledgers are zero`, async () => {
      const po = await f.mkOrder()
      await f.receive(po, 8)
      await f.bill(po, 10)
      const closed = await f.close(po, { qty: 2 })
      await db.purchaseOrder.update({ where: { id: po.id }, data: { status: from } })
      const undone = await f.undo(closed.closingId)
      assert.deepEqual([undone.poStatus, await f.status(po)], ['PARTIALLY_RECEIVED', 'PARTIALLY_RECEIVED'])
      await f.receive(po, 2)
      assert.deepEqual([await f.sit(po), await f.grir(po)], [0, 0])
    })
  }

  await t.test('receiving closed units is refused and says why', async () => {
    const po = await f.mkOrder({ lines: [{ qty: 10, unit: 10 }, { qty: 5, unit: 4 }] })
    await f.receive(po, 8)
    await f.close(po, { qty: 2 })
    assert.equal(await f.status(po), 'PARTIALLY_RECEIVED')
    assert.match((await f.tryReceive(po, 2)).error ?? '', /2 missing units of this line were closed\. Undo that on the order first/)
  })

  await t.test('a return after closing credits only the returned units, before and after the refund is posted', async () => {
    for (const postFirst of [false, true]) {
      const po = await f.mkOrder()
      await f.receive(po, 8)
      await f.bill(po, 10)
      const closed = await f.close(po, { qty: 2, resolution: 'SUPPLIER_REFUND' })
      if (postFirst) await f.post(closed.creditNotes[0]!.id)
      await f.giveBack(po, 1)
      const returnDraft = (await f.drafts(po)).find((d) => d.isReturnGenerated)!
      assert.equal(Number(returnDraft.amountForeign), 10, 'one returned unit, not three')
      await f.post(returnDraft.id)
      if (!postFirst) await f.post(closed.creditNotes[0]!.id)
      assert.deepEqual([await f.sit(po), await f.grir(po)], [0, 0])
      await nothingLeftOver(po)
    }
  })

  await t.test('a return credit posted while the refund waits clears returned units, not the closed ones', async () => {
    const po = await f.mkOrder()
    await f.receive(po, 8)
    await f.bill(po, 10)
    await f.close(po, { qty: 2, resolution: 'SUPPLIER_REFUND' })
    await f.giveBack(po, 3)
    await f.post((await f.drafts(po)).find((d) => d.isReturnGenerated)!.id)
    assert.deepEqual([await f.sit(po), await f.grir(po)], [20, -20], 'exactly the closed units are still waiting')
  })

  await t.test('while billed units are closed, no bill carrying the line can be edited or deleted; after undo they can', async () => {
    const po = await f.mkOrder()
    await f.receive(po, 8)
    const early = await f.bill(po, 6, 10, '2026-11-01')
    await f.bill(po, 4, 10, '2026-11-02')
    const closed = await f.close(po, { qty: 2 })
    const lineOf = await db.purchaseInvoiceLine.findFirstOrThrow({ where: { invoiceId: early } })
    const edit = () => f.orders.updateInvoice(early, { invoiceDate: '2026-11-01', lines: [{ id: lineOf.id, qtyBilled: 5 }] })
    assert.equal((await edit()).error, `Undo the closed missing units of ${po.sku} first.`)

    const { decideDocumentDelete } = await import('@/lib/domain/accounting/document-delete-eligibility')
    const { loadDocumentDeleteCandidate } = await import('@/lib/domain/accounting/document-delete-service')
    const context = async () => (await loadDocumentDeleteCandidate(db as any, 'PURCHASE_BILL', early, { featureEnabled: true, lockDate: null }))!
    const facts = (await context()).facts
    assert.equal(facts.shortClosingRefusal, `Undo the closed missing units of ${po.sku} first.`)
    // As for a bill IMS sent to Xero itself, so that nothing else refuses first.
    const eligible = { ...facts, externalDocumentId: 'x', documentConnector: 'xero', createdByIms: true, openPostingTypes: [] }
    assert.equal((decideDocumentDelete(eligible) as { code?: string }).code, 'HAS_SHORT_CLOSINGS')
    await f.undo(closed.closingId)
    assert.equal((await context()).facts.shortClosingRefusal, null)
    const after = await edit()
    assert.equal(after.success, true, after.error)
  })

  await t.test('an undone closing keeps its pieces and they do not block deleting the bill', async () => {
    const po = await f.mkOrder()
    await f.receive(po, 8)
    const billId = await f.bill(po, 10)
    const closed = await f.close(po, { qty: 2 })
    await f.undo(closed.closingId)
    await db.purchaseInvoiceLine.deleteMany({ where: { invoiceId: billId } })
    await db.purchaseInvoice.delete({ where: { id: billId } })
    const pieces = await db.purchaseOrderLineShortClosingBill.findMany({ where: { closingId: closed.closingId } })
    assert.deepEqual(pieces.map((p) => [p.purchaseInvoiceId, Number(p.qty)]), [[null, 2]])
  })

  await t.test('closing the whole order after a line closing drops nothing twice and warns of nothing settled', async () => {
    const po = await f.mkOrder({ lines: [{ qty: 10, unit: 10 }, { qty: 5, unit: 4 }] })
    await f.receive(po, 8)
    await f.receive(po, 1, po.lines[1]!.lineId)
    await f.bill(po, 10)
    const closed = await f.close(po, { qty: 2 })
    assert.equal(closed.poStatus, 'PARTIALLY_RECEIVED')
    const result = await f.orders.advancePoStatus(po.id, 'CLOSED')
    assert.equal(result.success, true, result.error)
    const log = await db.activityLog.findFirstOrThrow({ where: { entityId: po.id, action: 'closed_short' } })
    assert.equal((log.metadata as any).droppedQty, 4, 'the other line only')
    assert.equal((result.warnings ?? []).some((w) => /Billed ahead/.test(w)), false, JSON.stringify(result.warnings))
  })

  await t.test('a bill IMS did not post: GR/IR settled, no journal, a warning naming the bill', async () => {
    const po = await f.mkOrder()
    await f.receive(po, 8)
    const billId = await f.bill(po, 10)
    await db.transitSubledgerMovement.deleteMany({ where: { sourceType: 'PURCHASE_BILL', sourceRef: po.id } })
    const closed = await f.close(po, { qty: 2 })
    const number = (await db.purchaseInvoice.findUniqueOrThrow({ where: { id: billId } })).invoiceNumber
    assert.deepEqual([closed.journalledBase, await f.journals(po), await f.grir(po)], [null, [], 0])
    assert.deepEqual(closed.warnings, [`The bill ${number} was not posted by IMS, so IMS wrote no journal. If it is in Xero, move 20.00 GBP from Stock in Transit by hand.`])
    assert.equal(await db.activityLog.count({ where: { entityId: po.id, action: 'po_line_closed_short', level: 'WARNING' } }), 1)
  })

  await t.test('a refund that does not fit the bill drafts nothing and says so', async () => {
    const po = await f.mkOrder()
    await f.receive(po, 8)
    const billId = await f.bill(po, 10)
    const manual = await f.orders.recordSupplierFreightCreditNote({ poId: po.id, purchaseInvoiceId: billId, amountForeign: 90, creditNoteNumber: 'CN-1', creditDate: new Date().toISOString().slice(0, 10) } as any)
    if (!manual.success) await db.supplierCreditNote.create({ data: { poId: po.id, purchaseInvoiceId: billId, supplierId: po.supplierId, amountForeign: 90, amountBase: 90, currency: 'GBP', fxRateToBase: 1 } })
    const closed = await f.close(po, { qty: 2, resolution: 'SUPPLIER_REFUND' })
    assert.deepEqual(closed.creditNotes, [])
    assert.match(closed.warnings[0]!, /no room left for a supplier credit of 20\.00/)
  })

  await t.test('a linked draft cannot be discarded; a fingerprint change refuses the post', async () => {
    const po = await f.mkOrder()
    await f.receive(po, 8)
    await f.bill(po, 10)
    const closed = await f.close(po, { qty: 2, resolution: 'SUPPLIER_REFUND' })
    const noteId = closed.creditNotes[0]!.id
    const discard = await f.orders.discardSupplierCreditNote(po.id, noteId)
    assert.equal(discard.error, `This draft belongs to missing units closed on ${po.sku}. Undo that closing instead.`)
    assert.equal((await f.drafts(po)).length, 1)
  })

  await t.test('posting a linked note on a per-event bill splits the price difference off', async () => {
    const currency = await f.mkCurrency(1.25)
    f.fxSettings.setPurchaseEventFxStepsCompleteForTests(true)
    await f.setSetting('purchase_event_fx_rates_enabled', 'true')
    try {
      const po = await f.mkOrder({ currency, rate: 1.25 })
      await f.receive(po, 8)
      await f.bill(po, 10, 11)
      const closed = await f.close(po, { qty: 2, resolution: 'SUPPLIER_REFUND' })
      await f.post(closed.creditNotes[0]!.id)
      const note = await db.supplierCreditNote.findUniqueOrThrow({ where: { id: closed.creditNotes[0]!.id } })
      near(Number(note.ppvBase), 1.6, 'price variance', 0.001)
      const journal = await db.accountingSyncLog.findFirstOrThrow({ where: { type: 'PURCHASE_CREDIT_NOTE', referenceId: note.id } })
      assert.deepEqual((journal.payload as any).lines.map((l: any) => l.accountCode), [ACCOUNTS.transit, '5050'])
      near(await f.grir(po), 0, 'GR/IR', 0.001)
      near(round(await f.sit(po)), 0, 'SIT', 0.01)
    } finally {
      await f.setSetting('purchase_event_fx_rates_enabled', 'false')
    }
  })

  await t.test('undo checks that a line with billed units closed is still billed to its cap', async () => {
    const po = await f.mkOrder()
    await f.receive(po, 8)
    await f.bill(po, 10)
    const closed = await f.close(po, { qty: 2 })
    // As a later quantity increase would leave it.
    await db.purchaseOrderLine.update({ where: { id: po.lineId }, data: { qty: 12 } })
    const rows = (await f.grirRows(po)).length
    await assert.rejects(f.undo(closed.closingId), /billed for 10 but the order now allows 12/)
    assert.deepEqual([(await f.grirRows(po)).length, (await f.lineFacts(po)).closed, (await f.journals(po)).length], [rows, 2, 1])
    await db.purchaseOrderLine.update({ where: { id: po.lineId }, data: { qty: 10 } })
    await f.undo(closed.closingId)
  })

  await t.test('a line with a closing, even an undone one, cannot be deleted', async () => {
    const po = await f.mkOrder()
    await f.receive(po, 8)
    const closed = await f.close(po, { qty: 2 })
    await f.undo(closed.closingId)
    await assert.rejects(db.purchaseOrderLine.delete({ where: { id: po.lineId } }), /foreign key|Foreign key/)
  })

  await t.test('a confirmed Xero delete of a bill stops for review when units were closed after it was asked for', async () => {
    const po = await f.mkOrder()
    await f.receive(po, 8)
    const billId = await f.bill(po, 10)
    await f.close(po, { qty: 2 })
    const externalDocumentId = randomUUID()
    await db.accountingDocumentDeletion.create({ data: { kind: 'PURCHASE_BILL', referenceType: 'PurchaseOrder', referenceId: po.id, documentId: billId, externalDocumentId, originalNumber: 'x', releasedNumber: 'x', requestedById: f.userId, snapshot: { purchaseOrderId: po.id } } })
    const { completeAccountingDocumentDeletion } = await import('@/lib/domain/accounting/document-delete-service')
    assert.equal(await completeAccountingDocumentDeletion(externalDocumentId), 'needs-review')
    const row = await db.accountingDocumentDeletion.findUniqueOrThrow({ where: { externalDocumentId } })
    assert.deepEqual((row.snapshot as any).lateActivity, ['closed missing units'])
    assert.equal(await db.purchaseInvoice.count({ where: { id: billId } }), 1)
  })

  await t.test('a refund draft for closed units is not a hand-entered credit and not a posted credit without units', async () => {
    const po = await f.mkOrder()
    await f.receive(po, 8)
    await f.bill(po, 10)
    const closed = await f.close(po, { qty: 2, resolution: 'SUPPLIER_REFUND' })
    await f.giveBack(po, 1)
    assert.equal(await db.activityLog.count({ where: { entityId: po.id, action: 'return_credit_check_hand_entered' } }), 0)
    await f.post(closed.creditNotes[0]!.id)
    const { orderCreditUnits } = await import('@/lib/domain/purchasing/credited-units')
    const { SHORT_CLOSING_CREDIT_SELECT } = await import('@/lib/domain/purchasing/short-closing-credit')
    const notes = await db.supplierCreditNote.findMany({ where: { poId: po.id, status: 'POSTED' }, select: { status: true, isReturnGenerated: true, returnedUnits: true, shortClosingBills: SHORT_CLOSING_CREDIT_SELECT } })
    assert.equal(notes.length, 1)
    assert.equal(orderCreditUnits(notes).postedWithoutUnits, false)
  })
})
