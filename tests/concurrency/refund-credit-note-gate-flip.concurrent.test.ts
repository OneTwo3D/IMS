import './scratch-database-setup' // FIRST: refuses to load unless the scratch DB was verified
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test, { mock } from 'node:test'
import { config } from 'dotenv'

import { INTEGRATION_PLUGIN_SETTING_KEYS } from '../../lib/integration-plugin-keys.ts'

/**
 * CREDIT-NOTE POSTING SWITCHED ON WHILE A REFUND IS BEING RECORDED, through the real `createRefund` and `retryRefundAccounting`.
 *
 * Whether the posted-VAT fence runs is decided before the refund transaction; the credit note is queued after it commits. A switch from off to on
 * between the two must not queue a credit note the fence never saw: it stays owed, and Retry Accounting (which runs the fence) queues it.
 *
 * The switch is flipped by wrapping the REAL refund-service functions: the setting changes after the transaction returns, before the hand-off.
 * No Xero call is made: the queue writes a row and nothing posts.
 */
const RUN = process.env.RUN_DB_CONCURRENCY_TESTS === '1'
const skip = !RUN && 'set RUN_DB_CONCURRENCY_TESTS=1'
const CREDIT_NOTE_KEY = 'xero_sync_credit_note'

let switchOnAfterTransaction = false
/** The later window: after the obligation ledger has read "posting is off", before the credit note would be queued. */
let switchOnAfterLedgerOpened = false

async function load() {
  config({ path: '.env.local', quiet: true })
  config({ quiet: true })
  mock.module('../../lib/domain/sales/post-refund-release.ts', { namedExports: { releaseReservationsAfterRefund: async () => undefined } })
  mock.module('next/cache', { namedExports: { revalidatePath: () => {}, revalidateTag: () => {}, unstable_cache: (fn: unknown) => fn } })
  const realAuth = await import('../../lib/auth/server.ts')
  mock.module('../../lib/auth/server.ts', { namedExports: { ...realAuth, requirePermission: async () => ({ user: { id: 'cn-gate-test' } }), requireFreshPermission: async () => ({ user: { id: 'cn-gate-test' } }), freshAuthFailureResult: () => null } })
  const { db } = await import('../../lib/db/index.ts')
  const flip = async <T,>(run: Promise<T>): Promise<T> => {
    const result = await run
    if (switchOnAfterTransaction) await db.setting.update({ where: { key: CREDIT_NOTE_KEY }, data: { value: 'draft' } })
    return result
  }
  const real = await import('../../lib/domain/sales/refund-service.ts')
  mock.module('../../lib/domain/sales/refund-service.ts', {
    namedExports: {
      ...real,
      createSalesOrderRefund: (...args: Parameters<typeof real.createSalesOrderRefund>) => flip(real.createSalesOrderRefund(...args)),
      retrySalesOrderRefundAccounting: (...args: Parameters<typeof real.retrySalesOrderRefundAccounting>) => flip(real.retrySalesOrderRefundAccounting(...args)),
    },
  })
  const realLedger = await import('../../lib/domain/sales/refund-accounting-obligations.ts')
  mock.module('../../lib/domain/sales/refund-accounting-obligations.ts', {
    namedExports: {
      ...realLedger,
      openRefundAccountingObligationLedger: async (...args: Parameters<typeof realLedger.openRefundAccountingObligationLedger>) => {
        const ledger = await realLedger.openRefundAccountingObligationLedger(...args)
        if (switchOnAfterLedgerOpened) await db.setting.update({ where: { key: CREDIT_NOTE_KEY }, data: { value: 'draft' } })
        return ledger
      },
    },
  })
  const [actions, bypass, { getBaseCurrencyCode }] = await Promise.all([
    import('../../app/actions/sales.ts'), import('../../lib/internal-action-bypass.ts'), import('../../lib/base-currency.ts'),
  ])
  return { db, createRefund: actions.createRefund, retry: actions.retryRefundAccounting, bypass: bypass.INTERNAL_ACTION_BYPASS, baseCurrency: await getBaseCurrencyCode() }
}

