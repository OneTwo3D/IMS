import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import test from 'node:test'

import { canOfferProductTransfer } from '../../lib/inventory/transfer-offer.ts'

const stocked = { type: 'SIMPLE', lifecycleStatus: 'ACTIVE', warehouseCount: 2, mayTransfer: true } as const

test('an archived product is not offered a transfer, matching what createTransfer refuses', () => {
  assert.equal(canOfferProductTransfer({ ...stocked, lifecycleStatus: 'ARCHIVED' }), false)
  for (const lifecycleStatus of ['DRAFT', 'ACTIVE', 'EOL'] as const) {
    assert.equal(canOfferProductTransfer({ ...stocked, lifecycleStatus }), true, lifecycleStatus)
  }
})

test('the other conditions for the Transfer stock action are unchanged', () => {
  for (const type of ['VARIABLE', 'NON_INVENTORY', 'KIT'] as const) assert.equal(canOfferProductTransfer({ ...stocked, type }), false, type)
  assert.equal(canOfferProductTransfer({ ...stocked, warehouseCount: 1 }), false)
  assert.equal(canOfferProductTransfer({ ...stocked, mayTransfer: false }), false)
})

test('the product page decides the Transfer stock action with this check', () => {
  const page = readFileSync(path.join(process.cwd(), 'app/(dashboard)/inventory/[id]/page.tsx'), 'utf8')
  assert.match(page, /transferForm=\{canOfferProductTransfer\(\{[\s\S]{0,120}lifecycleStatus: product\.lifecycleStatus/)
})
