import assert from 'node:assert/strict'
import test from 'node:test'

import { shopOrderGet, shopProductGet } from '@/lib/domain/cart/comparison/shop-reads'

const CREDS = { ok: true as const, url: 'https://shop.example.invalid', key: 'ck_secretkey', secret: 'cs_secretsecret' }
const answering = (status: number, body: unknown, contentType = 'application/json') => {
  const calls: { url: string; init: RequestInit }[] = []
  const fetchImpl = (async (url: string, init: RequestInit) => {
    calls.push({ url: String(url), init })
    return new Response(typeof body === 'string' ? body : JSON.stringify(body), { status, headers: { 'content-type': contentType } })
  }) as never
  return { calls, fetchImpl }
}

test('the order read is a GET of that order, and answers not_found only for the shop saying it has no such order', async () => {
  const ok = answering(200, { id: 77, number: '77' })
  assert.deepEqual(await shopOrderGet(CREDS, '77', ok.fetchImpl), { ok: true, order: { id: 77, number: '77' } })
  assert.deepEqual([ok.calls.length, ok.calls[0]!.url, ok.calls[0]!.init.method], [1, 'https://shop.example.invalid/wp-json/wc/v3/orders/77', 'GET'])
  assert.ok(ok.calls[0]!.init.signal)
  const code = async (status: number, body: unknown, type?: string) => shopOrderGet(CREDS, '77', answering(status, body, type).fetchImpl)
  assert.deepEqual(await code(404, { code: 'woocommerce_rest_shop_order_invalid_id' }), { ok: false, code: 'not_found' })
  assert.deepEqual(await code(404, { code: 'rest_no_route' }), { ok: false, code: 'rest_no_route' })
  assert.deepEqual(await code(400, { code: 'woocommerce_rest_shop_order_invalid_id' }), { ok: false, code: 'woocommerce_rest_shop_order_invalid_id' })
  assert.deepEqual(await code(404, '<html>gone</html>', 'text/html'), { ok: false, code: 'http_404' })
  assert.deepEqual(await code(503, { code: 'Not A Code, with an address' }), { ok: false, code: 'http_503' })
  assert.deepEqual(await code(200, 'maintenance', 'text/html'), { ok: false, code: 'not_json' })
  assert.deepEqual(await code(200, '{'), { ok: false, code: 'unreadable' })
  assert.deepEqual(await code(200, { id: 78 }), { ok: false, code: 'bad_order' })
  assert.deepEqual(await code(200, [{ id: 77 }]), { ok: false, code: 'bad_order' })
})

test('the order read sends nothing for an id that is no number, and a failed request keeps its text to itself', async () => {
  const never = answering(200, {})
  assert.deepEqual(await shopOrderGet(CREDS, '7/../../users', never.fetchImpl), { ok: false, code: 'bad_external_id' })
  assert.equal(never.calls.length, 0)
  const failed = await shopOrderGet(CREDS, '77', (async () => { throw new Error('https://shop.example.invalid ck_secretkey') }) as never)
  assert.deepEqual(failed, { ok: false, code: 'request_failed' })
})

test('the product read takes the price and sale fields only, and only the shop saying so makes a product deleted', async () => {
  const body = { id: 9, virtual: false, regular_price: '12.00', sale_price: '10.00', date_on_sale_from_gmt: '2026-12-01T00:00:00', date_on_sale_to_gmt: null, name: 'ignored' }
  const ok = answering(200, body)
  assert.deepEqual(await shopProductGet(CREDS, 5, 9, ok.fetchImpl), { ok: true, product: { regular: '12.00', sale: '10.00', saleFrom: '2026-12-01T00:00:00', saleTo: null, virtual: false } })
  assert.equal(ok.calls[0]!.url, 'https://shop.example.invalid/wp-json/wc/v3/products/5/variations/9?_fields=id%2Cvirtual%2Cregular_price%2Csale_price%2Cdate_on_sale_from_gmt%2Cdate_on_sale_to_gmt')
  const plain = answering(200, { id: 5, regular_price: '', sale_price: '' })
  assert.deepEqual(await shopProductGet(CREDS, 5, 0, plain.fetchImpl), { ok: true, product: { regular: null, sale: null, saleFrom: null, saleTo: null, virtual: false } })
  assert.ok(plain.calls[0]!.url.startsWith('https://shop.example.invalid/wp-json/wc/v3/products/5?'))
  const of = async (status: number, payload: unknown) => shopProductGet(CREDS, 5, 0, answering(status, payload).fetchImpl)
  assert.deepEqual(await of(404, { code: 'woocommerce_rest_product_invalid_id' }), { ok: true, product: null })
  assert.deepEqual(await of(404, { code: 'rest_no_route' }), { ok: false, code: 'rest_no_route' })
  assert.deepEqual(await of(200, { id: 6, regular_price: '1.00' }), { ok: false, code: 'bad_product' })
  assert.deepEqual(await of(200, { id: 5, regular_price: 'x' }), { ok: false, code: 'bad_product' })
  assert.deepEqual(await of(500, {}), { ok: false, code: 'http_500' })
})
