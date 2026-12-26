import assert from 'node:assert/strict'
import test from 'node:test'

import { OurFault } from '@/lib/domain/cart/comparison/run'
import { DummyPaymentRefusedError } from '@/lib/domain/cart/providers/dummy-payment'
import { LiveSettingMissing } from '@/lib/domain/cart/quote/live-deps'
import { TooSlow } from '@/lib/connectors/deadline'

/** The logs name an error by `name`, as a server build may shorten the class names: an error class of the cart engine sets its own. */
test('the error classes of the cart engine carry their names', () => {
  assert.deepEqual(
    [new TooSlow().name, new DummyPaymentRefusedError('x').name, new LiveSettingMissing('x').name, new OurFault().name],
    ['TooSlow', 'DummyPaymentRefusedError', 'LiveSettingMissing', 'OurFault'],
  )
})
