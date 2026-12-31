/**
 * A multi-purpose voucher / gift-card line on a WooCommerce order that carries no WooCommerce tax rate id posts to Xero on NONE (No VAT), as the owner ruled: it is not a supply for VAT when issued.
 * It must not fall to the order default (which would add VAT) and must not be refused (it names its kind, `gift-card-no-tax`). A normal goods line with no rate id is unchanged, and so is a mixed order.
 */
import assert from 'node:assert/strict'
import test, { mock } from 'node:test'

mock.module('@/lib/db', {
  namedExports: { db: { product: { findMany: async () => [] } } },
})

const fieldMapping = () => import('@/lib/connectors/woocommerce/sync/field-mapping')
const orderImport = () => import('@/lib/connectors/woocommerce/sync/order-import')
const xeroInvoices = () => import('@/lib/connectors/xero/invoices')

import type { WcLineItem } from '@/lib/connectors/woocommerce/sync/types'

function line(id: number, name: string, total: string, totalTax: string, opts: { voucher?: unknown[]; rateId?: number } = {}): WcLineItem {
  return {
    id, name, product_id: 0, variation_id: 0, quantity: 1, tax_class: '', subtotal: total, subtotal_tax: totalTax, total, total_tax: totalTax, sku: '', price: Number(total),
    taxes: opts.rateId ? [{ id: opts.rateId, total: totalTax }] : [],
    meta_data: (opts.voucher ?? []).map((value, i) => ({ id: id * 10 + i, key: '_o3d_is_voucher', value })),
  } as never
}

const ORDER_DEFAULT = 'OUTPUT2'

/** What the importer sends per line: the same two functions, in the same order of precedence, as resolveWcInvoiceTaxTypes and the payload build. */
async function posted(mapped: Awaited<ReturnType<Awaited<ReturnType<typeof fieldMapping>>['mapWcLineItems']>>) {
  const { resolveWcLineAccountingTaxType } = await orderImport()
  return mapped.map((l) => {
    const taxType = resolveWcLineAccountingTaxType({
      forceNoTax: (l.isFeeLine === true ? l.forceNoTax : undefined) || l.giftCardNoTax || undefined,
      baseTaxType: ORDER_DEFAULT, reverseCharge: false, reverseChargeSalesTaxType: '',
    })
    return { description: l.description, quantity: 1, unitAmount: l.unitPriceForeign, accountCode: '200', taxType, ...(l.giftCardNoTax ? { noTaxKind: 'gift-card-no-tax' as const } : {}) }
  })
}

async function invoice(lines: Awaited<ReturnType<typeof posted>>) {
  const { buildSalesInvoicePayload } = await xeroInvoices()
  return buildSalesInvoicePayload({ invoiceNumber: 'WC-1', contactName: 'A Customer', date: '2026-12-01', currency: 'GBP', lines }, 'AUTHORISED', 'contact-1', new Set<string>(), 'GBP')
}

test('gift-card line with no tax rate id posts on NONE, naming its kind, and the connector accepts it', async () => {
  const { mapWcLineItems } = await fieldMapping()
  const mapped = await mapWcLineItems([line(1, 'Gift card', '25.00', '0.00', { voucher: ['yes'] })], 1)
  assert.equal(mapped[0]!.giftCardNoTax, true)
  assert.equal(mapped[0]!.externalTaxRateId, null)
  const [l] = await posted(mapped)
  assert.equal(l!.taxType, 'NONE')
  assert.equal(l!.noTaxKind, 'gift-card-no-tax')
  const doc = await invoice([l!])
  assert.equal((doc as { LineItems: Array<{ TaxType: string }> }).LineItems[0]!.TaxType, 'NONE')
})

test('the voucher flag is read like the EU regime reads it: true/1/yes all count, disagreeing or missing entries do not', async () => {
  const { mapWcLineItems } = await fieldMapping()
  const mapped = await mapWcLineItems([
    line(1, 'a', '10.00', '0.00', { voucher: ['1'] }),
    line(2, 'b', '10.00', '0.00', { voucher: ['yes', 'no'] }),
    line(3, 'c', '10.00', '0.00', { voucher: ['no'] }),
    line(4, 'd', '10.00', '0.00', { voucher: [] }),
    line(5, 'e', '10.00', '0.00', { voucher: [''] }),
  ], 1)
  assert.deepEqual(mapped.map((l) => l.giftCardNoTax === true), [true, false, false, false, false])
})

