import { test } from 'node:test'
import assert from 'node:assert/strict'
import { scanSource, scanTree } from './private-status-map-scan'

/**
 * A record's status has one word, colour and icon: lib/ui/status.ts, shown with <StatusBadge>. This fails when screen code
 * gets a private status map again. If a hit is not a status (a category, a role, a set of action buttons), add it to
 * NOT_A_STATUS with the reason; the count is exact, so a second map in the same file still fails.
 */
const NOT_A_STATUS: Record<string, { count: number; reason: string }> = {
  'app/(dashboard)/sales/[id]/so-detail-client.tsx': { count: 1, reason: 'the next action offered on a shipment, not its status' },
  'app/(dashboard)/manufacturing/[id]/detail-client.tsx': { count: 1, reason: 'the action buttons offered in each status, not a status badge' },
  'app/(dashboard)/settings/users/users-client.tsx': { count: 1, reason: 'user roles: a category, not a state' },
  'app/(dashboard)/sync/sync-client.tsx': { count: 3, reason: 'the running / done / failed panels of the order import (progress bar, result text, retry), not a badge' },
  'components/currencies/fx-rate-field.tsx': { count: 2, reason: 'the notice under a rate field (loading, source of the rate), not the status of a record' },
  'components/inventory/product-table.tsx': { count: 1, reason: 'product types: a category, not a state' },
}

const REGISTRY = 'lib/ui/status.ts'

test('no private status colour or wording map outside the central registry', () => {
  const found = scanTree(process.cwd(), ['app', 'components', 'lib'])
  delete found[REGISTRY]
  // lib/ holds the words of some domains (returns, product changes); only colours there are a screen concern.
  for (const file of Object.keys(found)) {
    if (!file.startsWith('lib/')) continue
    found[file] = found[file]!.filter((hit) => hit.kind !== 'wording map')
    if (!found[file]!.length) delete found[file]
  }
  const actual = Object.fromEntries(Object.entries(found).map(([file, hits]) => [file, hits.length]))
  const allowed = Object.fromEntries(Object.entries(NOT_A_STATUS).map(([file, entry]) => [file, entry.count]))
  assert.deepEqual(actual, allowed, `Use lib/ui/status.ts and <StatusBadge>. Hits: ${JSON.stringify(found, null, 1)}`)
})

// The scanner itself must see what it guards against, or the test above proves nothing.
test('the scanner finds the shapes a private map takes', () => {
  const kinds = (code: string) => scanSource('x.tsx', code).map((hit) => hit.kind)
  assert.deepEqual(kinds("const C = { DRAFT: 'bg-gray-100 text-gray-800', SHIPPED: 'bg-green-100' }"), ['appearance map'])
  assert.deepEqual(kinds("const C = { DRAFT: { cls: 'text-muted-foreground' }, SHIPPED: { cls: 'text-info-ink' } }"), ['appearance map'])
  assert.deepEqual(kinds("const V = { ACTIVE: 'default', ARCHIVED: 'outline' }"), ['appearance map'])
  assert.deepEqual(kinds("const L = { DRAFT: 'Draft', SHIPPED: 'Shipped' }"), ['wording map'])
  assert.deepEqual(kinds("const L = { PENDING: { label: 'Pending' }, FAILED: { label: 'Failed' } }"), ['wording map'])
  assert.deepEqual(kinds("const c = so.status === 'SHIPPED' ? 'bg-green-100' : 'bg-blue-100'"), ['status ternary'])
  assert.deepEqual(kinds("function f(po) { if (po.status === 'RECEIVED') return { cls: 'bg-yellow-100' } }"), ['status if'])
  assert.deepEqual(kinds("function f(state) { switch (state) { case 'A': return 'text-red-600' } }"), ['status switch'])
  // Lower-case keys: state words in any case, or any keys when the name says they are statuses.
  assert.deepEqual(kinds("const C = { ready: 'bg-green-100', partial: 'bg-amber-100' }"), ['appearance map'])
  assert.deepEqual(kinds("const C = { inTransit: { cls: 'text-info-ink' }, received: { cls: 'text-success-ink' } }"), ['appearance map'])
  assert.deepEqual(kinds("const STATUS_COLOURS = { awaiting: 'bg-amber-100', 'gone-away': 'bg-red-100' } as const"), ['appearance map'])
  assert.deepEqual(kinds("const L = { pending: 'Pending', failed: 'Failed' }"), ['wording map'])
  // Ifs of more than one statement: a block, an assignment, an else.
  assert.deepEqual(kinds("function f(row) { if (row.status === 'FAILED') { const size = 'text-xs'; return `${size} bg-red-100` } return '' }"), ['status if'])
  assert.deepEqual(kinds("function f(row) { let c = ''; if (row.state === 'late') { log(row); c = 'text-red-700' } return c }"), ['status if'])
  assert.deepEqual(kinds("function f(row) { let c; if (row.status === 'SHIPPED') { c = null } else { c = 'bg-blue-100' } return c }"), ['status if'])
  // The same shapes without a colour, or without a status, are not maps.
  assert.deepEqual(kinds("const C = { left: 'text-red-600', right: 'text-blue-600' }"), [])
  assert.deepEqual(kinds("function f(row) { if (row.status === 'FAILED') { const why = row.error; return why } return 'bg' }"), [])
  assert.deepEqual(kinds("function f(row) { if (row.count === 0) { const c = 'bg-red-100'; return c } }"), [])
  // Not maps: an action per status, a filter list, a comparison that picks words.
  assert.deepEqual(kinds("const A = { DRAFT: [{ target: 'X' }], SHIPPED: [] }"), [])
  assert.deepEqual(kinds("const S = ['DRAFT', 'SHIPPED']"), [])
  assert.deepEqual(kinds("const w = so.status === 'SHIPPED' ? 'Sent' : 'Open'"), [])
})
