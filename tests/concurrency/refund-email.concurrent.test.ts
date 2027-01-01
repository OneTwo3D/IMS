/**
 * The refund e-mail of a storefront order, from the paths that learn of a payment, against a real database: a refund that waits is not e-mailed,
 * recording its payment queues one, a WooCommerce refund that is linked or imported queues one per refund, and a repeat queues nothing.
 * The outbox rows are only read, never sent. No shop is contacted.
 */
import './scratch-database-setup'
import './no-warehouse-connected'

import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test from 'node:test'

import { mockRequestEnvironment, withCaseRefunds, RUN, type CaseRefundWorld } from './return-case-refund-fixtures'

mockRequestEnvironment()
const skip = !RUN && 'set RUN_DB_CONCURRENCY_TESTS=1'
const one = { lines: [5], layers: [{ wh: 'A' as const, qty: 5, cost: 4 }] }
const today = () => new Date().toISOString().slice(0, 10)
const KEYS = ['storefront_customer_email_enabled', 'storefront_customer_email_enabled_at']

type Deliver = (amount: number) => Promise<{ id: number; again: () => Promise<string> }>

/** The order as one of the shop's, with an address, and the e-mail switch on since two days ago. */
async function withShopOrder(w: CaseRefundWorld, body: (deliver: Deliver) => Promise<void>) {
  const orderId = Number.parseInt(randomUUID().replace(/\D/g, '').padEnd(8, '1').slice(0, 8), 10)
  const before = await w.db.setting.findMany({ where: { key: { in: KEYS } } })
  const values = ['true', new Date(Date.now() - 2 * 86_400_000).toISOString()]
  for (const [i, key] of KEYS.entries()) await w.db.setting.upsert({ where: { key }, create: { key, value: values[i]! }, update: { value: values[i]! } })
  await w.db.salesOrder.update({ where: { id: w.s.orderId }, data: { customerEmail: 'refund-mail@example.test' } })
  await w.db.shoppingOrderLink.create({ data: { orderId: w.s.orderId, connector: 'woocommerce', externalOrderId: String(orderId) } })
  const { syncWcRefund } = await import('@/lib/connectors/woocommerce/sync/refund-sync')
  try {
    await body(async (amount) => {
      const id = 1_000_000 + Math.floor(Math.random() * 900_000_000)
      const at = new Date(Date.now() - 60_000).toISOString().slice(0, 19)
      const refund = { id, parent_id: 1, date_created: at, date_created_gmt: at, amount: amount.toFixed(2), reason: 'typed in the shop', refunded_by: 1, refunded_payment: true, meta_data: [], line_items: [], shipping_lines: [], fee_lines: [] }
      const deliver = async () => (await syncWcRefund(orderId, refund as never, { db: w.db as never })).outcome
      assert.equal(await deliver(), 'applied')
      return { id, again: deliver }
    })
  } finally {
    await w.db.emailOutbox.deleteMany({ where: { referenceType: 'SalesOrder', referenceId: w.s.orderId } })
    await w.db.shoppingSyncLog.deleteMany({ where: { entityId: w.s.orderId } })
    await w.db.setting.deleteMany({ where: { key: { in: KEYS } } })
    for (const row of before) await w.db.setting.create({ data: { key: row.key, value: row.value } })
  }
}

const mails = (w: CaseRefundWorld) => w.db.emailOutbox.findMany({ where: { referenceType: 'SalesOrder', referenceId: w.s.orderId }, orderBy: { createdAt: 'asc' }, select: { kind: true, toEmail: true } })
const requested = async (w: CaseRefundWorld, units = 2) => {
  const caseId = await w.open('CANCEL', units)
  const made = await w.request(caseId)
  await w.post()
  return { caseId, refundId: made.refundId }
}

test('a waiting refund is not e-mailed; recording the payment queues one, and recording it again none', { skip, timeout: 300_000 }, async () => {
  await withCaseRefunds(one, (w) => withShopOrder(w, async () => {
    await w.batch()
    const { caseId, refundId } = await requested(w)
    assert.deepEqual(await mails(w), [])
    const { markCaseRefundPaid } = await import('@/lib/domain/returns/case-refund-payment')
    const pay = () => markCaseRefundPaid({ caseId, refundId, day: today(), reference: 'bank 1', actorId: null, paidIn: 'BANK' })
    await pay()
    assert.deepEqual(await mails(w), [{ kind: `STOREFRONT_REFUND:${refundId}`, toEmail: 'refund-mail@example.test' }])
    await pay()
    assert.equal((await mails(w)).length, 1)
  }))
})

test('the WooCommerce refund that pays a waiting refund queues one e-mail, delivered twice', { skip, timeout: 300_000 }, async () => {
  await withCaseRefunds(one, (w) => withShopOrder(w, async (deliver) => {
    await w.batch()
    const { refundId } = await requested(w)
    const { again } = await deliver(20)
    assert.equal(await again(), 'already-applied')
    assert.deepEqual((await mails(w)).map((m) => m.kind), [`STOREFRONT_REFUND:${refundId}`])
  }))
})

test('two WooCommerce refunds of one order are e-mailed once each; none while the switch is off', { skip, timeout: 300_000 }, async () => {
  await withCaseRefunds(one, (w) => withShopOrder(w, async (deliver) => {
    await w.batch()
    const first = await deliver(10)
    const second = await deliver(10)
    await first.again()
    await second.again()
    const refunds = await w.db.salesOrderRefund.findMany({ where: { orderId: w.s.orderId }, select: { id: true } })
    assert.deepEqual((await mails(w)).map((m) => m.kind).sort(), refunds.map((r) => `STOREFRONT_REFUND:${r.id}`).sort())
    assert.equal(refunds.length, 2)
    await w.db.setting.update({ where: { key: KEYS[0]! }, data: { value: 'false' } })
    await deliver(10)
    assert.equal((await mails(w)).length, 2)
  }))
})
