/* eslint-disable @typescript-eslint/no-explicit-any -- action results are asserted key by key */
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test from 'node:test'

import { near, shortClosingFixtures, type ShortOrder } from '../helpers/po-short-closing-fixtures.ts'

/**
 * A SUPPLIER CREDIT NOTE POSTED BEFORE IT IS LINKED TO CLOSED MISSING UNITS was worked out without them. The link says what it really
 * took out of Stock in Transit against what the units are worth, and nothing when the two agree. 10 ordered at 10.00 per line, all billed,
 * 8 of the last line arrive and 2 are closed as supplier refund. GATED on RUN_DB_RETENTION_TESTS.
 */
const skip = process.env.RUN_DB_RETENTION_TESTS !== '1'

test('a posted credit note linked to closed units: the difference left in Stock in Transit', { skip }, async (t) => {
  const f = await shortClosingFixtures()
  const { db } = f
  const rates: string[] = []
  t.after(async () => {
    await db.poShortCreditRequest.deleteMany({ where: { createdById: f.userId } })
    await f.cleanup()
    await db.taxRate.deleteMany({ where: { id: { in: rates } } })
  })
  const actions = await import('../../app/actions/po-short-closing.ts')

  const taxRate = async (rate: number, accountingTaxType: string, reverseCharge = false) => {
    const row = await db.taxRate.create({ data: { name: `diff-${randomUUID().slice(0, 8)}`, rate, usedFor: 'PURCHASE', accountingTaxType, countryCode: 'GB', reverseCharge } })
    rates.push(row.id)
    return row
  }
  type Rate = Awaited<ReturnType<typeof taxRate>>
  const std = () => taxRate(0.2, 'INPUT2')
  const rc = () => taxRate(0.2, 'REVERSECHARGES', true)

  /** One bill over an order line per entry of `goods` (and carriage of 50.00 where given), each booked on its rate; 2 units of the last line closed. */
  async function closedOn(goods: Rate[], carriage?: Rate, options: { currency?: string; rate?: number; billUnit?: number; close?: boolean } = {}) {
    const po = await f.mkOrder({ vat: 0.2, lines: goods.map(() => ({ qty: 10, unit: 10 })), currency: options.currency, rate: options.rate })
    const freight = carriage ? await db.freightCostLine.create({ data: { poId: po.id, description: 'carriage', amountForeign: 50, amountBase: 50, vatable: false } }) : null
    for (const [index, line] of po.lines.entries()) await f.receive(po, index === goods.length - 1 ? 8 : 10, line.lineId)
    const result = await f.orders.createInvoice(po.id, {
      invoiceDate: new Date().toISOString().slice(0, 10), invoiceNumber: `INV-${randomUUID().slice(0, 8)}`,
      lines: [
        ...po.lines.map((line) => ({ kind: 'product' as const, poLineId: line.lineId, qtyBilled: 10, unitCostForeign: options.billUnit ?? 10 })),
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
    const lineId = po.lines[goods.length - 1]!.lineId
    if (options.close !== false) await f.close(po, { qty: 2, resolution: 'SUPPLIER_REFUND', lineId })
    return { po, billId: bill.id, lineId }
  }

  const loose = async (po: ShortOrder, billId: string, amount: number) => {
    const result = await f.orders.recordSupplierFreightCreditNote({ poId: po.id, purchaseInvoiceId: billId, amountForeign: amount, creditNoteNumber: `CN-${randomUUID().slice(0, 8)}`, requestId: randomUUID(), notForClosedUnits: true })
    assert.equal(result.success, true, result.error)
    return result.id!
  }
  const pieceOf = async (po: ShortOrder) => (await db.purchaseOrderLineShortClosingBill.findFirstOrThrow({ where: { closing: { poLine: { poId: po.id }, undoneAt: null } } })).id
  const link = async (po: ShortOrder, billId: string, noteId: string, requestId = randomUUID()) => {
    const result = await actions.linkOrDraftPoShortCredit({ requestId, poId: po.id, billId, pieceIds: [await pieceOf(po)], creditNoteId: noteId }) as any
    assert.equal(result.success, true, result.error)
    return result.warnings as string[]
  }
  const transitOf = async (noteId: string) => Number((await db.transitSubledgerMovement.findFirstOrThrow({ where: { idempotencyKey: `supplier-credit-note:${noteId}` } })).baseDelta)
  const about = (warnings: string[]) => warnings.filter((w) => /posted before it was linked/.test(w))

  type Case = { name: string; goods: () => Promise<Rate[]>; carriage?: () => Promise<Rate>; amount: number; unitsNet: number; says: RegExp[] | null }
  const cases: Case[] = [
    { name: '20% units beside reverse-charge goods', goods: async () => [await rc(), await std()], amount: 24, unitsNet: 20,
      says: [/1\.82 GBP too much was taken out of Stock in Transit/, /net 20\.00 GBP and VAT 4\.00 GBP, not net 21\.82 GBP and VAT 2\.18 GBP; remove its allocation to the bill first/] },
    { name: 'reverse-charge units beside 20% goods', goods: async () => [await std(), await rc()], amount: 20, unitsNet: 20,
      says: [/1\.82 GBP too little was taken out of Stock in Transit/, /net 20\.00 GBP and VAT 0\.00 GBP, not net 18\.18 GBP and VAT 1\.82 GBP/] },
    { name: '20% units with reverse-charge carriage', goods: async () => [await std()], carriage: rc, amount: 24, unitsNet: 20,
      says: [/1\.18 GBP too much was taken out of Stock in Transit/, /net 20\.00 GBP and VAT 4\.00 GBP, not net 21\.18 GBP and VAT 2\.82 GBP/] },
    { name: 'a fully standard-rated bill', goods: async () => [await std(), await std()], amount: 24, unitsNet: 20, says: null },
    { name: 'a fully reverse-charge bill', goods: async () => [await rc(), await rc()], amount: 20, unitsNet: 20, says: null },
  ]
  const expectSays = (warnings: string[], says: RegExp[] | null, label: string) => {
    if (!says) return assert.deepEqual(about(warnings), [], label)
    assert.equal(about(warnings).length, 1, `${label}: ${warnings.join(' | ')}`)
    for (const pattern of says) assert.match(about(warnings)[0]!, pattern, label)
    assert.doesNotMatch(about(warnings)[0]!, /only if it is absent/, `${label}: the note is there to be corrected`)
  }

  for (const c of cases) {
    await t.test(`${c.name}: posted then linked`, async () => {
      const { po, billId } = await closedOn(await c.goods(), await c.carriage?.())
      const noteId = await loose(po, billId, c.amount)
      await f.post(noteId)
      const posted = await transitOf(noteId)
      const requestId = randomUUID()
      const warnings = await link(po, billId, noteId, requestId)
      expectSays(warnings, c.says, c.name)
      if (!c.says) near(-posted, c.unitsNet, c.name, 0.01)
      assert.deepEqual(await link(po, billId, noteId, requestId), warnings, 'said again on a repeat')
      assert.equal(await transitOf(noteId), posted, 'nothing posted by the link')
    })
    await t.test(`${c.name}: linked then posted`, async () => {
      const { po, billId } = await closedOn(await c.goods(), await c.carriage?.())
      const noteId = await loose(po, billId, c.amount)
      const requestId = randomUUID()
      assert.deepEqual(about(await link(po, billId, noteId, requestId)), [])
      await f.post(noteId)
      near(-(await transitOf(noteId)), c.unitsNet, c.name, 0.01)
      assert.deepEqual(about(await link(po, billId, noteId, requestId)), [], 'nor on a repeat after posting')
    })
  }

  await t.test('chosen while closing: the preview and the close say the same figure; a note of another amount is not measured', async () => {
    const { po, billId, lineId } = await closedOn([await rc(), await std()], undefined, { close: false })
    const noteId = await loose(po, billId, 24)
    const other = await loose(po, billId, 5)
    await f.post(noteId)
    await f.post(other)
    const preview = await actions.previewPoShortClosing({ poLineId: lineId, qty: 2, resolution: 'SUPPLIER_REFUND' }) as any
    assert.equal(preview.success, true, preview.error)
    const offered = Object.fromEntries(preview.preview.linkable[0].notes.map((n: any) => [n.id, n.warning]))
    assert.match(offered[noteId], /1\.82 GBP too much was taken out of Stock in Transit/)
    assert.equal(offered[other], null)
    const closed = await actions.closePoShortUnits({ requestId: randomUUID(), poLineId: lineId, qty: 2, expectedMissing: 2, resolution: 'SUPPLIER_REFUND', linkCreditNoteIds: [noteId], shown: preview.preview.shown }) as any
    assert.equal(closed.success, true, closed.error)
    assert.deepEqual(about(closed.warnings), [offered[noteId]])
  })

  await t.test('part of the units missing is linked: measured against those units only', async () => {
    const { po, billId, lineId } = await closedOn([await rc(), await std()], undefined, { close: false })
    const noteId = await loose(po, billId, 12)
    await f.post(noteId)
    await f.close(po, { qty: 1, resolution: 'SUPPLIER_REFUND', lineId })
    expectSays(await link(po, billId, noteId), [/0\.91 GBP too much/, /net 10\.00 GBP and VAT 2\.00 GBP, not net 10\.91 GBP and VAT 1\.09 GBP/], 'one of two')
  })

  await t.test('linked, closing undone, linked again, then posted: nothing to say', async () => {
    const { po, billId, lineId } = await closedOn([await rc(), await std()])
    const noteId = await loose(po, billId, 24)
    assert.deepEqual(about(await link(po, billId, noteId)), [])
    const closing = await db.purchaseOrderLineShortClosing.findFirstOrThrow({ where: { poLine: { poId: po.id }, undoneAt: null } })
    await f.undo(closing.id)
    await f.close(po, { qty: 2, resolution: 'SUPPLIER_REFUND', lineId })
    assert.deepEqual(about(await link(po, billId, noteId)), [])
    await f.post(noteId)
    near(-(await transitOf(noteId)), 20, 'transit', 0.01)
  })

  await t.test('a foreign bill at one rate: the difference in base currency, the lines of the note in its own', async () => {
    const currency = await f.mkCurrency(1.25)
    const { po, billId } = await closedOn([await rc(), await std()], undefined, { currency, rate: 1.25 })
    const noteId = await loose(po, billId, 24)
    await f.post(noteId)
    expectSays(await link(po, billId, noteId), [/1\.46 GBP too much/, new RegExp(`net 20\\.00 ${currency} and VAT 4\\.00 ${currency}, not net 21\\.82 ${currency} and VAT 2\\.18 ${currency}`)], 'EUR')
  })

  await t.test('per-event rates, billed above the order price: the real difference, and none when there is none', async () => {
    const currency = await f.mkCurrency(1.25)
    f.fxSettings.setPurchaseEventFxStepsCompleteForTests(true)
    await f.setSetting('purchase_event_fx_rates_enabled', 'true')
    try {
      const options = { currency, rate: 1.25, billUnit: 11 }
      const rows: Array<{ goods: Rate[]; amount: number; says: RegExp[] | null }> = [
        { goods: [await rc(), await std()], amount: 26.4, says: [/3\.20 GBP too much was taken out/, new RegExp(`net 22\\.00 ${currency} and VAT 4\\.40 ${currency}, not net 24\\.00 ${currency} and VAT 2\\.40 ${currency}`), /debit Stock in Transit 1\.60 GBP, credit the purchase price variance account/] },
        // The two faults cancel on Stock in Transit: the VAT on the note is still wrong.
        { goods: [await std(), await rc()], amount: 22, says: [/Stock in Transit is right, but the VAT on the note is not\./, new RegExp(`net 22\\.00 ${currency} and VAT 0\\.00 ${currency}, not net 20\\.00 ${currency} and VAT 2\\.00 ${currency}`), /debit Stock in Transit 1\.60 GBP, credit the purchase price variance account/] },
        { goods: [await std(), await std()], amount: 26.4, says: [/1\.60 GBP too much was taken out/, /debit Stock in Transit 1\.60 GBP, credit the purchase price variance account/] },
      ]
      for (const row of rows) {
        const { po, billId } = await closedOn(row.goods, undefined, options)
        const noteId = await loose(po, billId, row.amount)
        await f.post(noteId)
        expectSays(await link(po, billId, noteId), row.says, `per event ${row.amount}`)
        const before = await closedOn(row.goods, undefined, options)
        const linked = await loose(before.po, before.billId, row.amount)
        assert.deepEqual(about(await link(before.po, before.billId, linked)), [])
        await f.post(linked)
        near(-(await transitOf(linked)), 16, 'linked first leaves the order value', 0.02)
      }
    } finally {
      await f.setSetting('purchase_event_fx_rates_enabled', 'false')
    }
  })

  await t.test('a reverse-charge bill whose lines store no VAT: no net is made up', async () => {
    const { po, billId } = await closedOn([await rc(), await rc()], undefined, { close: false })
    const noteId = await loose(po, billId, 24)
    await f.post(noteId)
    await db.purchaseInvoiceLine.updateMany({ where: { invoiceId: billId }, data: { taxRateValue: null, taxReverseCharge: null, taxType: null, taxRateId: null } })
    await f.close(po, { qty: 2, resolution: 'SUPPLIER_REFUND', lineId: po.lines[1]!.lineId })
    const warnings = await link(po, billId, noteId)
    expectSays(warnings, [/does not record the VAT of their line, so IMS cannot work out what the note should have posted/], 'no VAT stored')
    assert.doesNotMatch(about(warnings)[0]!, /net \d/)
  })

  await t.test('credit note posting off: nothing where the order of linking cannot matter, and no false GR/IR variance', async () => {
    await f.setSetting('xero_sync_enabled', 'false')
    try {
      for (const [name, goods, amount] of [['reverse charge', [await rc()], 20], ['standard rated', [await std()], 24], ['mixed', [await rc(), await std()], 24]] as const) {
        for (const order of ['posted then linked', 'linked then posted'] as const) {
          const label = `${name}, ${order}`
          const { po, billId } = await closedOn([...goods])
          const noteId = await loose(po, billId, amount)
          if (order === 'posted then linked') await f.post(noteId)
          const requestId = randomUUID()
          const warnings = await link(po, billId, noteId, requestId)
          if (order === 'linked then posted') {
            await f.post(noteId)
            assert.deepEqual(about(await link(po, billId, noteId, requestId)), [], `${label}: repeated after posting`)
          }
          assert.equal(await db.transitSubledgerMovement.count({ where: { sourceRef: noteId } }), 0, 'nothing sent')
          if (name === 'mixed' && order === 'posted then linked') {
            expectSays(warnings, [/IMS has no record of sending it to the accounting system\. Look for it there and enter it if it is missing/, /net 20\.00 GBP and VAT 4\.00 GBP, taking 20\.00 GBP out of Stock in Transit/], label)
            assert.doesNotMatch(about(warnings)[0]!, /by hand/)
          } else assert.deepEqual(about(warnings), [], label)
          // A mixed note posted before it was linked was spread over the bill, and the GR/IR record keeps what was posted.
          if (name !== 'mixed') {
            near(await f.variance(po), 0, `variance, ${label}`)
            const rows = (await f.grirRows(po)).filter((row) => row.idempotencyKey.startsWith('grir:short-refund'))
            near(rows.reduce((sum, row) => sum + Number(row.baseDelta), 0), 20, `GR/IR, ${label}`)
          }
        }
      }
    } finally {
      await f.setSetting('xero_sync_enabled', 'true')
    }
  })
})
