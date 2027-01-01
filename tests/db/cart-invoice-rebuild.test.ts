import '../helpers/xero-attested.ts'
import assert from 'node:assert/strict'
import test, { mock } from 'node:test'

import { completionShop } from '../helpers/cart-completion-world'
import type { DepsOptions } from '../helpers/cart-checkout-fixtures'

/**
 * "BUILD AGAIN" FOR A WEBSHOP INVOICE, against a real database and the real Xero poster; only the Xero transport is faked. A setting changes after an invoice was
 * queued, the poster refuses it before anything leaves, staff correct the setting and have the invoice built from the order again. And the other side: a row whose post
 * may have landed is never built again. GATED on RUN_DB_RETENTION_TESTS (npm run test:db).
 */
const skip = process.env.RUN_DB_RETENTION_TESTS !== '1'
if (skip && process.env.REQUIRE_DB_RETENTION_TESTS === '1') {
  throw new Error('REQUIRE_DB_RETENTION_TESTS=1 but RUN_DB_RETENTION_TESTS is not 1, so every test in tests/db/cart-invoice-rebuild.test.ts would have been skipped')
}
process.env.SETTINGS_ENCRYPTION_KEY ||= 'a'.repeat(64)
process.env.XERO_ACCOUNTING_OUTBOX_ENABLED = 'false'

mock.module('next/cache', { namedExports: { revalidatePath: () => {}, revalidateTag: () => {} } })
mock.module('@/lib/shopping', { namedExports: { enqueueStockSync: async () => {} } })
let actor: string | null = null
const session = async () => ({ user: { id: actor, role: 'ADMIN' } })
const permissions: string[] = []

const DUTY_CONFIG = { ddpCountries: ['US'], includeHandling: false, transportMode: 'courier' as const, preferentialRates: false, exportCountry: 'GB' }
const DUTY = { ok: true as const, value: { state: 'usable' as const, duty: '10.00', salesTax: '0.00', additional: '0.00', excise: '0.00', handling: '0.00', unionHandling: '0.00', currency: 'GBP' } }

/** What the fake Xero does with a sales invoice POST, and what the row held at the instant the POST left. */
const ledger = { mode: 'accept' as 'accept' | 'timeout', holds: null as string | null, posts: [] as Array<{ number: string; stampedOnRow: string | null; lines: Array<{ AccountCode: string }> }> }

type Payload = Record<string, unknown> & { invoiceNumber: string; date: string; _idempotencyKey: string; lines: Array<{ accountCode: string; noTaxKind?: string }> }

