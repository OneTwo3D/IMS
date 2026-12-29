import './scratch-database-setup'
import assert from 'node:assert/strict'
import test, { mock } from 'node:test'
import { openShopRefundRig, shopRefundScenario } from './shop-refund-fixtures'

/**
 * THE CREDIT NOTE THAT CLOSES AN ORDER TOTALS WHAT IS LEFT OF THE INVOICE, against a real Postgres and through the app's own refund action and
 * accounting hand-off. Four lines of 20.83 + 4.16 VAT, order 99.96. The Xero transport is never reached; only the stored tax-rate list is doubled.
 */
const session = { user: { id: '00000000-0000-4000-8000-0000000000c9', role: 'ADMIN', name: 'closing', email: 'closing@example.invalid' } }
const permitted = async () => session
mock.module('next/cache', { namedExports: { revalidatePath: () => undefined, revalidateTag: () => undefined } })
mock.module('@/lib/auth/server', { namedExports: { requirePermission: permitted, requireInternalUser: permitted, requireRole: permitted, requireFreshPermission: permitted, requireApiAuth: permitted, requireAuth: permitted } })
mock.module('@/lib/auth', { namedExports: { auth: async () => session } })
const rateOf = (type: string) => (type === 'OUTPUT2' ? 20 : null)
mock.module('@/lib/connectors/xero/tax-rate-lookup', { namedExports: { loadStoredXeroRateOf: async () => ({ ok: true, rateOf }) } })

const skip = process.env.RUN_DB_CONCURRENCY_TESTS !== '1'
const ROUNDING = 'xero_rounding_difference_account'

test.after(async () => {
  if (skip) return
  const { db } = await import('@/lib/db')
  // A user row left behind makes the shared scratch database look like an installed one, and every later file refuses to run.
  await db.activityLog.deleteMany({ where: { userId: session.user.id } })
  await db.user.deleteMany({ where: { id: session.user.id } })
  await db.$disconnect()
})

type CreditPayload = { orderTotal?: number; closingTarget?: unknown; lines: Array<{ quantity: number; unitAmount: number; taxType: string }> }

/** `orderTotal`: what the posted invoice was told to total (rounding on); absent: it posted line by line (100.00 here). `refunds`: how many of the lines each refund takes. */
async function creditNotesOf(options: { orderTotal?: number; refunds: number[]; roundingAccount?: string }): Promise<CreditPayload[]> {
  const rig = await openShopRefundRig()
  const s = await shopRefundScenario(rig, { lines: [1, 1, 1, 1] })
  const { db } = s
  const D = (value: number) => new rig.Prisma.Decimal(String(value))
  const previous = await db.setting.findUnique({ where: { key: ROUNDING } })
  let rateId: string | null = null
  try {
    const account = options.roundingAccount ?? '860'
    await db.setting.upsert({ where: { key: ROUNDING }, create: { key: ROUNDING, value: account }, update: { value: account } })
    await db.user.upsert({ where: { id: session.user.id }, create: { id: session.user.id, email: session.user.email, name: 'closing', passwordHash: 'x' }, update: {} })
    rateId = (await db.taxRate.create({ data: { name: `closing 20 ${s.orderId}`, rate: D(0.2), accountingTaxType: 'OUTPUT2' }, select: { id: true } })).id
    await db.salesOrderLine.updateMany({ where: { orderId: s.orderId }, data: { taxRateId: rateId, unitPriceForeign: D(20.83), unitPriceBase: D(20.83), totalForeign: D(20.83), totalBase: D(20.83), taxForeign: D(4.16), taxBase: D(4.16) } })
    await db.salesOrder.update({ where: { id: s.orderId }, data: { subtotalForeign: D(83.32), subtotalBase: D(83.32), taxForeign: D(16.64), taxBase: D(16.64), totalForeign: D(99.96), totalBase: D(99.96) } })
    const order = await db.salesOrder.findUniqueOrThrow({ where: { id: s.orderId }, select: { accountingInvoiceId: true } })
    await db.accountingSyncLog.create({
      data: {
        connector: 'xero', type: 'SALES_INVOICE', status: 'SYNCED', referenceType: 'SalesOrder', referenceId: s.orderId, externalTransactionId: order.accountingInvoiceId,
        payload: { lines: s.lines.map(() => ({ description: 'sh', quantity: 1, unitAmount: 20.83, accountCode: '4000', taxType: 'OUTPUT2' })), lineAmountsIncludeTax: false, ...(options.orderTotal === undefined ? {} : { orderTotal: options.orderTotal }) },
      },
    })
    const actions = await import('@/app/actions/sales')
    const { INTERNAL_ACTION_BYPASS } = await import('@/lib/internal-action-bypass')
    const payloads: CreditPayload[] = []
    const seen: string[] = []
    let taken = 0
    for (const count of options.refunds) {
      const lines = s.lines.slice(taken, (taken += count)).map((lineId) => ({ lineId, productId: s.productId, description: 'sh', qty: 1, totalBase: 20.83, totalForeign: 20.83 }))
      const result = await actions.createRefund(s.orderId, lines, 'Customer refund', undefined, { internalBypassToken: INTERNAL_ACTION_BYPASS })
      assert.equal(result.success, true, `refund: ${result.error}`)
      const made = await db.salesOrderRefund.findFirstOrThrow({ where: { orderId: s.orderId, id: { notIn: seen } }, select: { id: true } })
      seen.push(made.id)
      const row = await db.accountingSyncLog.findFirstOrThrow({ where: { type: 'CREDIT_NOTE', referenceId: made.id }, select: { payload: true } })
      payloads.push(row.payload as unknown as CreditPayload)
    }
    return payloads
  } finally {
    // The queued credit notes have outbox jobs, which nothing else removes: a job left behind is picked up by a later file's runner.
    const refundIds = (await db.salesOrderRefund.findMany({ where: { orderId: s.orderId }, select: { id: true } })).map((r) => r.id)
    const rows = await db.accountingSyncLog.findMany({ where: { referenceId: { in: [s.orderId, ...refundIds] } }, select: { id: true } })
    for (const row of rows) await db.integrationOutbox.deleteMany({ where: { payloadJson: { path: ['accountingSyncLogId'], equals: row.id } } })
    await db.accountingSyncLog.deleteMany({ where: { referenceId: s.orderId } })
    await s.clean()
    if (rateId) await db.taxRate.deleteMany({ where: { id: rateId } })
    await db.setting.deleteMany({ where: { key: ROUNDING } })
    if (previous) await db.setting.create({ data: { key: previous.key, value: previous.value } })
  }
}

