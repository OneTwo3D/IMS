import assert from 'node:assert/strict'
import test, { mock } from 'node:test'

// The chargeback-hold stamp is what the stall clock reads. A backfilled stamp is a backdated INFO row, so without a retention
// exemption the sweep would delete it at the next cleanup and the clock would fall back to the estimate. Asserted on the
// parameters that reach the DELETE, not on the source text.

type RawCall = { sql: string; values: unknown[] }
const calls: RawCall[] = []

mock.module('@/lib/db', {
  namedExports: {
    db: {
      setting: { findUnique: async () => null },
      $queryRaw: async (strings: TemplateStringsArray, ...values: unknown[]) => {
        calls.push({ sql: strings.join('?'), values })
        return [{ count: 0 }]
      },
    },
  },
})

test('the hold stamp is exempt from activity-log retention at every level, in the statement that deletes', async () => {
  // MUTATION ROUTE: remove REMOVAL_HELD_FOR_CHARGEBACK_ACTION from RETAINED_ACTIONS in lib/activity-log-cleanup.ts and this fails.
  const { purgeExpiredActivityLogs } = await import('@/lib/activity-log-cleanup')
  const { REMOVAL_HELD_FOR_CHARGEBACK_ACTION } = await import('@/lib/domain/accounting/payment-removal-reconciliation')
  const { PENDING_CHARGEBACK_RESOLUTION_ACTIONS } = await import('@/lib/domain/accounting/chargeback-hold-clock')
  calls.length = 0
  await purgeExpiredActivityLogs()
  assert.ok(calls.length > 0, 'the cleanup must have issued its DELETE')
  assert.ok(calls.some((c) => c.values.includes('INFO')), 'INFO rows (the stamp level) are swept')
  for (const call of calls) {
    assert.match(call.sql, /DELETE FROM "activity_logs"/)
    const exempt = call.values.find((v): v is string[] => Array.isArray(v))
    assert.ok(exempt, 'the retained-action list must reach the statement')
    assert.ok(exempt.includes(REMOVAL_HELD_FOR_CHARGEBACK_ACTION), `hold stamp must be exempt (had: ${exempt.join(', ')})`)
    // The stamp only counts when it is later than the latest resolution record: if the resolutions aged out while the stamp stayed, an old stamp would restart a later hold's clock.
    for (const resolution of PENDING_CHARGEBACK_RESOLUTION_ACTIONS) assert.ok(exempt.includes(resolution), `resolution record ${resolution} must be exempt with the stamp`)
  }
})
