import assert from 'node:assert/strict'
import test from 'node:test'

import { testBalanceLedger } from '../../../lib/domain/cart/providers/balance-ledger'

test('the test ledger refuses an instance that is not declared, known and not production', () => {
  for (const env of [
    {}, { NODE_ENV: 'development' }, { IMS_INSTANCE_ROLE: '' }, { IMS_INSTANCE_ROLE: 'production' }, { IMS_INSTANCE_ROLE: ' Production ' },
    { IMS_INSTANCE_ROLE: 'prod' }, { IMS_INSTANCE_ROLE: 'production', E2E_TEST_MODE: '1' },
  ]) {
    assert.throws(() => testBalanceLedger(env), /declared non-production/, JSON.stringify(env))
  }
})

test('the test ledger works on each declared non-production instance', async () => {
  for (const role of ['stage', 'development', 'e2e']) {
    const ledger = testBalanceLedger({ IMS_INSTANCE_ROLE: role })
    assert.deepEqual(await ledger.reserve({ index: 0, amount: '30.00', checkoutId: 'c1' }), { ok: true })
    assert.deepEqual(await ledger.reserve({ index: 0, amount: '30.00', checkoutId: 'c1' }), { ok: true }, 'repeated safely')
    await ledger.capture('c1')
    await ledger.release('c1')
    await ledger.release('no-such-checkout')
  }
})
