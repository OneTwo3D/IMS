import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { ProductLifecycleStatus } from '@/app/generated/prisma/client'
import { canOfferProductTransfer } from '@/lib/inventory/transfer-offer'
import { LIFECYCLE_DECISION_STATUSES } from '@/lib/first-load/lifecycle-review/generation'
import { LIFECYCLE_STATUSES as APPLY_STATUSES } from '@/lib/first-load/apply/normal-form'
import { LIFECYCLE_STATUSES as SPEC_STATUSES } from '@/lib/first-load/spec'
import * as lifecycle from '@/lib/products/lifecycle'
import { PICKER_PROFILES } from '@/lib/products/picker-search'
import { productSchema } from '@/lib/products/product-schema'
import { wantedShopStatus } from '@/lib/products/shop-status'
import { effectiveStatus, lifecycleFields } from '@/lib/products/status-inheritance'
import { statusSpec } from '@/lib/ui/status'

const C: ProductLifecycleStatus = 'COMPONENT'

test('a Component is never sold', () => {
  assert.equal(lifecycle.isSellableProductStatus(C), false)
  assert.ok(!lifecycle.SELLABLE_PRODUCT_STATUSES.includes(C))
  assert.ok(!PICKER_PROFILES['sales-order'].lifecycle.includes(C))
  assert.ok(!PICKER_PROFILES.exchange.lifecycle.includes(C))
})

test('a Component is bought, reordered, counted, moved and used in kits like a Draft', () => {
  for (const check of [
    lifecycle.isPurchasableProductStatus, lifecycle.isReorderEligibleProductStatus,
    lifecycle.isOperationalProductStatus, lifecycle.isComponentEligibleProductStatus,
  ]) assert.equal(check(C), check('DRAFT'), check.name)
  for (const list of [
    lifecycle.PURCHASABLE_PRODUCT_STATUSES, lifecycle.REORDER_ELIGIBLE_PRODUCT_STATUSES, lifecycle.OPERATIONAL_PRODUCT_STATUSES,
    lifecycle.COMPONENT_PRODUCT_STATUSES, lifecycle.WOO_STOCK_SYNC_PRODUCT_STATUSES,
  ]) assert.ok(list.includes(C), list.join())
  for (const profile of ['stock-transfer', 'stock-adjustment', 'purchase-order', 'kit-component'] as const) {
    assert.ok(PICKER_PROFILES[profile].lifecycle.includes(C), profile)
  }
  assert.equal(canOfferProductTransfer({ type: 'SIMPLE', lifecycleStatus: C, warehouseCount: 2, mayTransfer: true }), true)
  assert.equal(lifecycle.deriveLegacyActiveFromLifecycleStatus(C), true)
})

test('the shop stock push treats a Component as a Draft', () => {
  assert.equal(lifecycle.shouldForceWooDraft(C), true)
  assert.equal(lifecycle.shouldForceWooZeroStock(C), false)
  assert.equal(lifecycle.shouldSyncStockToWoo(C), lifecycle.shouldSyncStockToWoo('DRAFT'))
})

test('the shop never changes a Component, whichever way it reads', () => {
  for (const shop of ['publish', 'draft', 'private', 'pending']) {
    assert.equal(lifecycle.deriveLifecycleStatusFromWooStatus(shop, C), C, shop)
  }
})

test('the dashboard counts stock alerts for Active products and Components only', () => {
  const counted = (['DRAFT', 'ACTIVE', 'EOL', 'ARCHIVED', 'COMPONENT'] as const).filter(lifecycle.countsForStockAlerts)
  assert.deepEqual(counted, ['ACTIVE', 'COMPONENT'])
})

test('Component switches the shop product off, and Active switches it on only where IMS did', () => {
  const own = (status: ProductLifecycleStatus, hiddenByIms: boolean) =>
    wantedShopStatus({ isVariation: false, own: status, shown: status, parentShown: null, hiddenByIms })
  assert.equal(own(C, false), 'hide')
  assert.equal(own(C, true), 'hide')
  assert.equal(own('ACTIVE', true), 'show')
  assert.equal(own('ACTIVE', false), null)
  assert.equal(own('DRAFT', true), null)
  const variation = (parentShown: ProductLifecycleStatus) =>
    wantedShopStatus({ isVariation: true, own: C, shown: effectiveStatus(C, parentShown), parentShown, hiddenByIms: false })
  assert.equal(variation('ACTIVE'), 'hide')
  assert.equal(variation('EOL'), 'hide')
  for (const parent of ['DRAFT', 'ARCHIVED'] as const) assert.equal(variation(parent), null, parent)
})

test('variations follow a Component parent and keep their own status', () => {
  assert.deepEqual(lifecycleFields('ACTIVE', C), { ownLifecycleStatus: 'ACTIVE', lifecycleStatus: C, active: true })
  assert.deepEqual(lifecycleFields(C, 'ACTIVE'), { ownLifecycleStatus: C, lifecycleStatus: C, active: true })
})

test('Component can be entered everywhere a status is entered, and is named', () => {
  assert.equal(productSchema.shape.lifecycleStatus.parse('COMPONENT'), C)
  assert.ok((APPLY_STATUSES as readonly string[]).includes(C))
  assert.ok((SPEC_STATUSES as readonly string[]).includes(C))
  assert.equal(LIFECYCLE_DECISION_STATUSES['Component' as keyof typeof LIFECYCLE_DECISION_STATUSES], C)
  assert.equal(statusSpec('productLifecycle', C).label, 'Component')
})
