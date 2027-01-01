import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test, { mock } from 'node:test'

// The three customer e-mail builders over a mocked database: with `customer_language_enabled` off the output is what it was before the switch
// existed (tests/fixtures/customer-email-language-off.json was written down from that code), with it on the order's language is used.

const settings: Record<string, string> = {}
const order: Record<string, unknown> = {}
const shipment: Record<string, unknown> = {}
const organisationLogo: { documentLogoUrl?: string | null; logoUrl?: string | null } = {}

function reset(overrides: Record<string, unknown> = {}, values: Record<string, string> = {}) {
  for (const key of Object.keys(settings)) delete settings[key]
  Object.assign(settings, { storefront_customer_email_enabled: 'true', email_from_name: 'Example Shop', wc_url: 'https://shop.example.test' }, values)
  for (const key of Object.keys(order)) delete order[key]
  Object.assign(order, {
    id: 'cmtest0000000001', orderNumber: 'SO-TEST-1', externalOrderNumber: '5501', language: 'de', status: 'SHIPPED',
    customerEmail: 'customer@example.test', customerName: 'Kim Beispiel', currency: 'EUR', pricesIncludeVat: false,
    shoppingLinks: [], _count: { shoppingLinks: 0, lines: 1 }, billingAddress: null,
    shippingAddress: { line1: '12 Sample Road', city: 'Sampletown', postcode: '00000', country: 'DE' },
    subtotalForeign: 20, shippingForeign: 5, shippingService: 'DPD', trackingNumber: 'TRK123', taxForeign: 5, taxRateName: 'VAT', taxRatePercent: 0.2,
    totalForeign: 30, totalBase: 25, taxBase: 4, discountAmount: 0, storeCreditForeign: 0, storeCreditAssessment: null,
    invoiceNumber: 'INV-TEST-1', invoicedAt: new Date('2026-12-31T23:30:00Z'), paidAt: null, expectedDelivery: null, notes: null,
    createdAt: new Date('2026-12-30T10:00:00Z'), shippedAt: new Date('2027-01-02T10:00:00Z'), erasedAt: null, customer: null,
    lines: [{ description: 'Toolhead board', customerDescription: 'Werkzeugkopfplatine', sku: 'TB-1', qty: 2, unitPriceForeign: 10, discountAmount: 0, totalForeign: 20, taxForeign: 4, taxRate: { rate: 0.2 } }],
    shipments: [{ trackingNumber: 'TRK123', shippingService: 'DPD' }],
    ...overrides,
  })
  for (const key of Object.keys(shipment)) delete shipment[key]
  Object.assign(shipment, {
    orderId: 'cmtest0000000001', status: 'SHIPPED', trackingNumber: 'TRK123', shippingService: 'DPD', shippedAt: new Date('2027-01-02T10:00:00Z'),
    lines: [{ qty: 1, line: { description: 'Toolhead board', customerDescription: 'Werkzeugkopfplatine', sku: 'TB-1' } }],
  })
}

mock.module('@/lib/db', {
  namedExports: {
    db: {
      salesOrder: { findUnique: async () => ({ ...order }) },
      shipment: { findUnique: async () => ({ ...shipment }) },
      setting: {
        findUnique: async ({ where }: { where: { key: string } }) => (where.key in settings ? { key: where.key, value: settings[where.key] } : null),
        findMany: async ({ where }: { where: { key: { in: string[] } } }) => where.key.in.filter((key) => key in settings).map((key) => ({ key, value: settings[key] })),
      },
      // No document is marked as IMS's own, and IMS-made invoice PDFs are switched off.
      invoiceDocumentFetchState: { findUnique: async () => null },
      salesOrderInvoiceDocument: { findFirst: async () => null },
      organisation: { findFirst: async () => ({ ...organisationLogo, name: 'Example Ltd', legalName: 'Example Limited', addressLine1: '1 Example Street', city: 'Exampletown', postcode: 'EX1 1EX', country: 'GB', vatNumber: 'GB000000000', companyNumber: '00000000', email: 'info@example.test', phone: '01000 000000' }) },
      documentTemplate: { findUnique: async () => ({ headerNote: 'English header note', footerNote: 'English footer note' }) },
      currency: { findUnique: async () => null },
    },
  },
})
mock.module('@/lib/display-timezone', { namedExports: { getDisplayTimeZone: async () => 'Europe/London' } })
mock.module('@/lib/base-currency', { namedExports: { getBaseCurrencyDisplay: async () => ({ code: 'GBP', symbol: '£', symbolPosition: 'PREFIX' }) } })

