/**
 * The money of a return case's refund across the kinds of order: each order is refunded in two parts, each part paid, and the
 * ledger must end at zero. Against a real database and through the app's own refund action.
 */
import './scratch-database-setup'
import './no-warehouse-connected'

import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test from 'node:test'

import { assertFinished, FEE_NET, mockRequestEnvironment, REVERSE_CHARGE_CODE, withCaseRefunds, RUN, type CaseRefundWorld, type OrderMoney } from './return-case-refund-fixtures'

mockRequestEnvironment()
const skip = !RUN
const two = { lines: [2, 3], layers: [{ wh: 'A' as const, qty: 5, cost: 4 }] }
const n = (value: unknown) => Number(value ?? 0)
const r2 = (value: number) => Math.round(value * 100) / 100
const today = () => new Date().toISOString().slice(0, 10)

type Claim = { units: number[]; amounts?: Array<{ kind: 'SHIPPING' | 'FEE' | 'GOODWILL'; agreedNet: number; salesOrderLineId?: string | null }> }

/** An approved case: the units per order line are not to be sent. */
async function claim(w: CaseRefundWorld, { units, amounts }: Claim) {
  const { openReturnCase, approveReturnCase } = await import('@/lib/domain/returns/service')
  const opened = await openReturnCase({
    orderId: w.s.orderId, kind: 'UNKNOWN', idempotencyKey: randomUUID(), amounts,
    lines: units.flatMap((qty, index) => (qty > 0 ? [{ salesOrderLineId: w.lines[index]!, qty }] : [])),
  }, 'SUPPORT', new Date(), w.db)
  const rows = await w.db.returnCaseLine.findMany({ where: { caseId: opened.id }, select: { id: true } })
  await approveReturnCase(opened.id, { actorId: null, lines: rows.map((row) => ({ caseLineId: row.id, route: 'CANCEL' as const })) }, new Date(), w.db)
  return opened.id
}

const feeLineId = async (w: CaseRefundWorld) => (await w.db.salesOrderLine.findFirstOrThrow({ where: { orderId: w.s.orderId, wclcFeeKind: { not: null } }, select: { id: true } })).id
/** A shop order: its refunds raise a task for the shop, and stock is allocated only from warehouses that sync to the store. */
async function linkShop(w: CaseRefundWorld) {
  await w.db.shoppingOrderLink.create({ data: { orderId: w.s.orderId, connector: 'woocommerce', externalOrderId: String(1_000_000 + Math.floor(Math.random() * 900_000_000)) } })
  await w.db.warehouse.updateMany({ where: { id: { in: [w.warehouses.A, w.warehouses.B] } }, data: { syncToStore: true } })
}
const preview = async (caseId: string) => (await import('@/lib/domain/returns/case-refund')).previewCaseRefund(caseId)
const pay = async (caseId: string, refundId: string) =>
  (await import('@/lib/domain/returns/case-refund-payment')).markCaseRefundPaid({ caseId, refundId, day: today(), reference: 'bank', actorId: null, paidIn: 'BANK' })
const withdraw = async (caseId: string, refundId: string) => (await import('@/lib/domain/returns/case-refund-withdraw')).withdrawCaseRefund({ caseId, refundId, actorId: null })

type NoteLine = { quantity: number; unitAmount: number; taxType?: string | null }
const creditNoteRows = (w: CaseRefundWorld, refundId: string) => w.db.accountingSyncLog.findMany({ where: { referenceId: refundId, type: 'CREDIT_NOTE', status: { notIn: ['CANCELLED', 'FAILED'] } }, select: { payload: true } })
const noteLines = async (w: CaseRefundWorld, refundId: string) => (await creditNoteRows(w, refundId)).flatMap((row) => (row.payload as { lines?: NoteLine[] }).lines ?? [])
/** Net and gross of the credit note, each line at the rate of the tax code it posts under. */
async function noteTotals(w: CaseRefundWorld, refundId: string) {
  const rates = new Map((await w.db.taxRate.findMany({ where: { accountingTaxType: { not: null } }, select: { accountingTaxType: true, rate: true } })).map((row) => [row.accountingTaxType!, n(row.rate)]))
  const lines = await noteLines(w, refundId)
  const of = (line: NoteLine) => n(line.quantity) * n(line.unitAmount)
  return {
    net: r2(lines.reduce((sum, line) => sum + of(line), 0)),
    gross: r2(lines.reduce((sum, line) => sum + of(line) * (1 + (line.taxType === REVERSE_CHARGE_CODE ? 0 : rates.get(line.taxType ?? '') ?? 0)), 0)),
  }
}
const shopTask = async (w: CaseRefundWorld, refundId: string) => {
  const task = await w.db.wmsOperatorTask.findFirst({ where: { externalOrderId: refundId, reason: 'SHOP_REFUND_DUE' }, select: { payload: true } })
  return (task?.payload as { shopRefund?: { grossForeign: string | null; netForeign: string } } | undefined)?.shopRefund ?? null
}