test('a gift card that DOES name a tax rate id, or carries tax, is left to the normal resolution', async () => {
  const { mapWcLineItems } = await fieldMapping()
  const mapped = await mapWcLineItems([
    line(1, 'zero-rated voucher', '25.00', '0.00', { voucher: ['yes'], rateId: 9 }),
    line(2, 'taxed voucher, no rate id', '25.00', '5.00', { voucher: ['yes'] }),
  ], 1)
  assert.deepEqual(mapped.map((l) => l.giftCardNoTax), [undefined, undefined])
  assert.deepEqual((await posted(mapped)).map((l) => l.taxType), [ORDER_DEFAULT, ORDER_DEFAULT])
})

test('a normal goods line with no tax rate id is unchanged: the order default, no no-tax kind', async () => {
  const { mapWcLineItems } = await fieldMapping()
  const mapped = await mapWcLineItems([line(1, 'Widget', '25.00', '0.00', { voucher: ['no'] }), line(2, 'Gadget', '10.00', '0.00')], 1)
  assert.deepEqual(mapped.map((l) => l.giftCardNoTax), [undefined, undefined])
  const lines = await posted(mapped)
  assert.deepEqual(lines.map((l) => l.taxType), [ORDER_DEFAULT, ORDER_DEFAULT])
  assert.deepEqual(lines.map((l) => l.noTaxKind), [undefined, undefined])
})

test('mixed order: only the gift-card line goes to NONE; goods keep their rate; the document builds', async () => {
  const { mapWcLineItems } = await fieldMapping()
  const mapped = await mapWcLineItems([
    line(1, 'Widget', '100.00', '20.00', { rateId: 5 }),
    line(2, 'Gift card', '25.00', '0.00', { voucher: ['yes'] }),
    line(3, 'Gadget', '10.00', '0.00', { voucher: ['no'] }),
  ], 1)
  const lines = await posted(mapped)
  assert.deepEqual(lines.map((l) => l.taxType), [ORDER_DEFAULT, 'NONE', ORDER_DEFAULT])
  assert.deepEqual(lines.map((l) => l.noTaxKind), [undefined, 'gift-card-no-tax', undefined])
  const doc = await invoice(lines)
  assert.deepEqual((doc as { LineItems: Array<{ TaxType: string }> }).LineItems.map((l) => l.TaxType), [ORDER_DEFAULT, 'NONE', ORDER_DEFAULT])
})

test('NONE without a named kind is still refused by the connector', async () => {
  const lines = (await posted([{ description: 'x', qty: 1, unitPriceForeign: 5, forceNoTax: undefined, giftCardNoTax: true } as never]))
  const { noTaxKind: _k, ...bare } = lines[0]!
  await assert.rejects(() => invoice([bare as never]))
})

test('the flag stored on the order line: yes, no or not recorded, whatever the tax', async () => {
  const { mapWcLineItems } = await fieldMapping()
  const mapped = await mapWcLineItems([
    line(1, 'card', '25.00', '0.00', { voucher: ['yes'] }),
    line(2, 'taxed card', '25.00', '5.00', { voucher: ['1'], rateId: 9 }),
    line(3, 'goods', '10.00', '0.00', { voucher: ['no', 'no'] }),
    line(4, 'disagreeing', '10.00', '0.00', { voucher: ['yes', 'no'] }),
    line(5, 'silent', '10.00', '0.00'),
    line(6, 'unknown', '10.00', '0.00', { voucher: ['unknown'] }),
    line(7, 'empty', '10.00', '0.00', { voucher: [''] }),
  ], 1)
  assert.deepEqual(mapped.map((l) => l.giftCard ?? null), [true, true, false, null, null, null, null])
})