const ID = 'cmtest0000000001'
const CASES: Array<[string, string, Record<string, unknown>]> = [
  ['confirmation', 'SALES_ORDER_CONFIRMATION', {}],
  ['storefront-confirmation', 'STOREFRONT_ORDER_CONFIRMATION', { _count: { shoppingLinks: 1 } }],
  ['invoice-unpaid', 'INVOICE', {}],
  ['invoice-paid', 'INVOICE', { paidAt: new Date('2027-01-01T10:00:00Z') }],
  ['dispatched', 'SHIPMENT_DISPATCHED', {}],
  ['dispatched-storefront', 'SHIPMENT_DISPATCHED', { _count: { shoppingLinks: 1 } }],
  ['partial', 'STOREFRONT_PARTIAL_SHIPMENT:sh1', { _count: { shoppingLinks: 1 }, status: 'PICKING' }],
  ['delivered', 'STOREFRONT_ORDER_DELIVERED', { _count: { shoppingLinks: 1 }, status: 'DELIVERED' }],
]

async function prepare(kind: string) {
  const { prepareQueuedEmail } = await import('@/lib/order-email')
  const email = await prepareQueuedEmail(kind, 'SalesOrder', ID)
  assert.ok(email, kind)
  return email
}

const GOLDEN = 'tests/fixtures/customer-email-language-off.json'

test('switch off (unset, false or a typo): every customer e-mail is byte for byte what it was', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: new Date('2027-01-03T12:00:00Z') })
  for (const value of [undefined, 'false', 'TRUE']) {
    const out: Record<string, unknown> = {}
    for (const [name, kind, overrides] of CASES) {
      reset(overrides, value === undefined ? {} : { customer_language_enabled: value })
      const { attachments, ...rest } = await prepare(kind)
      out[name] = { ...rest, attachments: attachments?.map((a) => a.filename) ?? null }
    }
    const json = `${JSON.stringify(out, null, 2)}\n`
    assert.equal(json, readFileSync(GOLDEN, 'utf8'), String(value))
  }
})

const on = { customer_language_enabled: 'true' }

test('switch on: every customer e-mail is in the order\'s language, with subject, HTML and plain text', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: new Date('2027-01-03T12:00:00Z') })
  const subjects: Record<string, string> = {
    confirmation: 'Deine Bestellung SO-TEST-1',
    'storefront-confirmation': 'Deine Bestellung SO-TEST-1',
    'invoice-unpaid': 'Rechnung INV-TEST-1 zu deiner Bestellung SO-TEST-1',
    'invoice-paid': 'Rechnung INV-TEST-1 zu deiner Bestellung SO-TEST-1',
    dispatched: 'Deine Bestellung SO-TEST-1 ist unterwegs',
    'dispatched-storefront': 'Deine Bestellung SO-TEST-1 ist unterwegs',
    partial: 'Ein Teil deiner Bestellung SO-TEST-1 ist unterwegs',
    delivered: 'Deine Bestellung SO-TEST-1 wurde zugestellt',
  }
  for (const [name, kind, overrides] of CASES) {
    reset(overrides, on)
    const email = await prepare(kind)
    assert.equal(email.subject, subjects[name], name)
    assert.match(email.html, /<html lang="de">/, name)
    assert.match(email.text!, /^Hallo Kim Beispiel,/, name)
    // The company's country and numbers in the footer too; no English template notes.
    assert.match(email.text!, /Example Limited, 1 Example Street, Exampletown EX1 1EX, Vereinigtes Königreich/, name)
    assert.match(email.text!, /USt-IdNr\. GB000000000/, name)
    assert.doesNotMatch(email.html, /English (header|footer) note/, name)
    assert.equal(email.singleSend, /storefront|partial|delivered/.test(name) ? true : undefined, name)
    if (/dispatched|partial/.test(name)) assert.match(email.html, /href="https:\/\/track\.dpd\.co\.uk\/parcels\/TRK123"/, name)
    if (/dispatched|partial|confirmation/.test(name)) assert.match(email.text!, /× Werkzeugkopfplatine \(TB-1\)/, name)
  }
})

