import assert from 'node:assert/strict'
import test from 'node:test'

import {
  goodsCameBackValue,
  initialReturnWarehouseId,
  REFUND_GOODS_QUESTION_UNANSWERED,
  REFUND_GOODS_WAREHOUSE_MISSING,
  REFUND_GOODS_WAREHOUSE_UNWANTED,
  refundRefusalNeedsReload,
  returnQuestionRefusal,
  returnWarehouseToSend,
} from '@/lib/domain/sales/refund-return-question'

test('a partly shipped order starts with no return warehouse; other orders keep the default', () => {
  assert.equal(initialReturnWarehouseId({ partlyShipped: true, anyShipped: true, defaultWarehouseId: 'w' }), '')
  assert.equal(initialReturnWarehouseId({ partlyShipped: false, anyShipped: true, defaultWarehouseId: 'w' }), 'w', 'all shipped')
  assert.equal(initialReturnWarehouseId({ partlyShipped: false, anyShipped: false, defaultWarehouseId: 'w' }), '', 'nothing shipped')
})

test('a partly shipped order cannot be refunded before the question is answered, and the answer must agree with the warehouse', () => {
  const ask = (answer: '' | 'yes' | 'no', returnWarehouseId: string) => returnQuestionRefusal({
    partlyShipped: true, goodsCameBack: goodsCameBackValue(answer), returnWarehouseId: returnWarehouseToSend({ partlyShipped: true, answer, returnWarehouseId }),
  })
  assert.equal(ask('', ''), REFUND_GOODS_QUESTION_UNANSWERED)
  assert.equal(ask('', 'w'), REFUND_GOODS_QUESTION_UNANSWERED)
  assert.equal(ask('yes', ''), REFUND_GOODS_WAREHOUSE_MISSING)
  assert.equal(ask('yes', 'w'), null)
  assert.equal(ask('no', ''), null)
  assert.equal(ask('no', 'w'), null, 'a warehouse picked before the answer changed to No is not sent')
  assert.equal(returnWarehouseToSend({ partlyShipped: true, answer: 'no', returnWarehouseId: 'w' }), undefined)
  assert.equal(returnQuestionRefusal({ partlyShipped: true, goodsCameBack: false, returnWarehouseId: 'w' }), REFUND_GOODS_WAREHOUSE_UNWANTED)
})

test('an order that is not partly shipped is never asked', () => {
  assert.equal(returnQuestionRefusal({ partlyShipped: false, goodsCameBack: undefined, returnWarehouseId: undefined }), null)
  assert.equal(returnQuestionRefusal({ partlyShipped: false, goodsCameBack: undefined, returnWarehouseId: 'w' }), null)
  assert.equal(returnWarehouseToSend({ partlyShipped: false, answer: '', returnWarehouseId: 'w' }), 'w')
})

test('only the unanswered-question refusal reloads the order, so a page loaded before the first shipment can ask it', () => {
  assert.equal(refundRefusalNeedsReload(REFUND_GOODS_QUESTION_UNANSWERED), true)
  assert.equal(refundRefusalNeedsReload(REFUND_GOODS_WAREHOUSE_MISSING), false)
  assert.equal(refundRefusalNeedsReload('Refund exceeds what is left'), false)
  assert.equal(refundRefusalNeedsReload(undefined), false)
})
