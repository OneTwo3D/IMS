import assert from 'node:assert/strict'
import { test } from 'node:test'
import { matchRefundedFeeLines } from '../../lib/connectors/woocommerce/sync/refund-line-link.ts'
import { planShopTextRefresh, type RefreshProduct } from '../../lib/connectors/woocommerce/sync/shop-text-refresh.ts'
import { carriedCustomerWording, customerLineText, inCustomerWording, readShopOrderLanguage, staffLineName } from '../../lib/domain/sales/line-wording.ts'

test('the order language is the two-letter code of the shop\'s lang, or null', () => {
  assert.deepEqual(['de', 'de_DE', 'FR-fr', 'en', '', 'german', undefined, 3].map(readShopOrderLanguage), ['de', 'de', 'fr', 'en', null, null, null, null])
})

test('a variation is named as an English order names it, and the customer reads their own wording', () => {
  assert.equal(staffLineName({ name: 'Board — 2-pin / Black', parent: { name: 'Board' } }), 'Board - 2-pin, Black')
  assert.equal(staffLineName({ name: 'Board — V2 / Black' }), 'Board — V2 / Black')
  const line = { description: 'Board', customerDescription: 'Platine' }
  assert.equal(customerLineText(line), 'Platine')
  assert.equal(customerLineText({ description: 'Board', customerDescription: null }), 'Board')
  assert.equal(inCustomerWording('Board (restocked)', line), 'Board (restocked)'.replace('Board', 'Platine'))
  assert.equal(inCustomerWording('Boardroom', line), 'Boardroom')
  assert.equal(inCustomerWording('Goodwill', line), 'Goodwill')
})

test('an edit keeps the wording only of a line whose product and text are unchanged', () => {
  const before = [{ productId: 'p', description: 'Board', customerDescription: 'Platine' }]
  assert.equal(carriedCustomerWording(before, { productId: 'p', description: 'Board' }), 'Platine')
  assert.equal(carriedCustomerWording(before, { productId: 'q', description: 'Board' }), null)
  assert.equal(carriedCustomerWording(before, { productId: 'p', description: 'Board, black' }), null)
})

test('a refunded fee matches its line by name whether the stored name was cleaned or not', () => {
  for (const stored of ['Handling & packing', 'Handling &amp; packing']) {
    const lines = [{ id: 'fee', productId: null, externalLineItemId: null, externalFeeItemId: null, description: stored }]
    assert.deepEqual(matchRefundedFeeLines([{ name: 'Handling &amp; packing' }], lines), ['fee'], stored)
  }
})

test('the refresh changes only texts the old import wrote, and lists the rest', async () => {
  const product = (over: Partial<RefreshProduct>): RefreshProduct => ({ id: over.sku ?? 'x', sku: 'x', name: 'n', description: null, externalProductId: '1', parentExternalProductId: null, ...over })
  const read = async (path: string) => ({
    data: path === '/products'
      ? [
          { id: 1, sku: 'A', name: 'Fan &#8211; 5&nbsp;V', short_description: '<p>One</p>\n<p>Two</p>' },
          { id: 2, sku: 'B', name: 'Shop name', description: '<p>x</p>' },
        ]
      : [{ id: 3, sku: 'C', description: '<p>a&nbsp;b</p>', attributes: [{ option: '2&nbsp;m' }] }],
  })
  const { changes, skipped } = await planShopTextRefresh([
    product({ sku: 'A', name: 'Fan &#8211; 5&nbsp;V', description: 'One Two', externalProductId: '1' }),
    product({ sku: 'B', name: 'My own name', description: 'x', externalProductId: '2' }),
    product({ sku: 'C', name: 'Fan &#8211; 5&nbsp;V — 2&nbsp;m', description: 'a&nbsp;b', externalProductId: '3', parentExternalProductId: '1' }),
    product({ sku: 'D', externalProductId: '9' }),
  ], read)
  assert.deepEqual(changes.map((c) => [c.sku, c.field, c.to]), [
    ['A', 'name', 'Fan – 5 V'], ['A', 'description', 'One\n\nTwo'],
    ['C', 'name', 'Fan – 5 V — 2 m'], ['C', 'description', 'a b'],
  ].map(([sku, field, to]) => [sku, field, to]))
  assert.deepEqual(skipped.map((s) => [s.sku, s.field]), [['B', 'name'], ['D', 'product']])
})
