import assert from 'node:assert/strict'
import test, { mock } from 'node:test'

const countedStatuses: string[][] = []
const dbDouble = { salesOrder: { count: async (a: { where: { status: { in: string[] } } }) => { countedStatuses.push(a.where.status.in); return 0 } } }
mock.module('@/lib/db', { namedExports: { db: dbDouble, prisma: dbDouble } })

test('Needs action links to the dashboard for the ADMIN and MANAGER roles (both hold sync), and stays a zero count when empty', async () => {
  const { getShellStatusSummary } = await import('../../lib/shell/status-summary.ts')
  for (const role of ['ADMIN', 'MANAGER']) {
    const s = await getShellStatusSummary(role, async () => ({ total: 4, rows: [{ href: '/sync/exceptions', count: 2 }, { href: '/receipts', count: 2 }] }))
    assert.deepEqual(s.needsAction, { count: 4, href: '/dashboard#needs-attention' })
  }
  const zero = await getShellStatusSummary('ADMIN', async () => ({ total: 0, rows: [] }))
  assert.deepEqual(zero.needsAction, { count: 0, href: '/dashboard' })
})

test('StatusPill is a link whose visible text is its name, with the count and a visible focus style', async () => {
  const { renderToStaticMarkup } = await import('react-dom/server')
  const { createElement } = await import('react')
  const { StatusPill } = await import('../../components/ui/status-badge.tsx')
  const html = renderToStaticMarkup(createElement(StatusPill, { tone: 'warning', count: 3, href: '/sales?status=ON_HOLD,PENDING_PAYMENT', label: 'Warnings' }))
  assert.match(html, /^<a /)
  assert.match(html, /href="\/sales\?status=ON_HOLD,PENDING_PAYMENT"/)
  assert.doesNotMatch(html, /aria-label/) // the visible text is the accessible name (axe label-content-name-mismatch)
  assert.match(html, /3<\/b> <span[^>]*>Warnings<\/span>/)
  assert.match(html, /focus-visible:ring-2/)
})

test('each pill href comes from the same source as its count', async () => {
  const { getShellStatusSummary, ordersHref, WARNING_STATUSES, IN_PROGRESS_STATUSES } = await import('../../lib/shell/status-summary.ts')
  // Needs action: one non-empty category links straight to that list; several link to the card that lists them all.
  const one = await getShellStatusSummary('ADMIN', async () => ({ total: 4, rows: [{ href: '/sync/exceptions', count: 4 }] }))
  assert.deepEqual(one.needsAction, { count: 4, href: '/sync/exceptions' })
  const many = await getShellStatusSummary('ADMIN', async () => ({ total: 5, rows: [{ href: '/a', count: 3 }, { href: '/b', count: 2 }] }))
  assert.equal(many.needsAction?.href, '/dashboard#needs-attention')
  // Orders pills: the href filters by exactly the statuses the count query uses.
  const s = await getShellStatusSummary('ADMIN', async () => ({ total: 0, rows: [] }))
  assert.equal(s.warnings?.href, ordersHref(WARNING_STATUSES))
  assert.equal(s.inProgress?.href, ordersHref(IN_PROGRESS_STATUSES))
  assert.equal(s.warnings?.href, '/sales?status=ON_HOLD,PENDING_PAYMENT')
  // and the count queries ran over those same status lists
  assert.ok(countedStatuses.some((c) => c.join(',') === [...WARNING_STATUSES].join(',')))
  assert.ok(countedStatuses.some((c) => c.join(',') === [...IN_PROGRESS_STATUSES].join(',')))
})
