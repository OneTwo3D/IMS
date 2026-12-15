import assert from 'node:assert/strict'
import test, { mock } from 'node:test'

const dbDouble = { salesOrder: { count: async () => 0 } }
mock.module('@/lib/db', { namedExports: { db: dbDouble, prisma: dbDouble } })

test('Needs action links to the dashboard for the ADMIN and MANAGER roles (both hold sync), and stays a zero count when empty', async () => {
  const { getShellStatusSummary } = await import('../../lib/shell/status-summary.ts')
  for (const role of ['ADMIN', 'MANAGER']) {
    const s = await getShellStatusSummary(role, async () => 4)
    assert.deepEqual(s.needsAction, { count: 4, href: '/dashboard' })
  }
  const zero = await getShellStatusSummary('ADMIN', async () => 0)
  assert.deepEqual(zero.needsAction, { count: 0, href: '/dashboard' })
})