test('build a webshop invoice again', { skip }, async (t) => {
  const world = await completionShop()
  const { shop, item } = world
  const { db, basket, deps } = shop
  const auth = await import('@/lib/auth/server')
  mock.module('@/lib/auth/server', {
    namedExports: { ...auth, requirePermission: async (name: string) => { permissions.push(name); return session() }, requireInternalUser: session },
  })
  const api = await import('@/lib/connectors/xero/api')
  const egress = await import('@/lib/connectors/accounting-egress-authorization')
  mock.module('@/lib/connectors/xero/api', {
    namedExports: {
      ...api,
      xeroGet: async (path: string) => path.startsWith('Contacts')
        ? { ok: true, status: 200, data: { Contacts: [{ ContactID: 'contact-1', Name: 'x', ContactStatus: 'ACTIVE' }] } }
        : { ok: false, status: 404, error: `not served by the test ledger: ${path}` },
      xeroPost: async (path: string, body: { InvoiceNumber?: string; LineItems?: Array<{ AccountCode: string }> }) => {
        const refusal = await egress.accountingEgressRefusal('xero', { tenantId: 'tenant-cart-test' })
        if (refusal) return { ok: false, status: 0, error: refusal }
        if (path !== 'Invoices') return { ok: false, status: 400, error: `not taken by the test ledger: ${path}` }
        const row = await db.accountingSyncLog.findFirst({ where: { attemptedInvoiceNumber: body.InvoiceNumber!, status: 'PROCESSING' }, select: { attemptedInvoiceNumber: true } })
        ledger.posts.push({ number: body.InvoiceNumber!, stampedOnRow: row?.attemptedInvoiceNumber ?? null, lines: body.LineItems! })
        if (ledger.mode === 'timeout') throw new Error('The operation was aborted due to timeout')
        return { ok: true, status: 200, data: { Invoices: [{ InvoiceID: `xi-${body.InvoiceNumber}`, InvoiceNumber: body.InvoiceNumber, Status: 'AUTHORISED' }] } }
      },
    },
  })
  const claim = await import('@/lib/connectors/xero/invoice-number-claim')
  mock.module('@/lib/connectors/xero/invoice-number-claim', {
    namedExports: { ...claim, lookupXeroInvoiceNumberClaim: async () => ({ ok: true, tenantId: 'tenant-cart-test', claims: ledger.holds ? [{ invoiceId: 'xi-someone-elses', invoiceNumber: ledger.holds, status: 'AUTHORISED', contactName: 'x' }] : [] }) },
  })
  const { startCheckout } = await import('@/lib/domain/cart/checkout/start')
  const { payCheckout } = await import('@/lib/domain/cart/checkout/pay')
  const { completeCheckout } = await import('@/lib/domain/cart/checkout/complete')
  const processor = await import('@/lib/connectors/xero/sync-processor')
  const { rebuildOrderInvoice } = await import('@/lib/domain/sales/invoice-rebuild')
  const actions = await import('@/app/actions/accounting-sync')
  const xeroActions = await import('@/app/actions/xero-sync')
  await (await import('../helpers/xero-orphan-jobs.ts')).clearOrphanedXeroJobs(db)

  actor = (await db.user.create({ data: { email: `staff-${shop.RUN.toLowerCase()}@example.test`, name: 'Staff Member', passwordHash: 'x', role: 'ADMIN' } as never, select: { id: true } })).id
  const bankAccount = `bank-${shop.RUN.toLowerCase()}`
  await db.accountingAccount.create({ data: { connector: 'xero', externalAccountId: bankAccount, code: bankAccount, name: 'Webshop bank', type: 'BANK' } as never })
  // What a receipt's registration needs, so that the invoice's follow-up really queues one.
  const paymentSettings: [string, string][] = [['xero_sync_invoice_payment', 'true'], ['accounting_payment_account_map', JSON.stringify({ 'fake:GBP': bankAccount })]]
  for (const [key, value] of paymentSettings) await db.setting.upsert({ where: { key }, create: { key, value }, update: { value } })
  t.after(async () => {
    await db.setting.deleteMany({ where: { key: { in: paymentSettings.map(([key]) => key) } } })
    await db.accountingAccount.deleteMany({ where: { externalAccountId: bankAccount } })
    await db.user.deleteMany({ where: { id: actor! } })
    await world.cleanUp()
  })

  const BUYER = { name: 'Zebediah Quillfeather', phone: null }
  /** A paid DDP order to Germany (goods over the IOSS threshold, with its duty fee on the fee account) and its queued invoice. */
  const addressIn = (country: string) => ({ country, postcode: country === 'GB' ? 'CB1 1AA' : '10115', city: 'Town', line1: '1 Test Street' })
  async function paidCheckout(country = 'DE') {
    const bought = await item('200.00')
    const email = world.email()
    const address = addressIn(country)
    const cart = await basket([{ productId: bought.id, quantity: 1 }], { shipTo: address, contact: { ...BUYER, email } })
    const { quote } = await import('@/lib/domain/cart/quote/gather-facts')
    const { cartToQuoteInput } = await import('@/lib/domain/cart/basket/service')
    const now = new Date()
    const using = deps({ overrides: { dutyConfig: DUTY_CONFIG, euFeeConfig: {}, duty: DUTY } } as Partial<DepsOptions>)
    const priced = await quote(cartToQuoteInput(cart.view, now), using)
    assert.equal(priced.status, 'complete', JSON.stringify(priced))
    const started = await startCheckout({ cartId: cart.id, owner: cart.owner, expectedTotal: (priced as { amountDue: string }).amountDue, expectedCurrency: 'GBP', deps: using, now })
    assert.ok(started.ok, JSON.stringify(started))
    const provider = world.provider() as unknown as import('@/lib/domain/cart/providers/payment').PaymentProvider
    const paid = await payCheckout({ checkoutId: started.checkout.id, owner: cart.owner, returnUrl: null, now: new Date(), provider })
    assert.ok(paid.ok && paid.status === 'PAID', JSON.stringify(paid))
    return { checkoutId: started.checkout.id, provider, email }
  }
  async function ordered(country = 'DE') {
    const { checkoutId, provider, email } = await paidCheckout(country)
    const done = await completeCheckout(checkoutId, new Date(), { provider })
    assert.ok(done.ok, JSON.stringify(done))
    const [row] = await invoices(done.orderId)
    return { orderId: done.orderId, row: row!, email }
  }
  const invoices = (orderId: string) => db.accountingSyncLog.findMany({ where: { referenceId: orderId, type: 'SALES_INVOICE' }, orderBy: [{ createdAt: 'asc' }, { id: 'asc' }] })
  const payloadOf = (row: { payload: unknown }) => row.payload as Payload
  const feeAccounts = (row: { payload: unknown }) => payloadOf(row).lines.filter((l) => l.noTaxKind === 'fee-no-tax').map((l) => l.accountCode)
  const feeAccountSetting = (value: string) => db.setting.update({ where: { key: 'xero_eu_fee_account' }, data: { value } })
  /** Send one row on its last attempt, so that a failure settles it FAILED. */
  async function send(syncLogId: string) {
    await db.accountingSyncLog.update({ where: { id: syncLogId }, data: { retryCount: 4 } })
    await processor.processPendingXeroSync()
    return db.accountingSyncLog.findUniqueOrThrow({ where: { id: syncLogId } })
  }
  const snapshot = async (orderId: string) => ({
    rows: (await invoices(orderId)).map((r) => [r.id, r.status, r.attemptRevision, r.errorMessage, r.abandonedBeforeRemoteCall]),
    events: (await db.accountingEvent.findMany({ where: { sourceEntityId: orderId }, orderBy: { id: 'asc' }, select: { status: true } })).map((e) => e.status),
    log: await db.activityLog.count({ where: { entityId: orderId, action: 'sales_invoice_built_again' } }),
  })
  const listed = async (syncLogId: string) => (await xeroActions.getXeroSyncLogs(200)).find((r) => r.id === syncLogId)?.canBuildAgain ?? false
  const press = (row: { id: string; attemptRevision: number }) => actions.buildSalesInvoiceAgain(row.id, row.attemptRevision)
  /** The function behind the action, for a row taken as failed at the attempt it now stands at. */
  async function rebuildRow(orderId: string, syncLogId: string) {
    const row = await db.accountingSyncLog.update({ where: { id: syncLogId }, data: { status: 'FAILED' }, select: { attemptRevision: true } })
    return rebuildOrderInvoice({ orderId, clicked: { syncLogId, attemptRevision: row.attemptRevision }, userId: actor })
  }

  await t.test('a fee account changed after queueing: refused before anything left, corrected, built again and posted', async () => {
    const { orderId, row: queued, email } = await ordered()
    assert.deepEqual(feeAccounts(queued), ['232'])
    await feeAccountSetting('233')
    const before = ledger.posts.length
    const failed = await send(queued.id)
    assert.equal(failed.status, 'FAILED', String(failed.errorMessage))
    assert.match(String(failed.errorMessage), /Build again/)
    assert.equal(ledger.posts.length, before, 'nothing was sent')
    assert.equal(failed.attemptedInvoiceNumber, null, 'a refusal before the number stamp leaves the number empty')
    // The real poster claimed it (and its lease renewal dropped the custody stamp, as it does on every entry).
    assert.deepEqual([failed.attemptRevision, failed.attemptStampingCustodyAt], [1, null])
    assert.equal(await listed(failed.id), true, 'the button is shown')

    permissions.length = 0
    const result = await press(failed)
    assert.deepEqual(permissions, ['sync'], 'the permission Retry asks for')
    assert.equal(result.success, true, result.error)

    const [old, fresh, ...rest] = await invoices(orderId)
    assert.equal(rest.length, 0)
    assert.deepEqual([old!.status, old!.abandonedBeforeRemoteCall], ['CANCELLED', true])
    assert.match(String(old!.errorMessage), /built again[\s\S]*Prior error:/)
    assert.equal(fresh!.status, 'PENDING')
    assert.deepEqual(feeAccounts(fresh!), ['233'], 'built under the settings now in force')
    assert.equal(payloadOf(fresh!).invoiceNumber, payloadOf(queued).invoiceNumber)
    assert.equal(result.invoiceNumber, payloadOf(queued).invoiceNumber)
    assert.equal(payloadOf(fresh!).date, payloadOf(queued).date)
    assert.notEqual(payloadOf(fresh!)._idempotencyKey, payloadOf(queued)._idempotencyKey)

    const entry = await db.activityLog.findFirstOrThrow({ where: { entityId: orderId, action: 'sales_invoice_built_again' } })
    assert.equal(entry.userId, actor)
    const text = `${entry.description} ${JSON.stringify(entry.metadata)}`
    for (const secret of ['Zebediah', 'Quillfeather', email, 'Test Street']) assert.ok(!text.includes(secret), `no buyer data: ${secret}`)

    assert.equal((await press(failed)).success, false, 'a second press finds the row changed')
    assert.equal((await invoices(orderId)).length, 2)

    ledger.mode = 'accept'
    await processor.processPendingXeroSync()
    const posted = ledger.posts.slice(before)
    assert.deepEqual(posted.map((p) => [p.number, p.stampedOnRow]), [[payloadOf(queued).invoiceNumber, payloadOf(queued).invoiceNumber]], 'one POST, with the number already on the row')
    const order = await db.salesOrder.findUniqueOrThrow({ where: { id: orderId } })
    assert.equal(order.accountingInvoiceId, `xi-${payloadOf(queued).invoiceNumber}`)
    assert.equal(order.invoicingState, 'FULLY_INVOICED')
    // The receipt that waits for the invoice is keyed by the order: the new row's follow-up queues it.
    const payments = await db.accountingSyncLog.findMany({ where: { referenceId: orderId, type: { in: ['INVOICE_PAYMENT'] as never } } })
    assert.equal(await db.payment.count({ where: { orderId } }), 1, 'PRECONDITION: the webshop receipt is recorded')
    assert.equal(payments.length, 1, JSON.stringify(await db.activityLog.findMany({ where: { entityId: orderId }, select: { action: true, description: true } })))
    assert.equal(await listed(old!.id), false)
  })

  await t.test('a scheme posting type corrected on the tax rate does not reach Build again: the order keeps the type it was sold under, so the refusal names the hand posting', async (t) => {
    await feeAccountSetting('232')
    const { orderId, row: queued } = await ordered()
    const { readStoredXeroList } = await import('@/lib/tax/purchase-tax-import')
    const { replaceXeroTaxRateList } = await import('@/lib/connectors/xero/tax-rate-store')
    const stored = await readStoredXeroList(db as never, new Date(), 'tenant-cart-test')
    assert.ok(stored.ok, JSON.stringify(stored))
    const store = (rows: typeof stored.list.rows) => db.$transaction((tx) => replaceXeroTaxRateList(tx, { tenantId: stored.list.tenantId, fetchedAt: stored.list.fetchedAt, rows }))
    const sold = stored.list.rows.find((r) => r.taxType === 'ZERORATEDOUTPUT')!
    const rates = await db.taxRate.findMany({ where: { schemePostingTaxType: 'ZERORATEDOUTPUT' }, select: { id: true } })
    assert.ok(rates.length > 0, 'PRECONDITION: a rate names the type')
    const rateIds = rates.map((r) => r.id)
    t.after(async () => {
      await store(stored.list.rows)
      await db.taxRate.updateMany({ where: { id: { in: rateIds } }, data: { schemePostingTaxType: 'ZERORATEDOUTPUT' } })
    })
    // The type the order was sold under is archived in Xero, and the IMS tax rate is corrected to another zero-rated one.
    await store([...stored.list.rows.filter((r) => r !== sold), { ...sold, status: 'ARCHIVED' }, { ...sold, taxType: 'ZEROCORRECTED', name: 'Corrected zero rate' }])
    await db.taxRate.updateMany({ where: { id: { in: rateIds } }, data: { schemePostingTaxType: 'ZEROCORRECTED' } })
    const before = ledger.posts.length
    const failed = await send(queued.id)
    assert.equal(failed.status, 'FAILED', String(failed.errorMessage))
    assert.equal(await listed(failed.id), true, 'PRECONDITION: the row offers the button')
    const was = await snapshot(orderId)
    const refused = await press(failed)
    assert.equal(refused.success, false, 'the corrected rate is not what the invoice is built from')
    assert.match(String(refused.error), /ZERORATEDOUTPUT/)
    assert.deepEqual(await snapshot(orderId), was, 'nothing changed')
    assert.equal(ledger.posts.length, before, 'nothing was sent')
    // With the sold type usable again (the rate still corrected) it is built, on that type: it comes from the stamp.
    await store(stored.list.rows)
    const built = await press(failed)
    assert.equal(built.success, true, built.error)
    const types = payloadOf((await invoices(orderId))[1]!).lines.map((l) => (l as unknown as { taxType: string }).taxType)
    assert.ok(types.includes('ZERORATEDOUTPUT') && !types.includes('ZEROCORRECTED'), JSON.stringify(types))
    await processor.processPendingXeroSync()
    assert.doesNotMatch(String(failed.errorMessage), /Build again/)
    assert.match(String(failed.errorMessage), /correct the type on the IMS tax rate, which helps later orders only, then check Xero for the invoice/)
  })

  await t.test('an invoice still waiting is not posted for a delivery country the order was not sold for', async () => {
    const { movedDestinationPostingRefusal } = await import('@/lib/connectors/xero/scheme-posting-check')
    await feeAccountSetting('232')
    const move = (orderId: string, country: string) => db.salesOrder.update({ where: { id: orderId }, data: { shippingAddress: addressIn(country), billingAddress: addressIn(country) } })
    const retried = async (id: string) => {
      await db.accountingSyncLog.update({ where: { id }, data: { status: 'PENDING' } })
      return send(id)
    }
    // The home rate needs an accounting code of its own for a home sale to be posted.
    const gb = shop.made.rates[0]!
    const { accountingTaxType: code } = await db.taxRate.findUniqueOrThrow({ where: { id: gb } })
    await db.taxRate.update({ where: { id: gb }, data: { accountingTaxType: 'OUTPUT2' } })
    // A sale with no VAT treatment (home) and one on a scheme route.
    for (const [sold, other] of [['GB', 'DE'], ['DE', 'FR']] as const) {
      const { orderId, row: queued } = await ordered(sold)
      await move(orderId, other)
      const before = ledger.posts.length
      const refused = await send(queued.id)
      assert.equal(refused.status, 'FAILED', `${sold}: ${refused.errorMessage}`)
      assert.match(String(refused.errorMessage), new RegExp(`^NOTHING WAS SENT\\. Sales invoice \\S+ was refused: .*its delivery address now names ${other}\\. Set the delivery country back to ${sold} .*then retry this row on /sync\\.$`), sold)
      assert.equal(ledger.posts.length, before, `${sold}: nothing was sent`)

      const update = await db.accountingSyncLog.create({ data: { connector: 'xero', type: 'SALES_INVOICE_UPDATE', referenceType: 'SalesOrder', referenceId: orderId, status: 'PENDING', payload: { ...payloadOf(queued), accountingInvoiceId: `xi-update-${sold}` } as never } })
      const refusedUpdate = await send(update.id)
      assert.match(String(refusedUpdate.errorMessage), new RegExp(`^NOTHING WAS SENT\\. The update of sales invoice \\S+ was refused: .*Set the delivery country back to ${sold} `), sold)
      assert.equal(ledger.posts.length, before, `${sold}: no update was sent`)
      await db.accountingSyncLog.delete({ where: { id: update.id } })

      // An order from WooCommerce is judged by the importer, not here.
      const judged = () => movedDestinationPostingRefusal(db, { orderId, payload: payloadOf(queued), kind: 'create' })
      await db.shoppingOrderLink.create({ data: { orderId, connector: 'woocommerce', externalOrderId: `m-${orderId}` } })
      assert.equal(await judged(), null)
      await db.shoppingOrderLink.deleteMany({ where: { orderId } })
      // Delivered: the address can no longer be changed, so the way out is entry by hand.
      const { status } = await db.salesOrder.findUniqueOrThrow({ where: { id: orderId }, select: { status: true } })
      await db.salesOrder.update({ where: { id: orderId }, data: { status: 'DELIVERED' } })
      assert.match(String(await judged()), /entered by hand in the accounting system.*settle action on \/sync/)
      await db.salesOrder.update({ where: { id: orderId }, data: { status } })

      // The way the refusal names works.
      await move(orderId, sold)
      const sent = await retried(queued.id)
      assert.equal(sent.status, 'SYNCED', `${sold}: ${sent.errorMessage}`)
      assert.equal(ledger.posts.length, before + 1)
    }
    await db.taxRate.update({ where: { id: gb }, data: { accountingTaxType: code } })
  })

  await t.test('a setting still wrong refuses with the staff sentence and changes nothing', async () => {
    await feeAccountSetting('232')
    const { orderId, row: queued } = await ordered()
    await feeAccountSetting('233')
    const failed = await send(queued.id)
    assert.equal(failed.status, 'FAILED')
    await feeAccountSetting('')
    const before = await snapshot(orderId)
    const result = await press(failed)
    assert.equal(result.success, false)
    assert.match(result.error!, /"EU landed-cost fees" account is not set/)
    assert.deepEqual(await snapshot(orderId), before)
  })

  await t.test('a post that timed out keeps the number on the row: refused, also after Retry', async () => {
    await feeAccountSetting('232')
    const { orderId, row: queued } = await ordered()
    ledger.mode = 'timeout'
    const failed = await send(queued.id)
    ledger.mode = 'accept'
    assert.equal(failed.status, 'FAILED', String(failed.errorMessage))
    assert.equal(failed.attemptedInvoiceNumber, payloadOf(queued).invoiceNumber)
    assert.equal(await listed(failed.id), false, 'no button')
    const refused = await press(failed)
    assert.equal(refused.success, false)
    assert.match(refused.error!, new RegExp(`Look in Xero for invoice ${payloadOf(queued).invoiceNumber}`))
    assert.match(refused.error!, /settle the row/)

    const retried = await actions.retryFailedAccountingSync(failed.id, failed.attemptRevision)
    assert.equal(retried.success, true, retried.error)
    const pending = await db.accountingSyncLog.findUniqueOrThrow({ where: { id: failed.id } })
    assert.deepEqual([pending.status, pending.attemptedInvoiceNumber], ['PENDING', payloadOf(queued).invoiceNumber])
    const after = await rebuildRow(orderId, failed.id)
    assert.equal(after.ok, false)
    assert.match((after as { error: string }).error, /Look in Xero/)
    assert.equal((await invoices(orderId)).length, 1)
  })

  await t.test('after a rebuild, Xero already holds the number and IMS has no invoice id: the poster refuses and sends nothing', async () => {
    await feeAccountSetting('232')
    const { orderId, row: queued } = await ordered()
    const rebuilt = await rebuildRow(orderId, queued.id)
    assert.ok(rebuilt.ok, JSON.stringify(rebuilt))
    const before = ledger.posts.length
    ledger.holds = payloadOf(queued).invoiceNumber
    const refused = await send(rebuilt.syncLogId)
    ledger.holds = null
    assert.equal(refused.status, 'FAILED', String(refused.errorMessage))
    assert.match(String(refused.errorMessage), /ALREADY HOLDS that number/)
    assert.equal(ledger.posts.length, before)
    assert.equal((await db.salesOrder.findUniqueOrThrow({ where: { id: orderId } })).accountingInvoiceId, null)
  })

  await t.test('built again twice, also after retention has removed the first replaced row', async () => {
    await feeAccountSetting('232')
    const { orderId, row: queued } = await ordered()
    const first = await rebuildRow(orderId, queued.id)
    assert.ok(first.ok, JSON.stringify(first))
    // Retention removes old cancelled rows: the number of rows is as it was before the first rebuild.
    await db.accountingSyncLog.delete({ where: { id: queued.id } })
    const second = await rebuildRow(orderId, first.syncLogId)
    assert.ok(second.ok, JSON.stringify(second))
    const rows = await invoices(orderId)
    assert.deepEqual(rows.map((r) => [r.id, r.status]), [[first.syncLogId, 'CANCELLED'], [second.syncLogId, 'PENDING']])
    assert.notEqual(payloadOf(rows[1]!)._idempotencyKey, payloadOf(rows[0]!)._idempotencyKey, 'a key is not used twice')
  })

  await t.test('an order without an invoice row, and arguments of the wrong kind, are refused with a sentence', async () => {
    const { orderId, row: queued } = await ordered()
    await db.accountingSyncLog.delete({ where: { id: queued.id } })
    const none = await rebuildOrderInvoice({ orderId, clicked: { syncLogId: queued.id, attemptRevision: 0 }, userId: actor })
    assert.equal(none.ok, false)
    assert.equal((await invoices(orderId)).length, 0)
    for (const [id, revision] of [[123, 1], ['', 1], [queued.id, '1'], [queued.id, 1.5], [{ contains: '' }, 1]] as const) {
      const refused = await actions.buildSalesInvoiceAgain(id as never, revision as never)
      assert.deepEqual([refused.success, refused.error], [false, 'That row is not a sales invoice of an order. Reload the page.'], JSON.stringify([id, revision]))
    }
  })

  await t.test('a tax code a re-key cleared after payment is named on the checkout', async () => {
    await feeAccountSetting('232')
    const { row: sample } = await ordered()
    const rateId = (sample.payload as { discountTaxRateId: string }).discountTaxRateId
    const rate = await db.taxRate.findUniqueOrThrow({ where: { id: rateId }, select: { accountingTaxType: true } })
    const paid = await paidCheckout()
    const key = 'tax_rekey_cleared_rates'
    await db.setting.create({ data: { key, value: JSON.stringify({ [rateId]: { at: new Date().toISOString() } }) } })
    await db.taxRate.update({ where: { id: rateId }, data: { accountingTaxType: 'TAXNOTLIVE' } })
    try {
      const done = await completeCheckout(paid.checkoutId, new Date(), { provider: paid.provider })
      assert.equal(done.ok, false)
      const checkout = await db.cartCheckout.findUniqueOrThrow({ where: { id: paid.checkoutId }, select: { status: true, lastErrorCode: true, needsAttentionAt: true } })
      assert.deepEqual([checkout.status, checkout.lastErrorCode, checkout.needsAttentionAt !== null], ['PAID', 'invoice_tax_code_missing', true])
    } finally {
      await db.setting.delete({ where: { key } })
      await db.taxRate.update({ where: { id: rateId }, data: { accountingTaxType: rate.accountingTaxType } })
    }
  })

  await t.test('a retired tax code, or a pending deletion, refuses with a sentence and changes nothing', async () => {
    await feeAccountSetting('232')
    const { orderId, row: queued } = await ordered()
    await db.accountingSyncLog.update({ where: { id: queued.id }, data: { status: 'FAILED', attemptRevision: 1 } })
    const failed = { id: queued.id, attemptRevision: 1 }
    const before = await snapshot(orderId)

    // A re-key cleared the rate the invoice binds its discount code to, and it has no live tax code now (the guard's "missing tax code").
    const rateId = (queued.payload as { discountTaxRateId?: string }).discountTaxRateId!
    const rate = await db.taxRate.findUniqueOrThrow({ where: { id: rateId }, select: { accountingTaxType: true } })
    const key = 'tax_rekey_cleared_rates'
    await db.setting.create({ data: { key, value: JSON.stringify({ [rateId]: { at: new Date().toISOString() } }) } })
    await db.taxRate.update({ where: { id: rateId }, data: { accountingTaxType: 'TAXNOTLIVE' } })
    try {
      const refused = await press(failed)
      assert.equal(refused.success, false)
      assert.match(refused.error!, /was not built again.*tax code.*Integrations, Xero, Tax/)
      assert.deepEqual(await snapshot(orderId), before)
    } finally {
      await db.setting.delete({ where: { key } })
      await db.taxRate.update({ where: { id: rateId }, data: { accountingTaxType: rate.accountingTaxType } })
    }

    const deletion = await db.accountingDocumentDeletion.create({
      data: { kind: 'SALES_INVOICE', referenceType: 'SalesOrder', referenceId: orderId, documentId: orderId, externalDocumentId: `xi-del-${orderId}`, originalNumber: 'INV-GONE', releasedNumber: 'INV-GONE-D' },
    })
    try {
      const refused = await press(failed)
      assert.equal(refused.success, false)
      assert.match(refused.error!, /INV-GONE is being deleted/)
      assert.deepEqual(await snapshot(orderId), before)
    } finally {
      await db.accountingDocumentDeletion.delete({ where: { id: deletion.id } })
    }
  })

  await t.test('with sales invoice posting switched off nothing is changed', async () => {
    const { orderId } = await ordered()
    const [row] = await invoices(orderId)
    await db.accountingSyncLog.update({ where: { id: row!.id }, data: { status: 'FAILED' } })
    await db.setting.update({ where: { key: 'xero_sync_sales_invoice' }, data: { value: 'off' } })
    const before = await snapshot(orderId)
    const result = await rebuildRow(orderId, row!.id)
    assert.equal(result.ok, false)
    assert.deepEqual(await snapshot(orderId), before)
    await db.setting.update({ where: { key: 'xero_sync_sales_invoice' }, data: { value: 'submitted' } })
  })
})
