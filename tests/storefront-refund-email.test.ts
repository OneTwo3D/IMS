import assert from 'node:assert/strict'
import test, { mock } from 'node:test'

process.env.SETTINGS_ENCRYPTION_KEY = process.env.SETTINGS_ENCRYPTION_KEY || 'a1'.repeat(32)

// THE REFUND E-MAIL OF A STOREFRONT ORDER over a mocked database: when it is queued, and what it says. No database, no network, no mail.

type Row = { kind: string; referenceType: string; referenceId: string; status: string; toEmail: string; subject: string }
const DAY = 86_400_000
const settings: Record<string, string> = {}
const refunds = new Map<string, Record<string, unknown>>()
let order: Record<string, unknown> = {}
let outbox: Row[] = []
let creditNotePdf: Buffer | null = null
/** Set where IMS makes this refund's credit note itself. */
let imsMakesCreditNote = false

const ago = (ms: number) => new Date(Date.now() - ms)

function reset(enabledAt: Date | null = ago(DAY)) {
  for (const key of Object.keys(settings)) delete settings[key]
  Object.assign(settings, { email_from_name: 'Example Shop', storefront_customer_email_enabled: 'true' })
  if (enabledAt) settings.storefront_customer_email_enabled_at = enabledAt.toISOString()
  refunds.clear()
  outbox = []
  creditNotePdf = null
  imsMakesCreditNote = false
  order = {
    isQuote: false, erasedAt: null, customer: null, customerEmail: 'Buyer@Example.test', customerName: 'Kim', orderNumber: 'SO-1', externalOrderNumber: '501',
    language: 'de', currency: 'EUR', accountingInvoiceId: null, _count: { shoppingLinks: 1 },
    lines: [{ id: 'l1', description: 'Toolhead board', customerDescription: 'Werkzeugkopfplatine', sku: 'TB-1' }],
  }
}

/** A WooCommerce refund made an hour ago, through the gateway. */
function refund(id: string, over: Record<string, unknown> = {}) {
  refunds.set(id, {
    orderId: 'so-1', deletedAt: null, chargeback: false, paymentState: null, externalRefundId: 7, shopRefundedAt: ago(3_600_000), settledAt: null, settledBy: null, source: 'WOO_SYNC',
    totalForeign: 10, creditNoteNumber: 'CN-1', refundedViaGateway: true, storeCreditRefund: false, paidGrossForeign: 12, statedGrossForeign: null,
    storefrontAmountForeign: null, reason: 'STAFF SAID: customer was rude', lines: [{ salesOrderLineId: 'l1', qty: 1, lineKind: 'sale', description: 'STAFF LINE TEXT' }],
    ...over,
  })
}

const tx = {
  taxRate: { findMany: async () => [{ accountingTaxType: 'OUTPUT2', rate: 0.2 }] },
  salesOrderRefund: { findUniqueOrThrow: async ({ where }: { where: { id: string } }) => ({ ...refunds.get(where.id)!, returnCaseId: null, order: { currency: 'EUR' } }), findUnique: async ({ where }: { where: { id: string } }) => { const row = refunds.get(where.id); return row ? { ...row, order } : null } },
  salesOrder: { findUnique: async () => order },
  emailOutbox: {
    findFirst: async ({ where }: { where: { kind: string } }) => outbox.find((r) => r.kind === where.kind) ?? null,
    create: async ({ data }: { data: Row }) => { outbox.push({ ...data, status: 'PENDING' }); return data },
  },
}
const dbDouble = {
  ...tx,
  invoiceDocumentFetchState: { findUnique: async () => (imsMakesCreditNote ? { source: 'IMS' } : null) },
  setting: {
    findUnique: async ({ where }: { where: { key: string } }) => (where.key in settings ? { key: where.key, value: settings[where.key] } : null),
    findMany: async () => [],
  },
  organisation: { findFirst: async () => ({ name: 'Example Ltd', country: 'GB', email: 'info@example.test' }) },
  documentTemplate: { findUnique: async () => null },
  $transaction: async <T,>(fn: (client: typeof tx) => Promise<T>): Promise<T> => fn(tx),
}
mock.module('@/lib/db', { namedExports: { db: dbDouble, prisma: dbDouble } })
mock.module('@/lib/activity-log', { namedExports: { logActivity: async () => undefined, logActivityPersisted: async () => true, logActivityInTransaction: async () => undefined } })
mock.module('@/lib/domain/sales/allocation-service', { namedExports: { lockSalesOrder: async () => undefined } })
mock.module('@/lib/domain/invoice-documents/current-document', { namedExports: { loadCurrentCreditNotePdf: async () => creditNotePdf, loadCurrentInvoicePdf: async () => null, currentInvoiceFileSuffix: async () => '', currentCreditNoteFileSuffix: async () => '' } })

