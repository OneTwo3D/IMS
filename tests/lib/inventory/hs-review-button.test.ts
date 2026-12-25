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
  assert.match(page, /canEdit\s*\?\s*countPendingHsProposals\(\)\.catch\(/)
  assert.doesNotMatch(readFileSync('components/layout/sidebar.tsx', 'utf8'), /hs-code-review/)
})

test('a failing count is caught in the page and rendered as no count', () => {
  const page = readFileSync('app/(dashboard)/inventory/page.tsx', 'utf8')
  const at = page.indexOf('countPendingHsProposals().catch(')
  assert.ok(at > 0)
  assert.match(page.slice(at, at + 300), /return null/)
  assert.equal(hsReviewButton(null), null, 'null count renders no button, so the page still renders')
})

test('rejecting a proposal refreshes the Products page, like approving does', () => {
  const src = readFileSync('app/actions/hs-proposals.ts', 'utf8')
  for (const fn of ['approveHsCodeProposal', 'rejectHsCodeProposal']) {
    const start = src.indexOf(`export async function ${fn}(`)
    assert.ok(start > 0, fn)
    const next = src.indexOf('\nexport async function', start + 10)
    const body = src.slice(start, next === -1 ? undefined : next)
    assert.match(body, /revalidatePath\('\/inventory'\)/, `${fn} revalidates /inventory`)
    assert.match(body, /revalidatePath\('\/trade\/hs-code-review'\)/, fn)
  }
})

test('the HS review page highlights Inventory in the sidebar', async () => {
  const { isNavItemActive, INVENTORY_ALSO_ACTIVE_FOR } = await import('../../../components/layout/nav-active.ts')
  assert.equal(isNavItemActive('/trade/hs-code-review', '/inventory', INVENTORY_ALSO_ACTIVE_FOR), true)
  assert.equal(isNavItemActive('/trade/hs-code-review', '/inventory'), false, 'control: not by prefix alone')
  assert.equal(isNavItemActive('/inventory/abc', '/inventory', INVENTORY_ALSO_ACTIVE_FOR), true)
  assert.equal(isNavItemActive('/trade/hs-code-review-other', '/inventory', INVENTORY_ALSO_ACTIVE_FOR), false, 'whole segments only')
  assert.equal(isNavItemActive('/sales', '/inventory', INVENTORY_ALSO_ACTIVE_FOR), false)
  const sidebar = readFileSync('components/layout/sidebar.tsx', 'utf8')
  assert.match(sidebar, /href="\/inventory"[^>]*alsoActiveFor=\{INVENTORY_ALSO_ACTIVE_FOR\}/)
  assert.match(readFileSync('components/layout/nav-item.tsx', 'utf8'), /isNavItemActive\(pathname, href, alsoActiveFor\)/)
})
