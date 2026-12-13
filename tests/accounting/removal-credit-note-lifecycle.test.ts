import assert from 'node:assert/strict'
import test from 'node:test'

import { removalsCoveredByRestoration } from '@/lib/domain/accounting/removal-credit-note-lifecycle'

/**
 * o3d-hqvrp.395: a removal credit note staged behind the outbound write hold is WITHDRAWN when the payment is restored before it is released. Nothing here reaches a network or a database.
 */
test('a restoration covers removals newest first, whole amounts only; the rest is for a person', () => {
  const removals = [
    { id: 'a', refundId: 'ra', amountForeign: '30', createdAt: new Date('2026-11-01') },
    { id: 'b', refundId: 'rb', amountForeign: '20', createdAt: new Date('2026-11-05') },
  ]
  assert.deepEqual(removalsCoveredByRestoration(removals, '20'), { covered: ['rb'], partlyCovered: [], leftover: removalsCoveredByRestoration(removals, '20').leftover })
  const full = removalsCoveredByRestoration(removals, '50')
  assert.deepEqual(full.covered, ['rb', 'ra'])
  assert.equal(full.leftover.toNumber(), 0)
  const partial = removalsCoveredByRestoration(removals, '25')
  assert.deepEqual(partial.covered, ['rb'])
  assert.deepEqual(partial.partlyCovered, ['ra'])
})
