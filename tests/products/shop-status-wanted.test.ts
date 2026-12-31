import assert from 'node:assert/strict'
import { test } from 'node:test'
import { effectiveStatus } from '@/lib/products/effective-status'
import { wantedShopStatus } from '@/lib/products/shop-status'

type Status = 'DRAFT' | 'ACTIVE' | 'EOL' | 'ARCHIVED' | 'COMPONENT'
const ALL: Status[] = ['DRAFT', 'ACTIVE', 'EOL', 'ARCHIVED', 'COMPONENT']

test('a product without a parent: Archived and Component hide, Active shows only what IMS hid, Draft and End of life send nothing', () => {
  for (const status of ALL) {
    for (const hiddenByIms of [false, true]) {
      const expected = status === 'ARCHIVED' || status === 'COMPONENT' ? 'hide' : status === 'ACTIVE' && hiddenByIms ? 'show' : null
      assert.equal(wantedShopStatus({ isVariation: false, own: status, shown: status, parentShown: null, hiddenByIms }), expected, `${status} ${hiddenByIms}`)
    }
  }
})

test('a variation is switched off when its own Archived or Component status shows, and on again only under an Active parent', () => {
  // The parents under which each own status is switched off.
  const hidesUnder: Partial<Record<Status, Status[]>> = { ARCHIVED: ALL, COMPONENT: ['ACTIVE', 'EOL', 'COMPONENT'] }
  for (const parentShown of ALL) {
    for (const own of ALL) {
      for (const hiddenByIms of [false, true]) {
        const expected = hidesUnder[own]?.includes(parentShown) ? 'hide' : parentShown === 'ACTIVE' && own === 'ACTIVE' && hiddenByIms ? 'show' : null
        const shown = effectiveStatus(own, parentShown)
        assert.equal(wantedShopStatus({ isVariation: true, own, shown, parentShown, hiddenByIms }), expected, `${parentShown} ${own} ${hiddenByIms}`)
        // A row saved before the rule still shows the parent's status: the answer is the rule's, not the stored one's.
        assert.equal(wantedShopStatus({ isVariation: true, own, shown: parentShown, parentShown, hiddenByIms }), expected, `stale ${parentShown} ${own}`)
      }
    }
  }
})
