import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { isSamePageDashboardClick } from '@/lib/shell/same-page-dashboard-click'

const click = { button: 0, metaKey: false, ctrlKey: false, shiftKey: false, altKey: false }

test('only a plain click on the dashboard, on a link back to the dashboard, re-renders in place', () => {
  assert.equal(isSamePageDashboardClick(click, '/dashboard', '/dashboard#needs-attention'), true)
  assert.equal(isSamePageDashboardClick(click, '/dashboard', '/dashboard'), true, 'a zero count: the stale card goes away')
  assert.equal(isSamePageDashboardClick(click, '/sales', '/dashboard#needs-attention'), false, 'from another page the dashboard is rendered fresh')
  assert.equal(isSamePageDashboardClick(click, '/dashboard', '/sync/exceptions'), false, 'a single-category link goes to its list')
  for (const modified of [{ button: 1 }, { metaKey: true }, { ctrlKey: true }, { shiftKey: true }, { altKey: true }]) {
    assert.equal(isSamePageDashboardClick({ ...click, ...modified }, '/dashboard', '/dashboard#needs-attention'), false, JSON.stringify(modified))
  }
})

// No browser here: the wiring is pinned against the source.
test('the header pills refresh the dashboard and then scroll to the card', () => {
  const pills = readFileSync('components/layout/status-pills.tsx', 'utf8')
  assert.match(pills, /onClick=\{\(event\) => refreshInPlace\(event, p\.href\)\}/)
  assert.match(pills, /if \(!isSamePageDashboardClick\(event, pathname, href\)\) return\s+event\.preventDefault\(\)/)
  assert.match(pills, /startRefresh\(\(\) => router\.refresh\(\)\)/)
  assert.match(pills, /isRefreshing \|\| !scrollWanted\.current[\s\S]*getElementById\('needs-attention'\)\?\.scrollIntoView\(\)/)
})
