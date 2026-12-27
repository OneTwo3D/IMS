/* eslint-disable @typescript-eslint/no-explicit-any -- journal payloads and rows are asserted key by key */
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test from 'node:test'

import { shortClosingFixtures, type ShortOrder } from '../helpers/po-short-closing-fixtures.ts'

/**
 * RETURNS ON A BILL WITH MORE THAN ONE VAT RATE: the draft supplier credit takes the VAT of the returned units' own bill line, and posts
 * on that line's tax code. 10 ordered at 10.00 per line, all billed and received, unless said otherwise. GATED on RUN_DB_RETENTION_TESTS.
 */
const skip = process.env.RUN_DB_RETENTION_TESTS !== '1'

test('supplier returns on mixed-VAT bills', { skip }, async (t) => {
  const f = await shortClosingFixtures()
  const { db } = f
  const rates: string[] = []
  t.after(async () => { await f.cleanup(); await db.taxRate.deleteMany({ where: { id: { in: rates } } }).catch(() => {}) })

  const today = () => new Date().toISOString().slice(0, 10)
  const taxRate = async (rate: number, accountingTaxType: string, reverseCharge = false) => {
    const row = await db.taxRate.create({ data: { name: `rtn-${randomUUID().slice(0, 8)}`, rate, usedFor: 'PURCHASE', accountingTaxType, countryCode: 'GB', reverseCharge } })
    rates.push(row.id)
    return row
  }
  type Rate = Awaited<ReturnType<typeof taxRate>>
  /** One bill over an order line per entry of `goods`, and carriage of 50.00 where given; each bill line booked on its rate. */
  async function billOn(goods: Rate[], carriage?: Rate, options: { currency?: string; rate?: number } = {}) {
    const po = await f.mkOrder({ vat: 0.2, lines: goods.map(() => ({ qty: 10, unit: 10 })), ...options })
    const freight = carriage ? await db.freightCostLine.create({ data: { poId: po.id, description: 'carriage', amountForeign: 50, amountBase: 50, vatable: false } }) : null
    for (const line of po.lines) await f.receive(po, 10, line.lineId)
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
  const giveBack = async (po: ShortOrder, quantities: number[]) => {
    const result = await f.orders.returnPurchaseOrder(po.id, quantities.flatMap((qty, i) => (qty ? [{ poLineId: po.lines[i]!.lineId, qtyReturned: qty, warehouseId: f.warehouseId }] : [])), 'faulty', undefined, randomUUID(), 'CREDIT')
    assert.equal(result.success, true, result.error)
  }
  const newest = async (po: ShortOrder) => (await db.supplierCreditNote.findMany({ where: { poId: po.id }, orderBy: { createdAt: 'desc' } }))[0]!
  const sent = async (noteId: string) => {
    const log = await db.accountingSyncLog.findFirstOrThrow({ where: { referenceType: 'SupplierCreditNote', referenceId: noteId } })
    return (log.payload as any).lines.map((line: any) => [line.taxType, line.unitAmount]).sort()
  }
  const transitOf = async (noteId: string) => Number((await db.transitSubledgerMovement.findFirstOrThrow({ where: { idempotencyKey: `supplier-credit-note:${noteId}` } })).baseDelta)
  const statusOf = async (id: string) => (await db.supplierCreditNote.findUniqueOrThrow({ where: { id } })).status

  await t.test('goods at 20% with carriage without VAT: drafted at 24.00 and posted on the goods code', async () => {
    const { po } = await billOn([await taxRate(0.2, 'INPUT2')], await taxRate(0, 'NONE'))
    await giveBack(po, [2])
    const draft = await newest(po)
    assert.equal(Number(draft.amountForeign), 24)
    await f.post(draft.id)
    assert.deepEqual(await sent(draft.id), [['INPUT2', 24]])
    assert.equal(await transitOf(draft.id), -20)
  })

  await t.test('two lines at 20% and 5%: the one returned is credited and posted at its own rate', async () => {
    const { po } = await billOn([await taxRate(0.2, 'INPUT2'), await taxRate(0.05, 'RRINPUT')])
    await giveBack(po, [0, 2])
    const draft = await newest(po)
    assert.equal(Number(draft.amountForeign), 21)
    await f.post(draft.id)
    assert.deepEqual(await sent(draft.id), [['RRINPUT', 21]])
    assert.equal(await transitOf(draft.id), -20)
  })

  await t.test('units at two rates in one return: drafted at both rates, not posted, and it says why', async () => {
    const { po } = await billOn([await taxRate(0.2, 'INPUT2'), await taxRate(0.05, 'RRINPUT')])
    await giveBack(po, [2, 2])
    const draft = await newest(po)
    assert.equal(Number(draft.amountForeign), 45)
    const result = await f.orders.postSupplierCreditNote(draft.id)
    assert.equal(result.success, false)
    assert.match(result.error!, /supplier return/)
    assert.match(result.error!, /more than one VAT treatment/)
    assert.doesNotMatch(result.error!, /credit each line separately/)
    assert.equal(await statusOf(draft.id), 'DRAFT')
  })

  await t.test('a draft saved at the bill average keeps its amount and is not posted', async () => {
    const { po } = await billOn([await taxRate(0.2, 'INPUT2')], await taxRate(0, 'NONE'))
    await giveBack(po, [2])
    const old = await newest(po)
    await db.supplierCreditNote.update({ where: { id: old.id }, data: { amountForeign: '22.6667', amountBase: '22.6667' } })
    const refused = await f.orders.postSupplierCreditNote(old.id)
    assert.equal(refused.success, false, JSON.stringify(refused))
    assert.match(refused.error!, /does not match/)
    await giveBack(po, [2])
    const next = await newest(po)
    assert.equal(Number(next.amountForeign), 24)
    assert.equal(Number((await db.supplierCreditNote.findUniqueOrThrow({ where: { id: old.id } })).amountForeign), 22.6667)
    await f.post(next.id)
  })

  await t.test('a bill in EUR: the same VAT, and the base figures at the bill rate', async () => {
    const currency = await f.mkCurrency(1.25)
    const { po } = await billOn([await taxRate(0.2, 'INPUT2')], await taxRate(0, 'NONE'), { currency, rate: 1.25 })
    await giveBack(po, [2])
    const draft = await newest(po)
    assert.equal(Number(draft.amountForeign), 24)
    assert.equal(Number(draft.amountBase), 19.2)
    await f.post(draft.id)
    assert.deepEqual(await sent(draft.id), [['INPUT2', 24]])
    assert.equal(await transitOf(draft.id), -16)
  })

  await t.test('reverse-charge goods with carriage at 20%: the credit is all on the goods line', async () => {
    const { po, billId } = await billOn([await taxRate(0.2, 'REVERSECHARGES', true)], await taxRate(0.2, 'INPUT2'))
    await db.purchaseInvoice.update({ where: { id: billId }, data: { accountingInvoiceId: `xero-${randomUUID()}`, accountingInvoiceConnector: 'xero' } })
    await giveBack(po, [2])
    const draft = await newest(po)
    assert.equal(Number(draft.amountForeign), 20)
    await f.post(draft.id)
    assert.deepEqual(await sent(draft.id), [['REVERSECHARGES', 20]])
    assert.equal(await transitOf(draft.id), -20)
  })
})