/** Requests and pays one part: the figure on the page is the one the shop task asks for and the credit note carries. */
async function part(w: CaseRefundWorld, caseId: string, label: string, options: { withdrawFirst?: boolean; scheme?: boolean; vat: number }) {
  const shown = await preview(caseId)
  assert.equal(shown.warning, undefined, label)
  if (options.withdrawFirst) {
    const first = await w.request(caseId)
    await w.post()
    const gone = await withdraw(caseId, first.refundId)
    assert.ok(gone, label)
    await w.post()
    assert.equal((await preview(caseId)).grossForeign, shown.grossForeign, `${label}: asked again`)
  }
  const made = await w.request(caseId)
  await w.post()
  const stored = await w.db.salesOrderRefund.findUniqueOrThrow({ where: { id: made.refundId }, include: { lines: true } })
  const task = await shopTask(w, made.refundId)
  assert.ok(task, `${label}: a shop task`)
  assert.deepEqual([n(task.netForeign), task.grossForeign === null ? null : n(task.grossForeign)], [r2(n(stored.totalForeign)), n(shown.grossForeign)], `${label}: shop task`)
  await pay(caseId, made.refundId)
  await w.post()
  assert.ok((await creditNoteRows(w, made.refundId)).length > 0, `${label}: the credit note is queued`)
  if (!options.scheme) {
    assert.deepEqual(await noteTotals(w, made.refundId), { net: r2(n(stored.totalForeign)), gross: n(shown.grossForeign) }, `${label}: credit note`)
  }
  return { shown, stored, refundId: made.refundId }
}

const rows: Array<{ name: string; money: OrderMoney; withdraw?: boolean }> = [
  { name: 'VAT 20 %', money: { vat: 0.2 }, withdraw: true },
  { name: 'zero-rated', money: { vat: 0 } },
  { name: 'reverse charge', money: { reverseCharge: true } },
  { name: 'IOSS', money: { scheme: 'IOSS', vat: 0.21, currency: 'EUR', fx: 1.25 } },
  { name: 'EAS', money: { scheme: 'EAS', vat: 0.21, currency: 'EUR', fx: 1.25 } },
  { name: 'duty fee line', money: { vat: 0.2, feeLine: 'DUTY' } },
  { name: 'EU fee line', money: { vat: 0.2, feeLine: 'EU_FEE' } },
  { name: '20 % and 0 % lines, discount without a split per rate', money: { vat: 0.2, secondRate: 0, discount: 5 } },
  { name: '20 % and 0 % lines, discount split per rate', money: { vat: 0.2, secondRate: 0, discount: 5, splitDiscount: true } },
  { name: 'shipping', money: { vat: 0.2, shipping: 6 } },
  { name: 'EUR', money: { vat: 0.19, currency: 'EUR', fx: 1.17 } },
  { name: 'JPY', money: { vat: 0.1, currency: 'JPY', fx: 190 } },
]

