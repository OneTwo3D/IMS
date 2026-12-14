import assert from 'node:assert/strict'
import test from 'node:test'

import { removalsCoveredByRestoration } from '@/lib/domain/accounting/removal-credit-note-lifecycle'

/** A restoration covers the OUTSTANDING removals of an order (credited or not), newest first. Nothing here reaches a network or a database. */
test('a restoration covers removals newest first, whole amounts only; a removal only partly covered reports what is still missing', () => {
  const removals = [
    { id: 'a', amountForeign: '30', createdAt: new Date('2026-11-01') },
    { id: 'b', amountForeign: '20', createdAt: new Date('2026-11-05') },
  ]
  assert.deepEqual(removalsCoveredByRestoration(removals, '20').covered, ['b'])
  const full = removalsCoveredByRestoration(removals, '50')
  assert.deepEqual(full.covered, ['b', 'a'])
  assert.equal(full.leftover.toNumber(), 0)
  const partial = removalsCoveredByRestoration(removals, '25')
  assert.deepEqual(partial.covered, ['b'])
  assert.deepEqual(partial.partlyCovered.map((p) => [p.id, p.missing.toNumber()]), [['a', 25]])
})