/** What Xero holds for each credit note: the writer's own planner and predictor. */
async function xeroTotals(payloads: CreditPayload[]): Promise<number> {
  const { planXeroRoundingLine, predictXeroDocumentTotal } = await import('@/lib/connectors/xero/write-path')
  let sum = 0
  for (const p of payloads) {
    const adjustment = planXeroRoundingLine({ lines: p.lines, lineAmountsIncludeTax: false, rateOf, account: '860', orderTotal: p.orderTotal ?? null, what: 't' })
    const total = predictXeroDocumentTotal([...p.lines, ...(adjustment ? [{ quantity: 1, unitAmount: Number(adjustment.UnitAmount), taxType: 'NONE' }] : [])], false, rateOf)
    assert.ok(total.ok)
    sum += total.total.toNumber()
  }
  return Math.round(sum * 100) / 100
}

test('rounding on: four single-unit credit notes come to the invoice\'s 99.96, the last told what is left', { skip, timeout: 300_000 }, async () => {
  const notes = await creditNotesOf({ orderTotal: 99.96, refunds: [1, 1, 1, 1] })
  assert.deepEqual(notes.map((n) => n.orderTotal ?? null), [null, null, null, 24.96])
  assert.equal(await xeroTotals(notes), 99.96)
})

test('rounding off: the invoice says 100.00 and so does one credit note for all four lines', { skip, timeout: 300_000 }, async () => {
  // Posted line by line, both documents already agree: no target is carried.
  const notes = await creditNotesOf({ refunds: [4] })
  assert.equal(notes[0]!.orderTotal, undefined)
  assert.equal(await xeroTotals(notes), 100)
})

test('rounding on, one refund of everything, and two then two: the credit notes come to 99.96', { skip, timeout: 300_000 }, async () => {
  for (const refunds of [[4], [2, 2]]) assert.equal(await xeroTotals(await creditNotesOf({ orderTotal: 99.96, refunds })), 99.96, refunds.join('+'))
})

test('no Rounding account: posts as it did, with no target', { skip, timeout: 300_000 }, async () => {
  const notes = await creditNotesOf({ orderTotal: 99.96, refunds: [1, 1, 1, 1], roundingAccount: '' })
  assert.deepEqual(notes.map((n) => [n.orderTotal ?? null, n.closingTarget ?? null]), [[null, null], [null, null], [null, null], [null, null]])
})
