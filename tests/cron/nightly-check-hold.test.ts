import assert from 'node:assert/strict'
import test, { mock } from 'node:test'

/** The hold itself, with the real producer decision: only the active connector is replaced. */
let connector: string | null = 'xero'
mock.module('@/lib/accounting', {
  namedExports: {
    getActiveAccountingConnectorInfo: async () => (connector ? { id: connector } : null),
    getAccountingSettingsFor: async () => ({}),
  },
})

const NOW = new Date('2026-12-29T02:00:00.000Z')
const KEYS = ['PRODUCER_HOLD_ENFORCED_DESTINATIONS', 'XERO_WRITES_LIVE_FROM', 'XERO_WRITE_ALLOWED_TENANT']

async function withHold(env: Record<string, string>, fn: (held: (balanceDate: string | null) => Promise<boolean>) => Promise<void>) {
  const { xeroWritesHeldForComparison } = await import('@/lib/cron/invariant-check')
  const previous = KEYS.map((key) => process.env[key])
  try {
    for (const key of KEYS) delete process.env[key]
    Object.assign(process.env, env)
    await fn((balanceDate) => xeroWritesHeldForComparison(balanceDate, NOW))
  } finally {
    KEYS.forEach((key, index) => { if (previous[index] === undefined) delete process.env[key]; else process.env[key] = previous[index] })
  }
}

const ENFORCED = { PRODUCER_HOLD_ENFORCED_DESTINATIONS: 'xero', XERO_WRITE_ALLOWED_TENANT: '00000000-0000-4000-8000-000000000001' }

test('held while Xero writes are not live yet', async () => {
  await withHold({ PRODUCER_HOLD_ENFORCED_DESTINATIONS: 'xero' }, async (held) => assert.equal(await held('2026-12-28'), true))
  await withHold({ ...ENFORCED, XERO_WRITES_LIVE_FROM: '2027-01-31T00:00:00.000Z' }, async (held) => assert.equal(await held('2026-12-28'), true))
})

test('the day the hold ends: last night\'s balance is still the old system\'s; an older balance is not excused', async () => {
  await withHold({ ...ENFORCED, XERO_WRITES_LIVE_FROM: '2026-12-29T00:00:00.000Z' }, async (held) => {
    assert.equal(await held('2026-12-28'), true)
    assert.equal(await held('2026-12-29'), false)
    assert.equal(await held('2026-12-20'), false)
  })
})

test('not held once writes have been live, with no hold at all, or for another connector', async () => {
  await withHold({ ...ENFORCED, XERO_WRITES_LIVE_FROM: '2026-11-01T00:00:00.000Z' }, async (held) => assert.equal(await held('2026-12-28'), false))
  await withHold({}, async (held) => assert.equal(await held('2026-12-28'), false))
  connector = null
  await withHold({ PRODUCER_HOLD_ENFORCED_DESTINATIONS: 'xero' }, async (held) => assert.equal(await held('2026-12-28'), false))
  connector = 'other'
  await withHold({ PRODUCER_HOLD_ENFORCED_DESTINATIONS: 'xero' }, async (held) => assert.equal(await held('2026-12-28'), false))
  connector = 'xero'
})