const plain = (text: string) => text.replace(/\u00a0/g, ' ')

test('the language is the order\'s at send time: French, and English when missing or unknown', async () => {
  reset({ language: 'fr', status: 'DELIVERED', _count: { shoppingLinks: 1 } }, on)
  assert.equal((await prepare('STOREFRONT_ORDER_DELIVERED')).subject, 'Votre commande SO-TEST-1 a été livrée')
  for (const language of [null, 'nl']) {
    reset({ language, status: 'DELIVERED', _count: { shoppingLinks: 1 } }, on)
    assert.equal((await prepare('STOREFRONT_ORDER_DELIVERED')).subject, 'Your order SO-TEST-1 has been delivered')
  }
})

test('the confirmation figures add up, and figures without VAT say so; an order that does not add up shows the total alone', async () => {
  reset({}, on)
  assert.match(plain((await prepare('SALES_ORDER_CONFIRMATION')).text!), /Artikel ohne MwSt\.: 20,00 €\nVersand ohne MwSt\.: 5,00 €\nMwSt\.: 5,00 €\nGesamtbetrag: 30,00 €\n\n/)
  reset({ discountAmount: 2, totalForeign: 28 }, on)
  assert.match(plain((await prepare('SALES_ORDER_CONFIRMATION')).text!), /Rabatt ohne MwSt\.: -2,00 €/)
  reset({ pricesIncludeVat: true, totalForeign: 30, shippingForeign: 5 }, on)
  assert.match(plain((await prepare('SALES_ORDER_CONFIRMATION')).text!), /Artikel: 24,00 €\nVersand: 6,00 €\nGesamtbetrag: 30,00 €\nDarin enthaltene MwSt\.: 5,00 €/)
  reset({ totalForeign: 31 }, on)
  const text = plain((await prepare('SALES_ORDER_CONFIRMATION')).text!)
  assert.doesNotMatch(text, /Artikel|Versand|MwSt\.:|Darin enthaltene/)
  assert.match(text, /Gesamtbetrag: 31,00 €/)
})

test('store credit used on the order is a line of its own, so the figures add up', async () => {
  reset({ storeCreditForeign: 10, totalForeign: 20 }, on)
  assert.match(plain((await prepare('SALES_ORDER_CONFIRMATION')).text!), /Artikel ohne MwSt\.: 20,00 €\nVersand ohne MwSt\.: 5,00 €\nMwSt\.: 5,00 €\nEingelöstes Shop-Guthaben: -10,00 €\nGesamtbetrag: 20,00 €\n\n/)
  // Figures with VAT inside them: the VAT is that of the order, not of what is left to pay.
  reset({ pricesIncludeVat: true, storeCreditForeign: 28, totalForeign: 2 }, on)
  assert.match(plain((await prepare('SALES_ORDER_CONFIRMATION')).text!), /Eingelöstes Shop-Guthaben: -28,00 €\nGesamtbetrag: 2,00 €\nMwSt\. im Bestellwert vor Abzug des Guthabens: 5,00 €/)
})