const queue = async (id: string, options?: { paidAt?: Date | null }) => (await import('../lib/storefront-customer-email')).queueStorefrontRefundEmailIfEligible(id, options)
async function build(id: string) {
  const { prepareQueuedEmail } = await import('../lib/order-email')
  const email = await prepareQueuedEmail(`STOREFRONT_REFUND:${id}`, 'SalesOrder', 'so-1')
  assert.ok(email)
  return email
}
const plain = (text: string | undefined) => (text ?? '').replace(/[\u00a0\u202f]/g, ' ')

test('switch off or absent: nothing is queued (MUTATION: default on => red)', async () => {
  reset(); refund('r1')
  delete settings.storefront_customer_email_enabled
  assert.deepEqual(await queue('r1'), { queued: false, reason: 'disabled' })
  settings.storefront_customer_email_enabled = 'false'
  assert.deepEqual(await queue('r1'), { queued: false, reason: 'disabled' })
  assert.equal(outbox.length, 0)
})

test('one e-mail per refund: a repeat run or a second path queues nothing, two refunds of one order get one each', async () => {
  reset(); refund('r1'); refund('r2', { externalRefundId: 8 })
  assert.deepEqual(await queue('r1'), { queued: true })
  assert.deepEqual(await queue('r1'), { queued: false, reason: 'already_queued' })
  outbox[0]!.status = 'FAILED'
  assert.deepEqual(await queue('r1', { paidAt: new Date() }), { queued: false, reason: 'already_queued' })
  assert.deepEqual(await queue('r2'), { queued: true })
  assert.deepEqual(outbox.map((r) => [r.kind, r.referenceId, r.toEmail, r.subject]), [
    ['STOREFRONT_REFUND:r1', 'so-1', 'buyer@example.test', 'Your refund for order SO-1'],
    ['STOREFRONT_REFUND:r2', 'so-1', 'buyer@example.test', 'Your refund for order SO-1'],
  ])
})

test('only a PAID refund: not a held one, not one the shop still has to pay, not a chargeback or a deleted one, not on a direct order', async () => {
  for (const [name, over, reason] of [
    ['held', { paymentState: 'WAITING', externalRefundId: null }, 'not_paid'],
    ['held though linked', { paymentState: 'WAITING' }, 'not_paid'],
    ['recorded in IMS, the shop has not paid', { externalRefundId: null, shopRefundedAt: null }, 'not_paid'],
    ['chargeback', { chargeback: true }, 'not_paid'],
    ['deleted', { deletedAt: new Date() }, 'not_paid'],
    ['nothing paid', { totalForeign: 0, paidGrossForeign: 0 }, 'nothing_paid'],
  ] as const) {
    reset(); refund('r1', over)
    assert.deepEqual(await queue('r1'), { queued: false, reason }, name)
    assert.equal(outbox.length, 0, name)
  }
  reset(); refund('r1'); order = { ...order, _count: { shoppingLinks: 0 } }
  assert.deepEqual(await queue('r1'), { queued: false, reason: 'not_storefront_order' })
  reset(); refund('r1', { paymentState: 'SETTLED', externalRefundId: null, shopRefundedAt: null, settledAt: ago(60_000), settledBy: 'STORE_CREDIT' })
  assert.deepEqual(await queue('r1'), { queued: true }, 'a recorded payment counts')
})

