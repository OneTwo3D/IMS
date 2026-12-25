/**
 * Linking a refunded WooCommerce fee line to the ORIGINAL order fee line: by the stored fee item id (`_refunded_item_id` against `externalFeeItemId`) when the order has one, by NAME only for an order imported before the id was stored.
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import * as linkNs from '../../lib/connectors/woocommerce/sync/refund-line-link.ts'
import * as fieldMappingNs from '../../lib/connectors/woocommerce/sync/field-mapping.ts'

function unwrap<T extends object>(ns: T): T {
  return ('default' in ns ? (ns as { default: T }).default : ns) as T
}
const { matchRefundedFeeLines } = unwrap(linkNs)
const { mapWcFeeLines } = unwrap(fieldMappingNs)

const orderFee = (id: string, description: string, externalFeeItemId: number | null) => ({ id, productId: null, externalLineItemId: null, externalFeeItemId, description })
const goods = { id: 'g1', productId: 'p1', externalLineItemId: 7, externalFeeItemId: null, description: 'Widget' }
const refundFee = (name: string, refundedItemId?: number) => ({ name, total: '2.00', total_tax: '0.40', meta_data: refundedItemId === undefined ? [] : [{ key: '_refunded_item_id', value: String(refundedItemId) }] })

test('two fees with the same name are refunded separately and each links by its own item id', () => {
  const lines = [goods, orderFee('f1', 'Handling', 501), orderFee('f2', 'Handling', 502)]
  assert.deepEqual(matchRefundedFeeLines([refundFee('Handling', 502)], lines), ['f2'])
  assert.deepEqual(matchRefundedFeeLines([refundFee('Handling', 501)], lines), ['f1'])
  assert.deepEqual(matchRefundedFeeLines([refundFee('Handling', 501), refundFee('Handling', 502)], lines), ['f1', 'f2'])
})

test('a fee renamed in the storefront still links by id', () => {
  const lines = [orderFee('f1', 'EU Customs Fee', 601)]
  assert.deepEqual(matchRefundedFeeLines([refundFee('Customs handling (renamed)', 601)], lines), ['f1'])
})

test('the same order fee named twice in one refund is linked once only', () => {
  const lines = [orderFee('f1', 'Handling', 501)]
  assert.deepEqual(matchRefundedFeeLines([refundFee('Handling', 501), refundFee('Handling', 501)], lines), ['f1', null])
})

test('an id the order does not hold is unmatched, never guessed by name, once the order stores fee ids', () => {
  const lines = [orderFee('f1', 'Handling', 501)]
  assert.deepEqual(matchRefundedFeeLines([refundFee('Handling', 999)], lines), [null])
})

test('an order imported before the id was stored keeps the name match, even when the refund line names an item id', () => {
  const legacy = [goods, orderFee('f1', 'Handling', null), orderFee('f2', 'Gift wrap', null)]
  assert.deepEqual(matchRefundedFeeLines([refundFee('handling ', 501), refundFee('Gift wrap')], legacy), ['f1', 'f2'])
  const dup = [orderFee('f1', 'Handling', null), orderFee('f2', 'Handling', null)]
  assert.deepEqual(matchRefundedFeeLines([refundFee('Handling', 501)], dup), [null])
})

test('a refund fee line without the item id meta falls back to the name on an order that stores ids', () => {
  const lines = [orderFee('f1', 'Handling', 501), orderFee('f2', 'Gift wrap', 502)]
  assert.deepEqual(matchRefundedFeeLines([refundFee('Gift wrap')], lines), ['f2'])
})

test('the importer maps the WooCommerce fee item id onto the fee line and leaves the goods item id null', () => {
  const [line] = mapWcFeeLines([{ id: 777, name: 'Handling', total: '2.00', total_tax: '0.40', taxes: [], meta_data: [] }])
  assert.equal(line!.externalFeeItemId, 777)
  assert.equal(line!.externalLineItemId, null)
})
