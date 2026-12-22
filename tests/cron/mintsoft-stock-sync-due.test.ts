import assert from 'node:assert/strict'
import test, { mock } from 'node:test'

/**
 * A 60-minute stock sync fired by an hourly cron runs on every firing: the REAL route and the REAL due rule, with the run replaced by a
 * stand-in that records the start time the way the real run does (the firing time it is handed).
 */
const binding = { id: 'b1', lastStockSyncAt: null as Date | null, syncFrequencyMinutes: 60 }
const slow = { id: 'b2', lastStockSyncAt: null as Date | null, syncFrequencyMinutes: 60 }
const runs: string[] = []

// Getting as far as the due check takes 50 seconds: more than the due rule's slack, so the firing time must be taken before it.
mock.module('@/lib/cron-auth', { namedExports: { verifyCron: async () => { mock.timers.tick(50_000); return null } } })
mock.module('@/lib/cron-rate-limit', { namedExports: { enforceCronRateLimit: async () => null } })
mock.module('@/lib/maintenance-mode', { namedExports: { getMaintenanceModeResponse: async () => null } })
mock.module('@/lib/integration-plugins', { namedExports: { isIntegrationPluginEnabled: async () => true } })
mock.module('@/lib/ops/cron-response', {
  namedExports: { cronResultResponse: (body: unknown) => body, cronSkippedResponse: (r: string) => ({ skipped: r }) },
})
mock.module('@/lib/ops/cron-outcomes', { namedExports: { cronOutcome: () => 'ok' } })
mock.module('@/lib/db', { namedExports: { db: { externalWmsBinding: { findMany: async () => [binding, slow] } } } })
mock.module('@/lib/connectors/mintsoft/sync/stock-sync', {
  namedExports: {
    runStockSyncForBinding: async (id: string, _by: string, options: { firedAt: Date }) => {
      const target = id === 'b1' ? binding : slow
      target.lastStockSyncAt = options.firedAt
      runs.push(`${id}@${options.firedAt.toISOString().slice(11, 19)}`)
      // The first binding takes three minutes, so the second starts that much later.
      mock.timers.tick(id === 'b1' ? 180_000 : 15_000)
      return { bindingId: id, errors: [] }
    },
  },
})

test('an hourly cron runs a 60-minute binding every hour, however long the previous run took', async () => {
  mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-12-22T08:00:05.000Z') })
  const { GET } = await import('@/app/api/cron/mintsoft-stock-sync/route')
  for (const firing of ['08:00:05', '09:00:02', '10:00:01']) {
    mock.timers.setTime(Date.parse(`2026-12-22T${firing}.000Z`))
    await GET(new Request('http://localhost/'))
  }
  // A firing half an hour later is not due.
  mock.timers.setTime(Date.parse('2026-12-22T10:30:00.000Z'))
  await GET(new Request('http://localhost/'))
  mock.timers.reset()
  assert.deepEqual(runs, ['b1@08:00:05', 'b2@08:00:05', 'b1@09:00:02', 'b2@09:00:02', 'b1@10:00:01', 'b2@10:00:01'])
})
