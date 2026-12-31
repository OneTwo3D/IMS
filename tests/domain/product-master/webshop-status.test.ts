import assert from 'node:assert/strict'
import test, { mock } from 'node:test'

import { PARENTS, TABLE } from '../../helpers/webshop-status-table'

mock.module('@/lib/db', { namedExports: { db: {} } })

/** THE ONE ANSWER for both statuses (tests/helpers/webshop-status-table.ts). The effective status of a cell is the own one, unless the parent is not Active: then the parent's (lib/products/status-inheritance.ts). */
test('own status x parent status: sold, hidden and Component', async () => {
  const { webshopStatus } = await import('@/lib/products/lifecycle')
  const { effectiveStatus } = await import('@/lib/products/status-inheritance')
  for (const [own, cells] of Object.entries(TABLE) as [keyof typeof TABLE, readonly string[]][]) {
    for (const [index, parent] of PARENTS.entries()) {
      const found = webshopStatus({ lifecycleStatus: effectiveStatus(own, parent), ownLifecycleStatus: own })
      const cell = cells[index]!
      assert.deepEqual([found.sold, found.hidden !== null, found.component], [cell === 'sell', cell === 'hide' || cell === 'part', cell === 'part'], `own ${own}, parent ${parent}`)
    }
  }
})

test('no own status stored means the effective one', async () => {
  const { webshopStatus } = await import('@/lib/products/lifecycle')
  for (const ownLifecycleStatus of [null, undefined]) {
    assert.deepEqual(webshopStatus({ lifecycleStatus: 'EOL', ownLifecycleStatus }), { sold: true, hidden: null, component: false, ownBlocks: null })
    assert.deepEqual(webshopStatus({ lifecycleStatus: 'COMPONENT', ownLifecycleStatus }), { sold: false, hidden: 'COMPONENT', component: true, ownBlocks: null })
  }
})

test('the own status is named only where it blocks what the effective status would allow', async () => {
  const { webshopStatus } = await import('@/lib/products/lifecycle')
  const blocks = (lifecycleStatus: 'DRAFT' | 'ACTIVE' | 'EOL' | 'ARCHIVED' | 'COMPONENT', ownLifecycleStatus: typeof lifecycleStatus) => webshopStatus({ lifecycleStatus, ownLifecycleStatus }).ownBlocks
  assert.deepEqual(
    [blocks('EOL', 'DRAFT'), blocks('EOL', 'COMPONENT'), blocks('DRAFT', 'ARCHIVED'), blocks('EOL', 'ACTIVE'), blocks('DRAFT', 'DRAFT'), blocks('DRAFT', 'ACTIVE'), blocks('ARCHIVED', 'COMPONENT'), blocks('COMPONENT', 'ARCHIVED')],
    ['DRAFT', 'COMPONENT', 'ARCHIVED', null, null, null, null, null],
  )
})

test('a variation whose own status hides it says so', async () => {
  const { notShownReasons } = await import('@/lib/domain/product-master/copy/publish')
  const shown = { shopHidden: false, hiddenByPerson: false }
  const reasons = (lifecycleStatus: string, ownLifecycleStatus: string) => notShownReasons({ ...shown, lifecycleStatus, ownLifecycleStatus, parent: { ...shown, lifecycleStatus } })
  assert.deepEqual(reasons('EOL', 'COMPONENT'), [{ code: 'component', why: 'its own status in the IMS is Component, a part that is never sold on its own' }])
  assert.deepEqual(reasons('DRAFT', 'ARCHIVED'), [{ code: 'archived', why: 'its own status in the IMS is Archived' }])
  assert.deepEqual(reasons('EOL', 'DRAFT'), [])
})
