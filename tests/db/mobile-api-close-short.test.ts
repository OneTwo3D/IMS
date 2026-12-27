/* eslint-disable @typescript-eslint/no-explicit-any -- response bodies are asserted key by key */
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test from 'node:test'

import { ACCOUNTS, shortClosingFixtures, type ShortOrder } from '../helpers/po-short-closing-fixtures.ts'

/**
 * SCANNER API, CLOSING MISSING UNITS of a purchase order line (POST pos/lines/:poLineId/short with SUPPLIER_REFUND or WRITTEN_OFF),
 * against a real database. The arithmetic is tests/db/po-line-short-closing; this is who may, what the scanner is told, what a repeat
 * answers, and what it does about a credit note nobody linked. GATED on RUN_DB_RETENTION_TESTS.
 */
const skip = process.env.RUN_DB_RETENTION_TESTS !== '1'

test('scanner API: closing missing units', { skip }, async (t) => {
  const f = await shortClosingFixtures()
  const { db } = f
  t.after(async () => { await f.cleanup() })
  const { call, mkDevice, signIn, mkWarehouse } = f.mobile
  const route = async (path: string) => import(`../../app/api/mobile/v1/${path}/route.ts`)
  const short = await route('pos/lines/[poLineId]/short')
  const incomplete = await route('pos/incomplete')
  const meta = await route('meta')
  const { closingDraftedCredit } = f.service

  /** A scanner with a signed-in operator of this role. */
  const scanner = async (role: 'ADMIN' | 'WAREHOUSE' | 'FINANCE' | 'MANAGER', signedIn = true) => {
    const device = await mkDevice({ role })
    if (signedIn) await signIn(device.deviceId, device.user.id)
    return device
  }
  const admin = await scanner('ADMIN')
  const manager = await scanner('MANAGER')
  const warehouse = await scanner('WAREHOUSE')
  const finance = await scanner('FINANCE')
  const unsigned = await scanner('ADMIN', false)
  const noPin = await mkDevice({ role: 'ADMIN', requirePin: false })

  type Body = Record<string, unknown>
  // `qtyMissing` is what the scanner showed: 2 on the usual order.
  const body = (resolution: string, qty = 2, extra: Body = {}) =>
    ({ requestId: randomUUID(), qty, resolution, ...(resolution === 'COMING_LATER' ? {} : { qtyMissing: 2 }), ...extra })
  const post = (lineId: string, payload: Body, token = admin.token) => call(short.POST, token, { body: payload, params: { poLineId: lineId } })
  const error = (res: { status: number; body: any }) => [res.status, res.body.error?.code]
  const listed = async (po: ShortOrder) => ((await call(incomplete.GET, admin.token)).body.items as any[]).filter((item) => item.poId === po.id)
  const closings = (po: ShortOrder) => db.purchaseOrderLineShortClosing.findMany({ where: { poLine: { poId: po.id } }, orderBy: { seq: 'asc' } })
  /** Everything a closing writes, to show a call wrote nothing. */
  const written = async (po: ShortOrder) => [
    (await closings(po)).length, await f.lineFacts(po), await f.status(po), (await f.drafts(po)).length, (await f.journals(po)).length,
    (await f.grirRows(po)).length, await db.activityLog.count({ where: { entityId: po.id, action: { startsWith: 'po_line_closed' } } }),
  ]
  /** 10 ordered at 10.00, 8 arrived, `billed` billed. */
  const seed = async (billed = 10, options: Parameters<typeof f.mkOrder>[0] = {}) => {
    const po = await f.mkOrder(options)
    await f.receive(po, 8)
    if (billed) await f.bill(po, billed)
    return po
  }
  const handNote = async (po: ShortOrder, amount: number, status: 'DRAFT' | 'POSTED' = 'DRAFT') => {
    const bill = await db.purchaseInvoice.findFirstOrThrow({ where: { poId: po.id } })
    return db.supplierCreditNote.create({
      data: {
        poId: po.id, purchaseInvoiceId: bill.id, supplierId: po.supplierId, reference: `HAND-${randomUUID().slice(0, 8)}`, amountForeign: amount, amountBase: amount,
        currency: 'GBP', fxRateToBase: 1, status, createdBy: f.userId,
      },
    })
  }

  await t.test('meta.shortResolutions: closing for Admin and Manager after a PIN sign-in, write-off only with a usable reason', async () => {
    const of = async (token: string) => (await call(meta.GET, token)).body.shortResolutions
    const all = ['COMING_LATER', 'SUPPLIER_REFUND', 'WRITTEN_OFF']
    assert.deepEqual([await of(admin.token), await of(manager.token)], [all, all])
    assert.deepEqual([await of(warehouse.token), await of(unsigned.token), await of(noPin.token)], [['COMING_LATER'], ['COMING_LATER'], ['COMING_LATER']])
    assert.deepEqual(await of(finance.token), [])
    // Whether closing can be offered at all follows the scanner's PIN setting, not who is signed in.
    const offered = async (token: string) => (await call(meta.GET, token)).body.shortClosing
    assert.deepEqual([await offered(admin.token), await offered(warehouse.token), await offered(unsigned.token), await offered(noPin.token)], [true, true, true, false])
    const adds = await f.mkReason({ direction: 'ADDS' })
    for (const value of ['', adds.id]) {
      await f.setSetting('po_short_write_off_reason_id', value)
      assert.deepEqual(await of(admin.token), ['COMING_LATER', 'SUPPLIER_REFUND'], value)
    }
    await f.setSetting('po_short_write_off_reason_id', f.reason.id)
    assert.deepEqual(await of(admin.token), all)
  })

  await t.test('only the person behind a PIN with both permissions closes; everyone else writes nothing', async () => {
    const po = await seed()
    const before = await written(po)
    for (const resolution of ['SUPPLIER_REFUND', 'WRITTEN_OFF']) {
      assert.deepEqual(error(await post(po.lineId, body(resolution), unsigned.token)), [403, 'pin_required'], resolution)
      // Signed in, but the sign-in has run out.
      const stale = await scanner('ADMIN', false)
      await signIn(stale.deviceId, stale.user.id, 31 * 60_000)
      assert.deepEqual(error(await post(po.lineId, body(resolution), stale.token)), [403, 'pin_required'], resolution)
      for (const [who, token] of [['warehouse', warehouse.token], ['finance', finance.token], ['no PIN scanner of an Admin', noPin.token]]) {
        assert.deepEqual(error(await post(po.lineId, body(resolution), token)), [403, 'forbidden'], `${resolution}, ${who}`)
      }
      // A Warehouse operator on a scanner an Admin paired.
      await signIn(admin.deviceId, warehouse.user.id)
      assert.deepEqual(error(await post(po.lineId, body(resolution))), [403, 'forbidden'], `${resolution}, warehouse operator`)
      await signIn(admin.deviceId, admin.user.id)
    }
    assert.deepEqual(await written(po), before)
    // "Coming later" needs neither.
    assert.equal((await post(po.lineId, body('COMING_LATER'), warehouse.token)).status, 200)
  })

  await t.test('supplier refund: the answer, the draft, the order received, the line gone, the person in the activity log', async () => {
    const po = await seed()
    assert.equal((await listed(po))[0].qtyShort, '2')
    const payload = body('SUPPLIER_REFUND', 2, { note: '  Box was short ' })
    const res = await post(po.lineId, payload, manager.token)
    assert.equal(res.status, 200, JSON.stringify(res.body))
    const [row] = await closings(po)
    assert.deepEqual(res.body, {
      requestId: payload.requestId,
      closing: { id: row!.id, resolution: 'SUPPLIER_REFUND', qty: '2', billedQty: '2', creditNoteDrafted: true, undone: false },
    })
    assert.deepEqual([row!.source, row!.note, row!.createdById], ['SCANNER', 'Box was short', manager.user.id])
    assert.deepEqual((await f.drafts(po)).map((d) => Number(d.amountForeign)), [20])
    assert.equal(await f.status(po), 'RECEIVED')
    assert.deepEqual(await listed(po), [])
    const entry = await db.activityLog.findFirstOrThrow({ where: { entityId: po.id, action: 'po_line_closed_short' } })
    assert.equal(entry.userId, manager.user.id)
    assert.deepEqual([(entry.metadata as any).source, (entry.metadata as any).scanner?.operator], ['SCANNER', true])

    const after = await written(po)
    // The same answer to a repeat: from anyone, also with no sign-in and after the order has changed.
    for (const token of [manager.token, unsigned.token, warehouse.token]) {
      const again = await post(po.lineId, payload, token)
      assert.deepEqual([again.status, again.body], [200, res.body])
    }
    assert.deepEqual(await written(po), after)

    // The same id for something else.
    const other = await seed()
    for (const [line, changed] of [
      [po.lineId, { qty: 1 }], [po.lineId, { resolution: 'WRITTEN_OFF' }], [po.lineId, { resolution: 'COMING_LATER' }], [po.lineId, { note: 'other' }],
      [other.lineId, {}],
    ] as const) {
      assert.deepEqual(error(await post(line, { ...payload, ...changed })), [409, 'conflict'], JSON.stringify(changed))
    }
    assert.equal((await closings(other)).length, 0)

    await f.undo(row!.id)
    const undone = await post(po.lineId, payload)
    assert.deepEqual([undone.status, undone.body], [200, { ...res.body, closing: { ...res.body.closing, undone: true } }])
    assert.equal((await closings(po)).length, 1, 'not closed again')
    assert.equal((await f.lineFacts(po)).closed, 0)
  })

  await t.test('written off, one unit at a time: the line stays with one, then the order is received', async () => {
    const po = await seed()
    const first = await post(po.lineId, body('WRITTEN_OFF', 1))
    assert.deepEqual([first.status, first.body.closing.billedQty, first.body.closing.creditNoteDrafted], [200, '1', false], JSON.stringify(first.body))
    assert.equal(await f.status(po), 'PARTIALLY_RECEIVED')
    assert.equal((await listed(po))[0].qtyShort, '1')
    assert.equal((await post(po.lineId, body('WRITTEN_OFF', 1, { qtyMissing: 1 }))).status, 200)
    assert.equal(await f.status(po), 'RECEIVED')
    assert.deepEqual((await f.journals(po)).map((j) => [j.debit, j.credit, j.amount]), [[ACCOUNTS.writeOff, ACCOUNTS.transit, 10], [ACCOUNTS.writeOff, ACCOUNTS.transit, 10]])
    assert.deepEqual([await f.sit(po), await f.grir(po)], [0, 0])
  })

  await t.test('units the supplier had not billed: no draft, nothing posted', async () => {
    const po = await seed(0)
    const res = await post(po.lineId, body('SUPPLIER_REFUND'))
    assert.deepEqual([res.status, res.body.closing.billedQty, res.body.closing.creditNoteDrafted], [200, '0', false], JSON.stringify(res.body))
    assert.deepEqual(await f.drafts(po), [])
    assert.equal(await f.status(po), 'RECEIVED')
  })

  await t.test('each refusal: its status and code, and nothing is written', async () => {
    const refused = async (po: ShortOrder, payload: Body, expected: [number, string], message: RegExp, line = po.lineId) => {
      const before = await written(po)
      const res = await post(line, payload)
      assert.deepEqual(error(res), expected, `${message}: ${JSON.stringify(res.body)}`)
      assert.match(res.body.error.message, message)
      assert.deepEqual(await written(po), before, String(message))
    }
    const po = await seed()
    await refused(po, body('WRITTEN_OFF'), [404, 'not_found'], /not found/, 'nope')
    await refused(po, body('WRITTEN_OFF', 3), [409, 'changed'], /Only 2 are still missing/)
    await refused(po, body('WRITTEN_OFF', 1.00001), [400, 'invalid'], /not valid/)

    await f.setSetting('po_short_write_off_reason_id', '')
    await refused(po, body('WRITTEN_OFF'), [422, 'refused'], /No write-off reason is set/)
    const inactive = await f.mkReason({ active: false })
    await f.setSetting('po_short_write_off_reason_id', inactive.id)
    await refused(po, body('WRITTEN_OFF'), [422, 'refused'], /is inactive/)
    await f.setSetting('po_short_write_off_reason_id', f.reason.id)

    // The journal is owed and cannot be written.
    await f.setSetting('xero_transit_account', '')
    await refused(po, body('WRITTEN_OFF'), [422, 'refused'], /Stock in Transit account is not mapped/)
    await f.setSetting('xero_transit_account', ACCOUNTS.transit)

    for (const status of ['PO_SENT', 'INVOICED', 'CLOSED', 'RECEIVED'] as const) {
      await db.purchaseOrder.update({ where: { id: po.id }, data: { status } })
      await refused(po, body('SUPPLIER_REFUND'), [422, 'refused'], /part received/)
    }
    await db.purchaseOrder.update({ where: { id: po.id }, data: { status: 'PARTIALLY_RECEIVED', type: 'FREIGHT' } })
    await refused(po, body('SUPPLIER_REFUND'), [422, 'refused'], /not a goods order/)
    await db.purchaseOrder.update({ where: { id: po.id }, data: { type: 'GOODS' } })

    const bill = await db.purchaseInvoice.findFirstOrThrow({ where: { poId: po.id } })
    const deletion = await db.accountingDocumentDeletion.create({ data: { kind: 'PURCHASE_BILL', referenceType: 'PurchaseInvoice', referenceId: bill.id, documentId: bill.id, externalDocumentId: randomUUID(), originalNumber: 'x', releasedNumber: 'x', requestedById: f.userId, snapshot: {} } })
    await refused(po, body('SUPPLIER_REFUND'), [422, 'refused'], /delet/i)
    await db.accountingDocumentDeletion.delete({ where: { id: deletion.id } })

    const asn = await db.wmsAsnMap.create({
      data: {
        connector: 'mintsoft', externalAsnId: `${f.run}-asn-${randomUUID()}`, sourceType: 'PURCHASE_ORDER', sourceId: po.id, warehouseId: f.warehouseId, status: 'OPEN', // wms-connector-boundary-ok: a test fixture row, not a core flow branch
        lines: { create: [{ externalAsnLineId: `${f.run}-asnl-${randomUUID()}`, sourceType: 'PURCHASE_ORDER_LINE', sourceLineId: po.lineId, productId: po.productId, sku: po.sku, expectedQty: '2' }] },
      },
    })
    await refused(po, body('SUPPLIER_REFUND'), [422, 'refused'], /open warehouse ASN/)
    await db.wmsAsnMap.delete({ where: { id: asn.id } })

    // The scanner's own: where the order goes.
    const inactiveWarehouse = await mkWarehouse('off', { active: false })
    await db.purchaseOrder.update({ where: { id: po.id }, data: { destinationWarehouseId: inactiveWarehouse.id } })
    await refused(po, body('SUPPLIER_REFUND'), [422, 'refused'], /not active/)
    const external = await mkWarehouse('wms')
    const connection = await db.wmsConnection.create({ data: { connector: 'mintsoft', label: `${f.run} wms`, baseUrl: 'https://wms.example.invalid' } }) // wms-connector-boundary-ok: a test fixture row, not a core flow branch
    const binding = await db.externalWmsBinding.create({ data: { connectionId: connection.id, connector: 'mintsoft', warehouseId: external.id, externalWarehouseId: `${f.run}-wms`, active: true } }) // wms-connector-boundary-ok: a test fixture row, not a core flow branch
    try {
      await db.purchaseOrder.update({ where: { id: po.id }, data: { destinationWarehouseId: external.id } })
      await refused(po, body('SUPPLIER_REFUND'), [422, 'refused'], /external warehouse system/)
    } finally {
      await db.externalWmsBinding.delete({ where: { id: binding.id } })
      await db.wmsConnection.delete({ where: { id: connection.id } })
    }
    await db.purchaseOrder.update({ where: { id: po.id }, data: { destinationWarehouseId: f.warehouseId } })
    assert.equal((await post(po.lineId, body('SUPPLIER_REFUND'))).status, 200, 'and with everything back it closes')
  })

  await t.test('one requestId belongs to one write: a note, a receipt, a closing on the page', async () => {
    const po = await seed()
    const note = body('COMING_LATER')
    assert.equal((await post(po.lineId, note)).status, 200)
    assert.deepEqual(error(await post(po.lineId, { ...note, resolution: 'WRITTEN_OFF', qtyMissing: 2 })), [409, 'conflict'])
    const onPage = await f.close(po, { qty: 1 })
    const page = await db.purchaseOrderLineShortClosing.findUniqueOrThrow({ where: { id: onPage.closingId } })
    assert.deepEqual(error(await post(po.lineId, { requestId: page.requestId, qty: 1, resolution: 'WRITTEN_OFF', qtyMissing: 1 })), [409, 'conflict'], 'a closing made on the page')
    assert.deepEqual(error(await post(po.lineId, { requestId: page.requestId, qty: 1, resolution: 'COMING_LATER' })), [409, 'conflict'])
    assert.equal((await closings(po)).length, 1)
  })

  await t.test('a credit note nobody linked: no second draft, no write-off of billed units; the page takes over', async () => {
    for (const status of ['DRAFT', 'POSTED'] as const) {
      const po = await seed()
      const note = await handNote(po, 20, status)
      const before = await written(po)
      const writeOff = await post(po.lineId, body('WRITTEN_OFF'))
      assert.deepEqual(error(writeOff), [422, 'refused'], JSON.stringify(writeOff.body))
      assert.match(writeOff.body.error.message, new RegExp(`may already pay for these units \\(${note.reference}\\)`))
      assert.deepEqual(await written(po), before)

      const payload = body('SUPPLIER_REFUND')
      const res = await post(po.lineId, payload)
      assert.deepEqual([res.status, res.body.closing.billedQty, res.body.closing.creditNoteDrafted], [200, '2', false], JSON.stringify(res.body))
      assert.equal(await db.supplierCreditNote.count({ where: { poId: po.id } }), 1, 'only the note a person entered')
      const [row] = await closings(po)
      assert.equal(row!.warnings.length, 1)
      assert.match(row!.warnings[0]!, /no credit note was drafted from the scanner/)

      // The page links it (or drafts): the repeat still says what closing did.
      const piece = await db.purchaseOrderLineShortClosingBill.findFirstOrThrow({ where: { closingId: row!.id } })
      await f.service.linkOrDraftShortCredit({ requestId: randomUUID(), poId: po.id, billId: piece.purchaseInvoiceId!, pieceIds: [piece.id], creditNoteId: note.id, userId: f.userId })
      assert.deepEqual((await post(po.lineId, payload)).body, res.body)
    }

    // Unbilled units have nothing to settle, whatever notes there are.
    const unbilled = await seed(8)
    await handNote(unbilled, 5)
    const res = await post(unbilled.lineId, body('WRITTEN_OFF'))
    assert.deepEqual([res.status, res.body.closing.billedQty], [200, '0'], JSON.stringify(res.body))

    // Nor does a return's own credit note: it is for returned units.
    const returned = await seed()
    const own = await handNote(returned, 5)
    await db.supplierCreditNote.update({ where: { id: own.id }, data: { isReturnGenerated: true } })
    const drafted = await post(returned.lineId, body('SUPPLIER_REFUND'))
    assert.deepEqual([drafted.status, drafted.body.closing.creditNoteDrafted], [200, true], JSON.stringify(drafted.body))

    // The draft of an earlier closing is linked to its units, so it holds nothing back.
    const po = await seed()
    for (let i = 0; i < 2; i++) {
      const closed = await post(po.lineId, body('SUPPLIER_REFUND', 1, { qtyMissing: 2 - i }))
      assert.deepEqual([closed.status, closed.body.closing.creditNoteDrafted], [200, true], JSON.stringify(closed.body))
    }
    assert.equal((await f.drafts(po)).length, 2)
  })

  await t.test('only a loose note on a bill of the closed line, or on no bill, holds the draft back', async () => {
    /** Line 1 billed on two bills (6 then 4) and line 2 on its own: 8 of line 1 arrived. */
    const twoLines = async () => {
      const po = await f.mkOrder({ lines: [{ qty: 10, unit: 10 }, { qty: 5, unit: 4 }] })
      await f.receive(po, 8)
      const first = await f.bill(po, 6, 10, '2026-12-01')
      const last = await f.bill(po, 4, 10, '2026-12-02')
      const other = await f.bill(po, 5, 4, undefined, po.lines[1]!.lineId)
      return { po, first, last, other }
    }
    const loose = (po: ShortOrder, purchaseInvoiceId: string | null, status: 'DRAFT' | 'POSTED' = 'POSTED') => db.supplierCreditNote.create({
      data: { poId: po.id, purchaseInvoiceId, supplierId: po.supplierId, reference: `HAND-${randomUUID().slice(0, 8)}`, amountForeign: 5, amountBase: 5, currency: 'GBP', fxRateToBase: 1, status, createdBy: f.userId },
    })

    const elsewhere = await twoLines()
    await loose(elsewhere.po, elsewhere.other)
    const drafted = await post(elsewhere.po.lineId, body('SUPPLIER_REFUND'))
    assert.deepEqual([drafted.status, drafted.body.closing?.creditNoteDrafted], [200, true], JSON.stringify(drafted.body))
    const writtenOff = await twoLines()
    await loose(writtenOff.po, writtenOff.other)
    assert.equal((await post(writtenOff.po.lineId, body('WRITTEN_OFF'))).status, 200)

    // The bill the units are taken from, another bill of the same line, and no bill at all.
    for (const where of ['last', 'first', 'none'] as const) {
      const held = await twoLines()
      const note = await loose(held.po, where === 'none' ? null : held[where])
      const refused = await post(held.po.lineId, body('WRITTEN_OFF'))
      assert.deepEqual(error(refused), [422, 'refused'], where)
      assert.match(refused.body.error.message, new RegExp(note.reference!), where)
      const res = await post(held.po.lineId, body('SUPPLIER_REFUND'))
      assert.deepEqual([res.status, res.body.closing?.creditNoteDrafted], [200, false], `${where}: ${JSON.stringify(res.body)}`)
    }
  })

  await t.test('qtyMissing: required to close, and a part of a line is not closed twice', async () => {
    const po = await f.mkOrder()
    await f.receive(po, 6)
    await f.bill(po, 10)
    const shown = async () => {
      const [item] = await listed(po)
      return Number(item.qtyShort) - Number(item.qtyAwaitingReplacement)
    }
    assert.equal(await shown(), 4)
    for (const resolution of ['SUPPLIER_REFUND', 'WRITTEN_OFF']) {
      for (const qtyMissing of [undefined, null, '4', -1, 4.00001]) {
        const res = await post(po.lineId, { requestId: randomUUID(), qty: 2, resolution, qtyMissing })
        assert.deepEqual(error(res), [400, 'invalid'], `${resolution} ${qtyMissing}`)
      }
    }
    assert.equal((await closings(po)).length, 0)
    // Not needed, and not read, for "coming later".
    assert.equal((await post(po.lineId, { requestId: randomUUID(), qty: 4, resolution: 'COMING_LATER', qtyMissing: 'x' })).status, 200)

    for (const resolution of ['WRITTEN_OFF', 'SUPPLIER_REFUND']) {
      const line = await f.mkOrder()
      await f.receive(line, 6)
      await f.bill(line, 10)
      const payload = body(resolution, 2, { qtyMissing: 4 })
      const first = await post(line.lineId, payload)
      assert.equal(first.status, 200, JSON.stringify(first.body))
      // A second manager, or the same app under a new id, still showing 4.
      const second = await post(line.lineId, body(resolution, 2, { qtyMissing: 4 }), manager.token)
      assert.deepEqual(error(second), [409, 'changed'], JSON.stringify(second.body))
      assert.deepEqual([(await closings(line)).length, (await f.journals(line)).length, (await f.drafts(line)).length],
        resolution === 'WRITTEN_OFF' ? [1, 1, 0] : [1, 0, 1], resolution)
      // The same id still gets the first answer, whatever figure it names now.
      for (const qtyMissing of [4, 2, 0]) {
        const again = await post(line.lineId, { ...payload, qtyMissing })
        assert.deepEqual([again.status, again.body], [200, first.body], String(qtyMissing))
      }
    }
  })

  await t.test('qtyMissing leaves an owed replacement out, to the fourth decimal', async () => {
    const po = await f.mkOrder()
    await f.receive(po, 7.6543)
    await f.giveBack(po, 1.1111, 'REPLACEMENT')
    const [item] = await listed(po)
    assert.deepEqual([item.qtyShort, item.qtyAwaitingReplacement], ['3.4568', '1.1111'])
    for (const qtyMissing of [3.4568, 2.3455, 2.3459]) {
      const res = await post(po.lineId, body('SUPPLIER_REFUND', 1, { qtyMissing }))
      assert.deepEqual(error(res), [409, 'changed'], String(qtyMissing))
    }
    assert.equal((await closings(po)).length, 0)
    const res = await post(po.lineId, body('SUPPLIER_REFUND', 2.3457, { qtyMissing: 2.3457 }))
    assert.deepEqual([res.status, res.body.closing?.qty], [200, '2.3457'], JSON.stringify(res.body))
  })

  await t.test('a value that rounds to nothing drafts no note, and the answer says so', async () => {
    const po = await f.mkOrder({ unit: 0.002 })
    await f.receive(po, 8)
    await f.bill(po, 10)
    const payload = body('SUPPLIER_REFUND')
    const res = await post(po.lineId, payload)
    assert.deepEqual([res.status, res.body.closing?.billedQty, res.body.closing?.creditNoteDrafted], [200, '2', false], JSON.stringify(res.body))
    assert.deepEqual(await f.drafts(po), [])
    assert.deepEqual((await post(po.lineId, payload)).body, res.body)
  })

  await t.test('whether closing drafted a note, from what the closing keeps', () => {
    const noRoom = 'Bill INV-1 has no room left for a supplier credit of 20.00 GBP (its credit notes already cover it), so no credit note was drafted for it.'
    const of = (nets: number[], warnings: string[], resolution: 'SUPPLIER_REFUND' | 'WRITTEN_OFF' = 'SUPPLIER_REFUND') =>
      closingDraftedCredit({
        resolution, currency: 'GBP', warnings, poLineId: 'line',
        bills: nets.map((netForeign) => ({ netForeign, purchaseInvoice: { subtotalForeign: 100, taxForeign: 20, totalForeign: 120, lines: [] } as never })),
      })
    assert.deepEqual([of([20], []), of([20, 10], [noRoom]), of([20], [noRoom]), of([0], []), of([], []), of([20], [], 'WRITTEN_OFF'), of([0.004], []), of([0.005], [])],
      [true, true, false, false, false, false, false, true])
  })
})
