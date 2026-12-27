import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test from 'node:test'

import { shortClosingFixtures, type ShortOrder } from '../helpers/po-short-closing-fixtures.ts'

/**
 * THE ORDER PAGE FOR CLOSING MISSING UNITS, AT ITS EDGES: a credit note entered by hand on an order with closed units, a preview that
 * no longer matches what the close would do, what a repeat answers, and requests that arrive broken. GATED on RUN_DB_RETENTION_TESTS.
 */
const skip = process.env.RUN_DB_RETENTION_TESTS !== '1'
const NOTHING = { billedQty: 0, bills: [], drafts: [], writeOff: null, receivesOrder: false }

test('closing missing units from the order page: the edges', { skip }, async (t) => {
  const f = await shortClosingFixtures()
  const { db } = f
  t.after(async () => { f.actAs('ADMIN'); await f.cleanup() })
  const actions = await import('../../app/actions/po-short-closing.ts')
  type Resolution = 'SUPPLIER_REFUND' | 'WRITTEN_OFF'

  const preview = async (po: ShortOrder, qty: number, resolution: Resolution) => actions.previewPoShortClosing({ poLineId: po.lineId, qty, resolution })
  const shownFor = async (po: ShortOrder, qty: number, resolution: Resolution) => {
    const result = await preview(po, qty, resolution)
    assert.equal(result.success, true, JSON.stringify(result))
    return result.success ? result.preview : assert.fail()
  }
  const request = async (po: ShortOrder, qty: number, expectedMissing: number, resolution: Resolution) =>
    ({ requestId: randomUUID(), poLineId: po.lineId, qty, expectedMissing, resolution, shown: (await shownFor(po, qty, resolution)).shown })
  const close = async (po: ShortOrder, qty: number, expectedMissing: number, resolution: Resolution) =>
    actions.closePoShortUnits(await request(po, qty, expectedMissing, resolution))
  const ok = <T extends { success: boolean }>(result: T) => { assert.equal(result.success, true, JSON.stringify(result)); return result as Extract<T, { success: true }> }
  const refused = (result: { success: boolean; error?: string }, message: RegExp) => {
    assert.equal(result.success, false, JSON.stringify(result))
    assert.match(result.error ?? '', message)
  }
  const billedOrder = async (received = 8) => {
    const po = await f.mkOrder()
    await f.receive(po, received)
    return { po, billId: await f.bill(po, 10) }
  }
  const record = (po: ShortOrder, over: Partial<Parameters<typeof f.orders.recordSupplierFreightCreditNote>[0]> = {}) =>
    f.orders.recordSupplierFreightCreditNote({ poId: po.id, amountForeign: 20, ...over })
  const notes = (po: ShortOrder) => db.supplierCreditNote.count({ where: { poId: po.id } })
  const closings = (po: ShortOrder) => db.purchaseOrderLineShortClosing.count({ where: { poLine: { poId: po.id } } })
  const billNumber = async (id: string) => (await db.purchaseInvoice.findUniqueOrThrow({ where: { id } })).invoiceNumber!

  /** Two bills of 5 units each; the older one is entered last, so the closing and "the last bill entered" differ. */
  const twoBills = async () => {
    const po = await f.mkOrder()
    const newer = await f.bill(po, 5, 10, new Date().toISOString().slice(0, 10))
    const older = await f.bill(po, 5, 10, '2026-01-05')
    await f.receive(po, 8)
    return { po, newer, older }
  }

  await t.test('with two bills a credit note needs its bill, and the question covers the whole order', async () => {
    const { po, newer, older } = await twoBills()
    ok(await close(po, 2, 2, 'SUPPLIER_REFUND'))
    refused(await record(po), /more than one bill\. Choose which bill/)
    // The other bill than the one the closing drafted on: the question still comes, and names the bill and the draft.
    const asked = await record(po, { purchaseInvoiceId: older })
    assert.equal(asked.needsConfirmation, true, JSON.stringify(asked))
    assert.ok(asked.error!.includes(`Bill ${await billNumber(newer)}`), asked.error)
    assert.match(asked.error!, /draft credit note of GBP 20\.00 already exists on it\. Check that draft, and if it is this credit, post that one instead/)
    assert.equal(await notes(po), 1)
    ok(await record(po, { purchaseInvoiceId: older, notForClosedUnits: true }))
    assert.equal(await notes(po), 2)
  })

  await t.test('a posted refund asks nothing', async () => {
    const { po, billId } = await billedOrder()
    ok(await close(po, 2, 2, 'SUPPLIER_REFUND'))
    for (const draft of await f.drafts(po)) await f.post(draft.id)
    ok(await record(po, { purchaseInvoiceId: billId, amountForeign: 5 }))
  })

  await t.test('a credit note after a write-off is asked about', async () => {
    const { po, billId } = await billedOrder()
    ok(await close(po, 2, 2, 'WRITTEN_OFF'))
    const asked = await record(po, { purchaseInvoiceId: billId })
    assert.equal(asked.needsConfirmation, true, JSON.stringify(asked))
    assert.match(asked.error!, /written off as never arriving\. If this credit note is for them, undo the closing, then close them as supplier refund/)
    assert.equal(await notes(po), 0)
  })

  await t.test('the preview says when no journal will be written, and refuses what the close would refuse', async () => {
    for (const [key, off, on] of [['xero_sync_inventory_adjustment', 'off', 'submitted'], ['xero_sync_enabled', 'false', 'true']] as const) {
      const { po } = await billedOrder()
      await f.setSetting(key, off)
      try {
        const shown = await shownFor(po, 2, 'WRITTEN_OFF')
        assert.deepEqual([shown.writeOff?.posts, shown.writeOff?.amountBase], [false, 20], key)
        assert.match(shown.warnings.join(' '), /no journal will be written and 20\.00 GBP will stay in Stock in Transit/)
        const closed = ok(await close(po, 2, 2, 'WRITTEN_OFF'))
        assert.match(closed.warnings.join(' '), /no journal was written and 20\.00 GBP stays in Stock in Transit/)
        assert.deepEqual(await f.journals(po), [])
      } finally {
        await f.setSetting(key, on)
      }
    }
    const { po } = await billedOrder()
    await f.setSetting('xero_transit_account', '')
    try {
      refused(await preview(po, 2, 'WRITTEN_OFF'), /Stock in Transit account is not mapped/)
    } finally {
      await f.setSetting('xero_transit_account', '631')
    }
  })

  await t.test('a confirmation is refused when the close would now do something else', async () => {
    const stale = async (po: ShortOrder, resolution: Resolution, change: () => Promise<unknown>, restore: () => Promise<unknown> = async () => {}) => {
      const sent = await request(po, 2, 2, resolution)
      await change()
      try {
        const before = [await f.lineFacts(po), await closings(po), await notes(po), await f.journals(po), await f.grirRows(po)]
        refused(await actions.closePoShortUnits(sent), /has changed since it was shown, so nothing was saved/)
        assert.deepEqual([await f.lineFacts(po), await closings(po), await notes(po), await f.journals(po), await f.grirRows(po)], before)
      } finally {
        await restore()
      }
    }
    // Another account.
    const otherReason = await f.mkReason({ accountCode: '7777' })
    await stale((await billedOrder()).po, 'WRITTEN_OFF', () => f.setSetting('po_short_write_off_reason_id', otherReason.id), () => f.setSetting('po_short_write_off_reason_id', f.reason.id))
    // Posting switched off.
    await stale((await billedOrder()).po, 'WRITTEN_OFF', () => f.setSetting('xero_sync_inventory_adjustment', 'off'), () => f.setSetting('xero_sync_inventory_adjustment', 'submitted'))
    // A credit recorded in between leaves less room, so the draft would differ.
    const { po, billId } = await billedOrder()
    await stale(po, 'SUPPLIER_REFUND', async () => { ok(await record(po, { purchaseInvoiceId: billId, amountForeign: 95, notForClosedUnits: true })) })
    // A bill entered in between: units shown as not billed are billed now.
    const unbilled = await f.mkOrder()
    await f.receive(unbilled, 8)
    await stale(unbilled, 'WRITTEN_OFF', () => f.bill(unbilled, 10))
  })

  await t.test('a repeat gives the warnings again, and says when the closing has been undone', async () => {
    const { po, billId } = await billedOrder()
    ok(await record(po, { purchaseInvoiceId: billId, amountForeign: 95 }))
    const shown = await shownFor(po, 2, 'SUPPLIER_REFUND')
    assert.match(shown.warnings.join(' '), /so no credit note will be drafted/)
    assert.match(shown.warnings.join(' '), /do not close them as a supplier refund/)
    assert.doesNotMatch(shown.warnings.join(' '), /undo this closing/)
    const sent = await request(po, 2, 2, 'SUPPLIER_REFUND')
    const first = ok(await actions.closePoShortUnits(sent))
    assert.match(first.warnings.join(' '), /no credit note was drafted/)
    const again = ok(await actions.closePoShortUnits(sent))
    assert.deepEqual(again.warnings, first.warnings)
    const view = await actions.getPoShortClosingView(po.id)
    assert.deepEqual(view.closings.map((row) => [row.credit, row.draftCredits, row.notDrafted]), [['none', 0, [{ billNumber: await billNumber(billId), why: 'part_covered' }]]])
    ok(await actions.undoPoShortClosing({ requestId: randomUUID(), closingId: view.closings[0]!.id }))
    const after = ok(await actions.closePoShortUnits(sent))
    assert.match(after.notice, /has since been undone/)
    assert.equal(await closings(po), 1)
  })

  await t.test('the preview says when closing makes the order Received', async () => {
    const { po } = await billedOrder()
    assert.equal((await shownFor(po, 1, 'SUPPLIER_REFUND')).receivesOrder, false)
    assert.equal((await shownFor(po, 2, 'SUPPLIER_REFUND')).receivesOrder, true)
  })

  await t.test('a setting hint is offered only when the write-off reason is what is wrong', async () => {
    const { po } = await billedOrder()
    await f.setSetting('po_short_write_off_reason_id', '')
    try {
      assert.equal((await actions.getPoShortClosingView(po.id)).writeOffReasonMissing, true)
    } finally {
      await f.setSetting('po_short_write_off_reason_id', f.reason.id)
    }
    assert.equal((await actions.getPoShortClosingView(po.id)).writeOffReasonMissing, false)
  })

  await t.test('a broken request is refused in words and saves nothing', async () => {
    const { po } = await billedOrder()
    const good = await request(po, 1, 2, 'WRITTEN_OFF')
    type Sent = Parameters<typeof actions.closePoShortUnits>[0]
    const broken: Array<Partial<Record<keyof Sent, unknown>>> = [
      { expectedMissing: undefined }, { expectedMissing: Number.NaN }, { qty: Number.NaN }, { qty: Number.POSITIVE_INFINITY },
      { resolution: 'X' }, { shown: undefined }, { shown: NOTHING.drafts },
    ]
    for (const over of broken) {
      refused(await actions.closePoShortUnits({ ...good, ...over } as Sent), /nothing was saved/i)
    }
    refused(await actions.previewPoShortClosing({ poLineId: po.lineId, qty: Number.NaN, resolution: 'WRITTEN_OFF' }), /nothing was saved/i)
    refused(await actions.previewPoShortClosing({ poLineId: po.lineId, qty: 1, resolution: 'X' as Resolution }), /nothing was saved/i)
    assert.equal(await closings(po), 0)
  })
})
