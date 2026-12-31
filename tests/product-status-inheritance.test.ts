import assert from 'node:assert/strict'
import { test } from 'node:test'

import { effectiveStatus, lifecycleFields, ownStatusOf } from '@/lib/products/status-inheritance'
import { deriveLifecycleStatusFromWooStatus } from '@/lib/products/lifecycle'

const D = 'DRAFT', A = 'ACTIVE', E = 'EOL', X = 'ARCHIVED', C = 'COMPONENT'

test('the shown status for every own status under every parent status', () => {
  // [own, parent, shown]
  const table = [
    [D, A, D], [A, A, A], [E, A, E], [X, A, X], [C, A, C],
    [D, D, D], [A, D, D], [E, D, D], [X, D, X], [C, D, D],
    [D, E, D], [A, E, E], [E, E, E], [X, E, X], [C, E, C],
    [D, X, X], [A, X, X], [E, X, X], [X, X, X], [C, X, X],
    [D, C, C], [A, C, C], [E, C, C], [X, C, X], [C, C, C],
  ] as const
  assert.equal(new Set(table.map(([own, parent]) => `${own}/${parent}`)).size, 25)
  for (const [own, parent, shown] of table) assert.equal(effectiveStatus(own, parent), shown, `own ${own} under ${parent}`)
  for (const own of [D, A, E, X, C] as const) assert.equal(effectiveStatus(own, null), own, `own ${own} with no parent`)
})

test('the written columns keep the own status and derive active from the shown one', () => {
  assert.deepEqual(lifecycleFields(A, X), { ownLifecycleStatus: A, lifecycleStatus: X, active: false })
  assert.deepEqual(lifecycleFields(X, D), { ownLifecycleStatus: X, lifecycleStatus: X, active: false })
  assert.equal(ownStatusOf({ lifecycleStatus: D, ownLifecycleStatus: null }), D)
  assert.equal(ownStatusOf({ lifecycleStatus: D, ownLifecycleStatus: E }), E)
})

test('a shop import leaves End of life and Archived alone; Draft and Active follow the shop', () => {
  for (const shop of ['publish', 'draft', 'private']) {
    assert.equal(deriveLifecycleStatusFromWooStatus(shop, E), E)
    assert.equal(deriveLifecycleStatusFromWooStatus(shop, X), X)
  }
  assert.equal(deriveLifecycleStatusFromWooStatus('publish', D), A)
  assert.equal(deriveLifecycleStatusFromWooStatus('draft', A), D)
})
