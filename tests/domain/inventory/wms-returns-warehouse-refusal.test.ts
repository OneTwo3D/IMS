import assert from 'node:assert/strict'
import test from 'node:test'
import { reactivationReturnsWarehouseRefusal } from '../../../lib/domain/inventory/wms-returns-warehouse'

test('the re-activation refusal names steps that work: a deactivated binding cannot be edited', () => {
  const message = reactivationReturnsWarehouseRefusal('The returns warehouse must be an active warehouse.')
  assert.match(message, /cannot be re-activated/)
  assert.match(message, /must be an active warehouse/, 'keeps the underlying reason')
  assert.doesNotMatch(message, /Change Returns go to and save/i, 'the bindings table disables Returns go to on a deactivated binding')
  assert.match(message, /cannot be edited/)
  assert.match(message, /re-activate the binding again/)
})
