import assert from 'node:assert/strict'
import test from 'node:test'
import { readFileSync } from 'node:fs'

import { hsReviewButton } from '../../../lib/inventory/hs-review-button.ts'
import { hasPermission } from '../../../lib/permissions.ts'

test('no count (viewer cannot edit products) hides the button', () => {
  assert.equal(hsReviewButton(null), null)
})

test('a count of zero still shows the button', () => {
  assert.deepEqual(hsReviewButton(0), { href: '/trade/hs-code-review', label: 'HS codes to review (0)' })
})

test('a positive count is shown in the label', () => {
  assert.equal(hsReviewButton(12)?.label, 'HS codes to review (12)')
})

test('inventory.edit roles see the button, others do not', () => {
  for (const role of ['ADMIN', 'MANAGER', 'WAREHOUSE'] as const) assert.equal(hasPermission(role, 'inventory.edit'), true, role)
  for (const role of ['FINANCE', 'READ_ONLY'] as const) assert.equal(hasPermission(role, 'inventory.edit'), false, role)
})

test('the page fetches the count server-side only when the user can edit, and the sidebar no longer lists the queue', () => {
  const page = readFileSync('app/(dashboard)/inventory/page.tsx', 'utf8')
  assert.match(page, /canEdit \? countPendingHsProposals\(\) : Promise\.resolve\(null\)/)
  assert.doesNotMatch(readFileSync('components/layout/sidebar.tsx', 'utf8'), /hs-code-review/)
})
