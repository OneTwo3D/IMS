import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test, { mock } from 'node:test'
import { config } from 'dotenv'

/**
 * THE NIGHTLY CHECK'S STORED RESULT AGAINST A REAL DATABASE: the scheduled run writes it, the Sync Exceptions page reads it back with the
 * names a person knows, and a later clean run clears the list. GATED on RUN_DB_RETENTION_TESTS (npm run test:db).
 */
const skip = process.env.RUN_DB_RETENTION_TESTS !== '1'
if (skip && process.env.REQUIRE_DB_RETENTION_TESTS === '1') {
  throw new Error('REQUIRE_DB_RETENTION_TESTS=1 but RUN_DB_RETENTION_TESTS is not 1, so every test in tests/db/nightly-check-result.test.ts would have been skipped')
}

mock.module('@/lib/auth/server', { namedExports: { requirePermission: async () => ({ user: { id: 'x', role: 'ADMIN' } }) } })

test('the scheduled run stores its result, the page reads it with names, and a clean run clears it', { skip }, async (t) => {
  config({ path: '.env.local', quiet: true })
  config({ quiet: true })
  const { db } = await import('@/lib/db')
  const { runScheduledInvariantCheck } = await import('@/lib/cron/invariant-check')
  const { getNightlyCheckView } = await import('@/app/actions/nightly-check')
  const { NIGHTLY_CHECK_RESULT_SETTING } = await import('@/lib/domain/nightly-check/result')

  const before = await db.setting.findUnique({ where: { key: NIGHTLY_CHECK_RESULT_SETTING }, select: { value: true } })
  const sku = `NC-${randomUUID().slice(0, 8)}`
  const product = await db.product.create({ data: { sku, name: 'nightly check' } })
  t.after(async () => {
    await db.product.delete({ where: { id: product.id } })
    if (before) await db.setting.update({ where: { key: NIGHTLY_CHECK_RESULT_SETTING }, data: { value: before.value } })
    else await db.setting.deleteMany({ where: { key: NIGHTLY_CHECK_RESULT_SETTING } })
  })

  const report = (findings: Array<{ severity: string }>) => ({
    checkedAt: '2026-12-29T02:00:00.000Z',
    findings,
    summary: { total: findings.length, info: 0, warning: 0, critical: findings.length },
  }) as never
  const run = (inventory: Array<{ severity: string }>) => runScheduledInvariantCheck({
    now: () => new Date('2026-12-29T02:00:00.000Z'),
    runInventoryReport: async () => report(inventory),
    runAccountingReport: async () => report([]),
    runSalesReport: async () => report([]),
    writeActivityLog: async () => undefined,
    notifyAdmins: async () => undefined,
    getPreviousCriticalFindingsHash: async () => null,
    setCriticalFindingsHash: async () => undefined,
    commitWarningBaseline: async () => ({ applied: false, increases: [] }),
    recordLatestResult: true,
  })

  await run([{ severity: 'critical', code: 'stock_negative_quantity', message: 'x', details: {}, productId: product.id } as never])
  const view = await getNightlyCheckView()
  assert.equal(view?.result.problemCount, 1)
  assert.equal(view?.productNames[product.id], sku)

  await run([])
  const cleared = await getNightlyCheckView()
  assert.equal(cleared?.result.problemCount, 0)
})
