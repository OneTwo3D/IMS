import assert from 'node:assert/strict'
import test from 'node:test'
import { goodsOrderMismatch, transferMismatch, type ExistingGoodsOrder, type WantedGoodsOrder } from '../../lib/qoblex-delta/resume-verify.ts'

test('a tax-inclusive order is compared on the amount Qoblex gives, whatever tax IMS split out of it', () => {
  const wanted: WantedGoodsOrder = { supplierName: 'Acme', currency: 'GBP', pricesIncludeVat: true, destinationWarehouseId: 'w', additionalCostForeign: 0, lines: [{ productId: 'p', qty: 3, unitCostForeign: 12, discountAmount: 0 }] }
  const existing: ExistingGoodsOrder = { type: 'GOODS', supplierName: 'acme ', currency: 'gbp', pricesIncludeVat: true, discountAmount: 0, destinationWarehouseId: 'w', directFreightForeign: '0', lines: [{ productId: 'p', qty: '3.0000', totalForeign: '30.0000', taxForeign: '6.0000', purchaseUnitId: null, purchaseUnitQty: null }] }
  assert.equal(goodsOrderMismatch(existing, wanted), null)
  assert.equal(goodsOrderMismatch({ ...existing, lines: [{ ...existing.lines[0], taxForeign: '0' }] }, wanted), 'the prices differ')
  assert.equal(goodsOrderMismatch({ ...existing, discountAmount: '1.00' }, wanted), 'it has an order discount')
  assert.equal(goodsOrderMismatch({ ...existing, type: 'FREIGHT' }, wanted), 'it is not a goods purchase order')
  // The order's own shipping and discount (one additional cost) is part of what must match, whatever it is called in IMS.
  assert.equal(goodsOrderMismatch(existing, { ...wanted, additionalCostForeign: 25.5 }), 'the shipping and discount costs differ')
  assert.equal(goodsOrderMismatch({ ...existing, directFreightForeign: '25.5000' }, { ...wanted, additionalCostForeign: 25.5 }), null)
  assert.equal(goodsOrderMismatch({ ...existing, destinationWarehouseId: 'other' }, wanted), 'the destination warehouse differs')
  assert.equal(goodsOrderMismatch({ ...existing, destinationWarehouseId: 'other' }, { ...wanted, destinationWarehouseId: null }), null)
})

test('transfer quantities are compared per product, ignoring lines the sync never writes', () => {
  const at = { fromWarehouseId: 'a', toWarehouseId: 'b' }
  const existing = { ...at, lines: [{ productId: 'p', qty: '3.0000' }] }
  assert.equal(transferMismatch(existing, { ...at, lines: [{ productId: 'p', qty: 1 }, { productId: 'q', qty: 0 }, { productId: 'p', qty: 2 }] }), null)
  assert.equal(transferMismatch(existing, { ...at, toWarehouseId: 'c', lines: existing.lines }), 'the destination warehouse differs')
})
