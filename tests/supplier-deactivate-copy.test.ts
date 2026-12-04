import assert from 'node:assert/strict'
import test from 'node:test'

import { supplierDeactivateCopy } from '@/lib/suppliers/deactivate-copy'

test('deactivate confirmation names the supplier and states what happens', () => {
  const copy = supplierDeactivateCopy('Acme Filament Ltd')
  assert.equal(copy.title, 'Deactivate Acme Filament Ltd?')
  assert.equal(copy.confirmLabel, 'Deactivate supplier')
  assert.ok(copy.effects.some((line) => /no longer be offered/.test(line)))
  assert.ok(copy.effects.some((line) => /not deleted/.test(line)))
})