test('history is not mailed: paid before the switch-on, long ago, or at an unknown time (MUTATION: drop either bound => red)', async () => {
  reset(); refund('r1', { shopRefundedAt: ago(2 * DAY) })
  assert.deepEqual(await queue('r1'), { queued: false, reason: 'before_switch_on' })
  reset(ago(60 * DAY)); refund('r1', { shopRefundedAt: ago(20 * DAY) })
  assert.deepEqual(await queue('r1'), { queued: false, reason: 'too_old' })
  reset(); refund('r1', { shopRefundedAt: null })
  assert.deepEqual(await queue('r1'), { queued: false, reason: 'paid_time_unknown' })
  reset(null); refund('r1')
  assert.deepEqual(await queue('r1'), { queued: false, reason: 'switch_time_unknown' })
  // A payment recorded with a day only counts from the start of that day: on the switch-on day it is not mailed.
  const noon = new Date(`${new Date().toISOString().slice(0, 10)}T12:00:00.000Z`)
  reset(new Date(noon.getTime() - 3 * 3_600_000)); refund('r1', { paymentState: 'SETTLED', externalRefundId: null, shopRefundedAt: null, settledAt: noon, settledBy: 'BY_HAND' })
  assert.deepEqual(await queue('r1'), { queued: false, reason: 'before_switch_on' })
})

test('the e-mail: English with the language switch off, the order language with it on, the paid amount, no typed reason, the credit note when ready', async () => {
  reset(); refund('r1')
  const english = await build('r1')
  assert.equal(english.subject, 'Your refund for order SO-1')
  assert.match(plain(english.text), /We have refunded €12\.00 for your order SO-1\./)
  assert.match(plain(english.text), /a few working days/)
  assert.match(plain(english.text), /1 × Werkzeugkopfplatine \(TB-1\)/)
  assert.doesNotMatch(english.html + english.text, /rude|STAFF/)
  assert.doesNotMatch(english.text ?? '', /attached as a PDF/)
  assert.equal(english.attachments, undefined)
  assert.equal(english.singleSend, true)

  settings.customer_language_enabled = 'true'
  settings.wc_invoice_document_enabled = 'true'
  creditNotePdf = Buffer.from('%PDF-1.4')
  const german = await build('r1')
  assert.match(german.subject, /Erstattung/)
  assert.match(plain(german.text), /12,00 €/)
  assert.match(plain(german.text), /CN-1/)
  assert.deepEqual(german.attachments?.map((a) => a.filename), ['CreditNote-CN-1.pdf'])
})

test('how it was repaid is never guessed: store credit is named, a manual refund says nothing about an account', async () => {
  reset(); refund('r1', { storeCreditRefund: true, refundedViaGateway: false })
  const credit = await build('r1')
  assert.match(plain(credit.text), /credited €12\.00 to your store credit/)
  assert.doesNotMatch(credit.text ?? '', /working days/)
  reset(); refund('r1', { refundedViaGateway: false })
  const manual = await build('r1')
  assert.match(plain(manual.text), /We have refunded €12\.00/)
  assert.doesNotMatch(manual.text ?? '', /working days|store credit/)
  reset(); refund('r1', { refundedViaGateway: null })
  assert.doesNotMatch((await build('r1')).text ?? '', /working days/)
})

test('send time: a refund that is held or deleted by now, or a switch turned off, sends nothing', async () => {
  reset(); refund('r1', { paymentState: 'WAITING' })
  await assert.rejects(() => build('r1'), /not paid/)
  reset(); refund('r1', { deletedAt: new Date() })
  await assert.rejects(() => build('r1'), /not paid/)
  reset(); refund('r1'); delete settings.storefront_customer_email_enabled
  const { EmailKindDisabledError } = await import('../lib/email-kind-disabled')
  await assert.rejects(() => build('r1'), EmailKindDisabledError)
})

test('a refund with money back and no net figure is e-mailed: the paid amount decides, not the net one', async () => {
  for (const over of [{ paidGrossForeign: 5 }, { paidGrossForeign: null, statedGrossForeign: 5 }, { paidGrossForeign: null, storefrontAmountForeign: 5 }]) {
    reset(); refund('r1', { totalForeign: 0, ...over })
    assert.deepEqual(await queue('r1'), { queued: true })
  }
  reset(); refund('r1', { totalForeign: 0, paidGrossForeign: 0 })
  assert.deepEqual(await queue('r1'), { queued: false, reason: 'nothing_paid' })
  // The recorded payment of an order with store credit is the money part only: all of it credit, the refund is still e-mailed.
  reset(); refund('r1', { totalForeign: 10, paidGrossForeign: 0, storeCreditRefund: true })
  assert.deepEqual(await queue('r1'), { queued: true })
})