test('a credit note switched on mid-refund is not queued without its VAT check: it stays owed until Retry Accounting queues it', { skip }, async (t) => {
  const deps = await load()
  const { db } = deps
  const { Prisma } = await import('../../app/generated/prisma/client.ts')
  const settings: Record<string, string> = {
    [INTEGRATION_PLUGIN_SETTING_KEYS.xero]: 'true', xero_sync_enabled: 'true', [CREDIT_NOTE_KEY]: 'off', xero_sync_sales_invoice: 'off',
    xero_sales_account: '200', xero_shipping_account: '260', xero_discount_account: '270',
  }
  const before = new Map((await db.setting.findMany({ where: { key: { in: Object.keys(settings) } } })).map((row) => [row.key, row.value]))
  for (const [key, value] of Object.entries(settings)) await db.setting.upsert({ where: { key }, create: { key, value }, update: { value } })
  const suffix = randomUUID().slice(0, 8)
  const money = (value: string) => new Prisma.Decimal(value)
  const rate = await db.taxRate.create({ data: { name: `CN gate ${suffix}`, rate: money('0.20'), usedFor: 'SALES', accountingTaxType: `CNG_${suffix}`, active: true } })
  const order = await db.salesOrder.create({
    data: {
      orderNumber: `CNG-${suffix}`, status: 'SHIPPED', currency: deps.baseCurrency, fxRateToBase: money('1'), pricesIncludeVat: false, taxRateName: rate.name, taxRatePercent: money('0.20'),
      subtotalForeign: money('100'), subtotalBase: money('100'), taxForeign: money('20'), taxBase: money('20'), totalForeign: money('120'), totalBase: money('120'),
      lines: { create: [{ description: 'Widget', qty: money('1'), unitPriceForeign: money('100'), unitPriceBase: money('100'), taxForeign: money('20'), taxBase: money('20'), totalForeign: money('100'), totalBase: money('100'), taxRateId: rate.id }] },
    },
    select: { id: true, lines: { select: { id: true } } },
  })
  t.after(async () => {
    const ids = (await db.salesOrderRefund.findMany({ where: { orderId: order.id }, select: { id: true } })).map((r) => r.id)
    await db.accountingSyncLog.deleteMany({ where: { referenceId: { in: [...ids, order.id] } } })
    await db.salesOrderRefundLine.deleteMany({ where: { refund: { orderId: order.id } } })
    await db.salesOrderRefund.deleteMany({ where: { orderId: order.id } })
    await db.activityLog.deleteMany({ where: { entityId: order.id } })
    await db.salesOrderLine.deleteMany({ where: { orderId: order.id } })
    await db.salesOrder.deleteMany({ where: { id: order.id } })
    await db.taxRate.deleteMany({ where: { id: rate.id } })
    for (const key of Object.keys(settings)) {
      const previous = before.get(key)
      if (previous === undefined) await db.setting.deleteMany({ where: { key } })
      else await db.setting.update({ where: { key }, data: { value: previous } })
    }
  })

  const state = async () => {
    const refund = await db.salesOrderRefund.findFirstOrThrow({ where: { orderId: order.id }, select: { id: true, accountingRetryRequired: true } })
    return { ...refund, creditNotes: await db.accountingSyncLog.count({ where: { type: 'CREDIT_NOTE', referenceId: refund.id } }) }
  }
  const switchOff = () => db.setting.update({ where: { key: CREDIT_NOTE_KEY }, data: { value: 'off' } })

  switchOnAfterTransaction = true
  const created = await deps.createRefund(order.id, [{ lineId: order.lines[0]!.id, productId: null, description: 'Widget', qty: 0, totalBase: 100, lineKind: 'sale' }], 'gate flip', undefined, { internalBypassToken: deps.bypass })
  assert.equal(created.success, true, created.error)
  let now = await state()
  assert.equal(now.creditNotes, 0, 'the fence did not run, so nothing may be queued')
  assert.equal(now.accountingRetryRequired, true, 'the credit note is still owed')
  assert.match(String((created as { warning?: string }).warning), /CREDIT_NOTE/)

  // The retry reads its own verdict before its own transaction: the same window, the same answer.
  await switchOff()
  const raced = await deps.retry(now.id)
  assert.equal(raced.success, false, 'the retry raced by the same switch must not report success')
  now = await state()
  assert.equal(now.creditNotes, 0)
  assert.equal(now.accountingRetryRequired, true)

  // Switched on later still, after the ledger read "off": the credit note is owed all the same.
  await switchOff()
  switchOnAfterTransaction = false
  switchOnAfterLedgerOpened = true
  const unchecked = () => db.activityLog.count({ where: { entityId: order.id, action: 'refund_credit_note_vat_unchecked' } })
  const recordedBefore = await unchecked()
  const racedLate = await deps.retry(now.id)
  assert.equal(racedLate.success, false, 'a switch after the ledger was opened must not settle the credit note')
  now = await state()
  assert.equal(now.creditNotes, 0)
  assert.equal(now.accountingRetryRequired, true)
  assert.equal(await unchecked(), recordedBefore + 1, 'and the operator is told once')
  switchOnAfterLedgerOpened = false

  const retried = await deps.retry(now.id)
  assert.equal(retried.success, true, retried.error)
  now = await state()
  assert.equal(now.creditNotes, 1, 'posting is on and the fence ran: queued')
  assert.equal(now.accountingRetryRequired, false)
})