test('invoice: a due date, 30 days after the invoice date in the shop\'s time zone, on an unpaid invoice only', async () => {
  reset({}, on)
  const unpaid = await prepare('INVOICE')
  assert.match(unpaid.text!, /Rechnungsdatum: 31\. Dezember 2026/)
  assert.match(unpaid.text!, /Bitte bezahle bis zum 30\. Januar 2027\./)
  reset({ paidAt: new Date('2027-01-01T10:00:00Z') }, on)
  const paid = await prepare('INVOICE')
  assert.doesNotMatch(paid.text!, /Bitte bezahle/)
  assert.match(paid.text!, /bereits bezahlt/)
})

test('a tracking link to a host that is not allowed is left out; the e-mail is still built', async (t) => {
  const warn = t.mock.method(console, 'warn', () => {})
  // A carrier name that is a property of every object makes a "link" that is no tracking page.
  reset({ shipments: [{ trackingNumber: 'TRK123', shippingService: 'constructor' }] }, on)
  const email = await prepare('SHIPMENT_DISPATCHED')
  assert.match(email.text!, /constructor, Sendungsnummer TRK123/)
  assert.doesNotMatch(email.html, /href=/)
  assert.equal(warn.mock.callCount(), 1)
})

test('an unlisted carrier links to the universal tracker, which is allowed', async () => {
  reset({ shipments: [{ trackingNumber: 'TRK 9', shippingService: 'Flat rate' }] }, on)
  assert.match((await prepare('SHIPMENT_DISPATCHED')).html, /href="https:\/\/t\.17track\.net\/en#nums=TRK%209"/)
})

test('the shop logo travels with the e-mail as an inline attachment, beside the document; no remote image; without a logo the e-mail is as before', async (t) => {
  organisationLogo.documentLogoUrl = '/window.svg'
  t.after(() => { delete organisationLogo.documentLogoUrl })
  reset({}, on)
  const email = await prepare('SALES_ORDER_CONFIRMATION')
  assert.match(email.html, /<img src="cid:shop-logo" width="50" height="50" alt="Example Shop"/)
  assert.equal(email.html.match(/<img|\ssrc=/g)!.length, 2, 'one image, one source')
  assert.deepEqual(email.attachments?.map((a) => [a.filename, a.contentType, a.cid]), [['Order-SO-TEST-1.pdf', undefined, undefined], ['logo.png', 'image/png', 'shop-logo']])
  assert.equal(email.attachments![1].content.subarray(1, 4).toString(), 'PNG')
  reset({}, on)
  assert.deepEqual((await prepare('SHIPMENT_DISPATCHED')).attachments?.map((a) => a.cid), ['shop-logo'])
  // A logo that cannot be read, or a path outside the public folder, is left out.
  for (const url of ['/no-such-logo.png', '/../package.json']) {
    organisationLogo.documentLogoUrl = url
    reset({}, on)
    const without = await prepare('SHIPMENT_DISPATCHED')
    assert.doesNotMatch(without.html, /<img/)
    assert.equal(without.attachments, undefined)
  }
})

test('a quotation is in the order\'s language with the language switch on, and as it was with it off', async () => {
  const quote = { isQuote: true, status: 'DRAFT', quoteValidUntil: new Date('2027-01-31T00:00:00Z') }
  reset(quote, { sales_quote_email_enabled: 'true' })
  const english = await prepare('SALES_QUOTE')
  assert.equal(english.subject, 'Quotation SO-TEST-1')
  assert.match(english.html, /Thank you for your enquiry\. Please find our quotation SO-TEST-1 attached, for/)
  reset(quote, { sales_quote_email_enabled: 'true', ...on })
  const german = await prepare('SALES_QUOTE')
  assert.equal(german.subject, 'Dein Angebot SO-TEST-1')
  assert.match(plain(german.text!), /Angebotsnummer: SO-TEST-1\nPreise gültig bis: 31\. Januar 2027\nGesamtbetrag: 30,00 €/)
  assert.match(german.text!, /keine Bestellung und keine Rechnung/)
  assert.doesNotMatch(german.html, /English (header|footer) note/)
  assert.deepEqual(german.attachments?.map((a) => a.filename), ['Quote-SO-TEST-1.pdf'])
})
