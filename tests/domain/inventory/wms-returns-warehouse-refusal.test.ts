import assert from 'node:assert/strict'
import test from 'node:test'
import { reactivationReturnsWarehouseRefusal } from '../../../lib/domain/inventory/wms-returns-warehouse'

test('the re-activation refusal points to changing Returns go to on the deactivated binding', () => {
  const message = reactivationReturnsWarehouseRefusal('The returns warehouse must be an active warehouse.')
  assert.match(message, /cannot be re-activated/)
  assert.match(message, /must be an active warehouse/, 'keeps the underlying reason')
  assert.match(message, /Change Returns go to on the deactivated binding/)
  assert.match(message, /Same as binding warehouse/)
  assert.doesNotMatch(message, /cannot be edited/)
})
