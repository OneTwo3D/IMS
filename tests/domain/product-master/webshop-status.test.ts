import assert from 'node:assert/strict'
import test, { mock } from 'node:test'

import { PARENTS, TABLE } from '../../helpers/webshop-status-table'

mock.module('@/lib/db', { namedExports: { db: {} } })

/** THE ONE ANSWER for both statuses (tests/helpers/webshop-status-table.ts). The effective status of a cell is the one the IMS stores (lib/products/effective-status.ts). */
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

/** WHAT THE WEBSHOP NEEDS BEYOND THE EFFECTIVE STATUS: a variation set to Component under a Draft or Archived parent shows the parent's status, and is still a part. Nothing else differs. */
test('the answer differs from the effective status alone only for an own Component the parent covers', async () => {
  const { webshopStatus } = await import('@/lib/products/lifecycle')
  const { effectiveStatus } = await import('@/lib/products/effective-status')
  const differs: string[] = []
  for (const own of Object.keys(TABLE) as (keyof typeof TABLE)[]) {
    for (const parent of PARENTS) {
      const lifecycleStatus = effectiveStatus(own, parent)
      const alone = webshopStatus({ lifecycleStatus })
      const both = webshopStatus({ lifecycleStatus, ownLifecycleStatus: own })
      if (JSON.stringify([alone.sold, alone.hidden, alone.component]) !== JSON.stringify([both.sold, both.hidden, both.component])) differs.push(`own ${own}, parent ${parent}: shows ${lifecycleStatus}, hidden ${both.hidden}`)
    }
  }
  assert.deepEqual(differs, ['own COMPONENT, parent DRAFT: shows DRAFT, hidden COMPONENT', 'own COMPONENT, parent ARCHIVED: shows ARCHIVED, hidden ARCHIVED'])
})

/** Rows saved before the own status could win stay as they are until scripts/rederive-variation-statuses.ts is run. */
test('a row stored under the old rule is read by the rule of the IMS all the same', async () => {
  const { webshopStatus } = await import('@/lib/products/lifecycle')
  const read = (lifecycleStatus: string, ownLifecycleStatus: string) => {
    const found = webshopStatus({ lifecycleStatus, ownLifecycleStatus })
    return [found.sold, found.hidden, found.ownBlocks]
  }
  assert.deepEqual(read('EOL', 'DRAFT'), [false, null, 'DRAFT'])
  assert.deepEqual(read('EOL', 'ARCHIVED'), [false, 'ARCHIVED', 'ARCHIVED'])
  assert.deepEqual(read('DRAFT', 'ARCHIVED'), [false, 'ARCHIVED', 'ARCHIVED'])
  assert.deepEqual(read('EOL', 'COMPONENT'), [false, 'COMPONENT', 'COMPONENT'])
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

/**
 * THE VARIATION CORRECTION SCRIPT (scripts/rederive-variation-statuses.ts) switches off in the shop what `wantedShopStatus` says to hide. The webshop
 * hides every such variation too, also on a row not yet corrected. What the webshop hides beyond it sits under a parent that hides or covers it.
 */
test('the webshop hides every variation the shop switch-off names', async () => {
  const { webshopStatus } = await import('@/lib/products/lifecycle')
  const { effectiveStatus } = await import('@/lib/products/effective-status')
  const { wantedShopStatus } = await import('@/lib/products/shop-status')
  for (const own of Object.keys(TABLE) as (keyof typeof TABLE)[]) {
    for (const parent of PARENTS) {
      if (parent === null) continue // no parent: not a variation
      const shown = effectiveStatus(own, parent)
      const hide = wantedShopStatus({ isVariation: true, own, shown, parentShown: parent, hiddenByIms: false }) === 'hide'
      // The corrected row, and one saved before the rule, which still shows the parent's status.
      for (const lifecycleStatus of [shown, parent]) {
        const { hidden } = webshopStatus({ lifecycleStatus, ownLifecycleStatus: own })
        if (hide) assert.notEqual(hidden, null, `own ${own}, parent ${parent}, stored ${lifecycleStatus}`)
        else if (hidden !== null) assert.ok(['DRAFT', 'ARCHIVED', 'COMPONENT'].includes(parent), `own ${own}, parent ${parent}, stored ${lifecycleStatus}: hidden with no cover from the parent`)
      }
    }
  }
})
