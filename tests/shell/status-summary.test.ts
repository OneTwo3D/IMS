import assert from 'node:assert/strict'
import test, { mock } from 'node:test'

const dbDouble = { salesOrder: { count: async () => 0 } }
mock.module('@/lib/db', { namedExports: { db: dbDouble, prisma: dbDouble } })

test('Needs action links to the dashboard for the ADMIN and MANAGER roles (both hold sync), and stays a zero count when empty', async () => {
  const { getShellStatusSummary } = await import('../../lib/shell/status-summary.ts')
  for (const role of ['ADMIN', 'MANAGER']) {
    const s = await getShellStatusSummary(role, async () => 4)
    assert.deepEqual(s.needsAction, { count: 4, href: '/dashboard#needs-attention' })
  }
  const zero = await getShellStatusSummary('ADMIN', async () => 0)
  assert.deepEqual(zero.needsAction, { count: 0, href: '/dashboard#needs-attention' })
})

test('StatusPill is a labelled link carrying the count and a visible focus style', async () => {
  const { renderToStaticMarkup } = await import('react-dom/server')
  const { createElement } = await import('react')
  const { StatusPill } = await import('../../components/ui/status-badge.tsx')
  const html = renderToStaticMarkup(createElement(StatusPill, { tone: 'warning', count: 3, href: '/sales?status=ON_HOLD,PENDING_PAYMENT', label: 'Warnings' }))
  assert.match(html, /^<a /)
  assert.match(html, /href="\/sales\?status=ON_HOLD,PENDING_PAYMENT"/)
  assert.match(html, /aria-label="3 Warnings"/)
  assert.match(html, /focus-visible:ring-2/)
})