for (const row of rows) {
  test(`[money matrix] ${row.name}: refunded in two paid parts, the ledger ends at zero`, { skip }, async () => {
    await withCaseRefunds({ ...two, ...row.money }, async (w) => {
      const { money } = row
      const vat = money.reverseCharge ? 0 : money.vat ?? 0
      await linkShop(w)
      await w.batch()
      const extras: NonNullable<Claim['amounts']> = []
      if (money.shipping) extras.push({ kind: 'SHIPPING', agreedNet: money.shipping })
      const fee = money.feeLine ? await feeLineId(w) : null
      if (fee) extras.push({ kind: 'FEE', agreedNet: FEE_NET, salesOrderLineId: fee })
      const options = { scheme: money.scheme !== undefined, vat }

      const first = await part(w, await claim(w, { units: [2, 0] }), `${row.name}, first part`, { ...options, withdrawFirst: row.withdraw })
      const second = await part(w, await claim(w, { units: [0, 3], amounts: extras }), `${row.name}, second part`, options)

      const order = await w.db.salesOrder.findUniqueOrThrow({ where: { id: w.s.orderId }, select: { totalForeign: true, taxForeign: true, totalBase: true, taxBase: true } })
      const sum = (values: number[]) => r2(values.reduce((total, value) => total + value, 0))
      const parts = [first, second]
      assert.deepEqual(
        [sum(parts.map((p) => n(p.stored.totalForeign))), sum(parts.map((p) => n(p.shown.grossForeign)))],
        [r2(n(order.totalForeign) - n(order.taxForeign)), r2(n(order.totalForeign))],
        `${row.name}: order currency`,
      )
      assert.equal(sum(parts.map((p) => n(p.stored.totalBase))), r2(n(order.totalBase) - n(order.taxBase)), `${row.name}: base currency`)

      if (money.reverseCharge) {
        for (const p of parts) assert.deepEqual([...new Set((await noteLines(w, p.refundId)).map((line) => line.taxType))], [REVERSE_CHARGE_CODE], row.name)
      }
      if (money.scheme) {
        for (const p of parts) {
          assert.notEqual(p.stored.schemeTreatedAt, null, row.name)
          assert.equal(n(p.stored.statedGrossForeign), n(p.shown.grossForeign), `${row.name}: stated gross`)
          assert.ok(p.stored.lines.every((line) => n(line.totalForeign) === 0 || line.postedTaxRate !== null), `${row.name}: rates stored`)
        }
      }
      if (fee) {
        const feeRows = second.stored.lines.filter((line) => line.salesOrderLineId === fee)
        assert.deepEqual(feeRows.map((line) => [n(line.qty), n(line.totalForeign)]), [[0, FEE_NET]], `${row.name}: the fee line, quantity 0`)
      }
      await assertFinished(w, { sent: 0, kept: 0, fx: money.fx, invoiced: n(order.totalForeign) - n(order.taxForeign) }, row.name)
    })
  })
}

test('[money matrix] goodwill over a 20 % line and a 0 % line: each part takes its line\'s code and the parts add up to what was agreed', { skip }, async () => {
  await withCaseRefunds({ ...two, vat: 0.2, secondRate: 0 }, async (w) => {
    await linkShop(w)
    await w.batch()
    const id = await claim(w, { units: [], amounts: [{ kind: 'GOODWILL', agreedNet: 10 }] })
    const made = await part(w, id, 'goodwill', { vat: 0.2 })
    const lines = await w.db.salesOrderLine.findMany({ where: { orderId: w.s.orderId }, select: { id: true, taxRate: { select: { accountingTaxType: true } } } })
    const codes = new Map(lines.map((line) => [line.id, line.taxRate!.accountingTaxType]))
    assert.equal(made.stored.lines.length, 2)
    for (const line of made.stored.lines) assert.equal(line.accountingTaxType, codes.get(line.salesOrderLineId!))
    assert.equal(r2(made.stored.lines.reduce((sum, line) => sum + n(line.totalForeign), 0)), 10)
    await assertFinished(w, { sent: 5, kept: 40 }, 'goodwill')
  })
})

test('[money matrix] an order that comes to nothing: each part is settled at once, no shop task is raised and the units are released', { skip }, async () => {
  await withCaseRefunds({ ...two, discount: 50 }, async (w) => {
    await linkShop(w)
    await w.batch()
    // (Such an order counts as refunded in full from its first refund, whatever the quantity: every reservation is let go then.)
    for (const units of [[2, 0], [0, 3]]) {
      const id = await claim(w, { units })
      const made = await w.request(id)
      await w.post()
      const stored = await w.db.salesOrderRefund.findUniqueOrThrow({ where: { id: made.refundId } })
      assert.deepEqual([n(stored.totalForeign), stored.paymentState], [0, null])
      assert.equal(await shopTask(w, made.refundId), null)
      assert.equal((await w.db.returnCase.findUniqueOrThrow({ where: { id } })).stage, 'CLOSED')
    }
    assert.equal((await w.stock()).reserved, 0)
    await assertFinished(w, { sent: 0, kept: 0, invoiced: 0 }, 'nothing')
  })
})
