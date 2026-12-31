import assert from 'node:assert/strict'
import { test } from 'node:test'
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

test('a variation: its own status counts, and only under an Active parent', () => {
  for (const parentShown of ALL) {
    for (const own of ALL) {
      for (const hiddenByIms of [false, true]) {
        const shown = parentShown === 'ACTIVE' ? own : parentShown
        const expected = parentShown !== 'ACTIVE' ? null : own === 'ARCHIVED' || own === 'COMPONENT' ? 'hide' : own === 'ACTIVE' && hiddenByIms ? 'show' : null
        assert.equal(wantedShopStatus({ isVariation: true, own, shown, parentShown, hiddenByIms }), expected, `${parentShown} ${own} ${hiddenByIms}`)
      }
    }
  }
})
