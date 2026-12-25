import assert from 'node:assert/strict'
import test, { before, mock } from 'node:test'

import { AccessDenied } from '@/components/auth/access-denied'

import { createRecordingDb, type QueryContext } from './recording-db'

/**
 * The Stock Adjustments page and its history read need `stock_control`, the permission the sidebar shows the entry under. Without
 * this any signed-in internal role that typed the URL read the adjustment history.
 */

type Role = 'ADMIN' | 'MANAGER' | 'WAREHOUSE' | 'FINANCE' | 'READONLY' | 'SUPPLIER'
let currentRole: Role = 'ADMIN'

mock.module('@/lib/auth', {
  namedExports: { auth: async () => ({ user: { id: 'u1', email: 'u@example.test', name: 'U', role: currentRole } }) },
})
const recorder = createRecordingDb(({ op }: QueryContext) => (op === 'findMany' ? [] : null))
mock.module('@/lib/db', { namedExports: { db: recorder.db } })

before(async () => {
  currentRole = 'ADMIN'
  const { getAdjustmentHistory } = await import('@/app/actions/stock')
  await recorder.prove(() => getAdjustmentHistory())
})

for (const role of ['FINANCE', 'READONLY', 'SUPPLIER'] as const) {
  test(`${role} is refused the page and the history read, with no read`, async () => {
    currentRole = role
    recorder.reset()
    const { default: Page } = await import('@/app/(dashboard)/stock-control/stock-adjustments/page')
    const { getAdjustmentHistory } = await import('@/app/actions/stock')
    const result = await Page() as { type?: unknown; props?: { permission?: string } }
    assert.equal(result.type, AccessDenied)
    assert.equal(result.props?.permission, 'stock_control')
    await assert.rejects(() => getAdjustmentHistory(), /missing permission stock_control/)
    recorder.assertNoReads(`${role} on stock adjustments`)
  })
}

for (const role of ['ADMIN', 'MANAGER', 'WAREHOUSE'] as const) {
  test(`${role} still gets the page`, async () => {
    currentRole = role
    recorder.reset()
    const { default: Page } = await import('@/app/(dashboard)/stock-control/stock-adjustments/page')
    const result = await Page() as { type?: unknown }
    assert.notEqual(result.type, AccessDenied)
    assert.ok(recorder.calls.includes('stockMovement.findMany'), recorder.calls.join(', '))
  })
}