test('a price-only refund lists the item without a quantity', async () => {
  reset(); refund('r1', { lines: [{ salesOrderLineId: 'l1', qty: 0, lineKind: 'sale' }] })
  const email = await build('r1')
  assert.match(plain(email.text), /REFUND RELATING TO\n\n- Werkzeugkopfplatine \(TB-1\)/)
  assert.doesNotMatch(email.text ?? '', /REFUNDED ITEMS|× /)
  // With units returned as well, each line stands once.
  order = { ...order, lines: [...(order.lines as object[]), { id: 'l2', description: 'Nozzle', sku: 'NZ-1' }] }
  refund('r2', { lines: [{ salesOrderLineId: 'l1', qty: 1, lineKind: 'sale' }, { salesOrderLineId: 'l1', qty: 0, lineKind: 'sale' }, { salesOrderLineId: 'l2', qty: 0, lineKind: 'sale' }] })
  const both = plain((await build('r2')).text)
  assert.match(both, /1 × Werkzeugkopfplatine \(TB-1\)\n\nREFUND RELATING TO\n\n- Nozzle \(NZ-1\)/)
})

test('a shop refund whose amount nobody stated or typed states no figure (a recomputed one can be a penny off)', async () => {
  reset(); refund('r1', { paidGrossForeign: null })
  const email = await build('r1')
  assert.match(plain(email.text), /We have made a refund for your order SO-1\./)
  assert.doesNotMatch(email.text ?? '', /€/)
})

test('a refund made in IMS and later linked to the shop refund still says what its lines come to, back-dated or not', async () => {
  const lines = [{ salesOrderLineId: 'l1', qty: 1, lineKind: 'sale', totalForeign: 10, accountingTaxType: 'OUTPUT2', reverseCharge: false, postedTaxRate: 0.2 }]
  for (const shopRefundedAt of [null, ago(3_600_000)]) {
    reset(); refund('r1', { source: 'MANUAL_UI', paidGrossForeign: null, shopRefundedAt, lines })
    assert.match(plain((await build('r1')).text), /We have refunded €12\.00/, String(shopRefundedAt))
  }
  // A shop refund imported before its date was stored, and a row from before the origin was stored, state none.
  for (const source of ['WOO_SYNC', null]) {
    reset(); refund('r1', { source, paidGrossForeign: null, shopRefundedAt: null, lines })
    assert.doesNotMatch((await build('r1')).text ?? '', /€/, String(source))
  }
})

test('a credit note IMS makes is attached when stored, publishing off or on; without one the e-mail goes at once', async () => {
  reset(); refund('r1')
  imsMakesCreditNote = true
  assert.equal((await build('r1')).attachments, undefined, 'not stored: sent without waiting')
  creditNotePdf = Buffer.from('%PDF-1.4')
  assert.deepEqual((await build('r1')).attachments?.map((a) => a.filename), ['CreditNote-CN-1.pdf'])
  imsMakesCreditNote = false
  assert.equal((await build('r1')).attachments, undefined, 'switch off: only while documents are published')
})

test('a refunded import fee is named by its kind, returned or refunded in price only: in English with the language switch off', async () => {
  const fee = (id: string) => ({ id, description: 'Shop fee text', customerDescription: null, sku: null, wclcFeeKind: id === 'f1' ? 'uhf' : 'duty_fee' })
  reset(); order = { ...order, lines: [fee('f1'), fee('f2')] }
  refund('r1', { lines: [{ salesOrderLineId: 'f1', qty: 1, lineKind: 'sale' }, { salesOrderLineId: 'f2', qty: 0, lineKind: 'sale' }] })
  assert.match(plain((await build('r1')).text), /1 × EU customs fee\n\nREFUND RELATING TO\n\n- Import duty\n/)
  settings.customer_language_enabled = 'true'
  assert.match(plain((await build('r1')).text), /1 × EU-Zollgebühr[\s\S]*- Einfuhrzoll\n/)
})
