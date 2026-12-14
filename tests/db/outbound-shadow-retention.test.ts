import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test from 'node:test'
import { config } from 'dotenv'

/**
 * `outbound_shadow_writes` RETENTION AGAINST A REAL POSTGRES (switchover plan D2: held-off phase + 6 months after the flip).
 *
 * Runs the REAL `purgeExpiredData` with the environment of an installation whose Xero writes went live a year ago, and reads the
 * probe rows back:
 *   * a Xero shadow last produced 7 months ago        -> deleted
 *   * a Xero shadow last produced 5 months ago        -> kept (later of last update and flip, plus 6 months, not reached)
 *   * a Mintsoft shadow last produced 3 years ago      -> kept (Mintsoft is still held: no grant, no live-from)
 * and with the hold on (nothing set) nothing is deleted. Probe rows carry a unique subjectId and are removed afterwards.
 * GATED on RUN_DB_RETENTION_TESTS (npm run test:db).
 */
const skip = process.env.RUN_DB_RETENTION_TESTS !== '1'
if (skip && process.env.REQUIRE_DB_RETENTION_TESTS === '1') {
  throw new Error('REQUIRE_DB_RETENTION_TESTS=1 but RUN_DB_RETENTION_TESTS is not 1: tests/db/outbound-shadow-retention.test.ts would have been skipped.')
}

const ENV_KEYS = ['XERO_WRITE_ALLOWED_TENANT', 'XERO_WRITES_LIVE_FROM', 'MINTSOFT_WRITE_ALLOWED', 'MINTSOFT_WRITES_LIVE_FROM']

async function withEnv<T>(values: Record<string, string>, fn: () => Promise<T>): Promise<T> {
  const saved = Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]))
  for (const key of ENV_KEYS) delete process.env[key]
  Object.assign(process.env, values)
  try {
    return await fn()
  } finally {
    for (const key of ENV_KEYS) {
      if (saved[key] === undefined) delete process.env[key]
      else process.env[key] = saved[key]
    }
  }
}

const monthsAgo = (months: number) => new Date(Date.now() - months * 30.5 * 24 * 3600 * 1000)

async function setup(t: { after: (fn: () => Promise<unknown>) => void }) {
  config({ path: '.env.local', quiet: true })
  config({ quiet: true })
  if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL is required when RUN_DB_RETENTION_TESTS=1')
  const { db } = await import('../../lib/db/index.ts')
  const { purgeExpiredData } = await import('../../lib/data-retention.ts')
  const tag = randomUUID()
  t.after(() => db.outboundShadowWrite.deleteMany({ where: { subjectId: { startsWith: `osr-${tag}` } } }))
  const row = (destination: string, name: string, last: Date) => ({
    destination, operation: 'purchase.bill', subjectType: 'PurchaseOrder', subjectId: `osr-${tag}-${name}`,
    payloadDigest: 'a'.repeat(64), reason: 'no_grant', owner: 'unknown', phase: 'P1', grantState: 'absent',
    firstProducedAt: last, lastProducedAt: last,
  })
  await db.outboundShadowWrite.createMany({
    data: [
      row('xero', 'xero-old', monthsAgo(7)),
      row('xero', 'xero-recent', monthsAgo(5)),
      row('mintsoft', 'mintsoft-old', monthsAgo(36)),
    ],
  })
  const present = async () => new Set((await db.outboundShadowWrite.findMany({ where: { subjectId: { startsWith: `osr-${tag}` } }, select: { subjectId: true } })).map((r) => r.subjectId.slice(`osr-${tag}-`.length)))
  return { purgeExpiredData, present }
}

test('RETENTION: shadow rows older than 6 months are deleted only for a destination that went live more than 6 months ago', { skip }, async (t) => {
  const { purgeExpiredData, present } = await setup(t)
  const xeroLive = { XERO_WRITE_ALLOWED_TENANT: '123e4567-e89b-12d3-a456-426614174000', XERO_WRITES_LIVE_FROM: monthsAgo(12).toISOString().replace(/\.\d+Z$/, 'Z') }
  const result = await withEnv(xeroLive, () => purgeExpiredData())
  assert.ok(result.outboundShadowWritesDeleted >= 1)
  assert.deepEqual([...(await present())].sort(), ['mintsoft-old', 'xero-recent'])
})

test('RETENTION: nothing is deleted while the hold is on', { skip }, async (t) => {
  const { purgeExpiredData, present } = await setup(t)
  await withEnv({}, () => purgeExpiredData())
  assert.deepEqual([...(await present())].sort(), ['mintsoft-old', 'xero-old', 'xero-recent'])
})

test('RETENTION: a flip under 6 months ago deletes nothing, however old the rows', { skip }, async (t) => {
  const { purgeExpiredData, present } = await setup(t)
  const recent = { XERO_WRITE_ALLOWED_TENANT: '123e4567-e89b-12d3-a456-426614174000', XERO_WRITES_LIVE_FROM: monthsAgo(2).toISOString().replace(/\.\d+Z$/, 'Z') }
  await withEnv(recent, () => purgeExpiredData())
  assert.deepEqual([...(await present())].sort(), ['mintsoft-old', 'xero-old', 'xero-recent'])
})
