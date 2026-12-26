import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test from 'node:test'
import { config } from 'dotenv'

/** THE SHOP API'S CREDENTIALS against a real database: the script, the unique name and the sign-in. GATED on RUN_DB_RETENTION_TESTS. */
const skip = process.env.RUN_DB_RETENTION_TESTS !== '1'
if (skip && process.env.REQUIRE_DB_RETENTION_TESTS === '1') {
  throw new Error('REQUIRE_DB_RETENTION_TESTS=1 but RUN_DB_RETENTION_TESTS is not 1, so every test in tests/db/shop-api-clients.test.ts would have been skipped')
}

test('shop API credentials', { skip }, async (t) => {
  config({ path: '.env.local', quiet: true })
  config({ quiet: true })
  if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL is required when RUN_DB_RETENTION_TESTS=1')
  const { db } = await import('@/lib/db')
  const { authenticateShopClient } = await import('@/lib/domain/cart/http/service-auth')
  const { runShopApiCredentialCli } = await import('../../scripts/shop-api-credential')
  const name = `shop-${process.pid}-${randomUUID().slice(0, 8)}`
  t.after(async () => {
    const made = await db.shopApiClient.findMany({ where: { name }, select: { id: true } })
    await db.activityLog.deleteMany({ where: { entityId: { in: made.map((row) => row.id) } } })
    await db.shopApiClient.deleteMany({ where: { name } })
    await db.$disconnect()
  })
  const run = async (argv: string[]) => {
    const out: string[] = []
    const code = await runShopApiCredentialCli({ argv, stdout: { log: (m: string) => out.push(m) }, stderr: { error: () => {} }, disconnect: async () => {} })
    return { code, out }
  }

  const who = ['--by', 'db test', '--reason', 'db test']
  const created = await run(['create', '--name', name, ...who])
  assert.equal(created.code, 0)
  const bearer = `Bearer ${created.out[0]}`
  assert.equal((await run(['create', '--name', name, ...who])).code, 3, 'the database keeps a name unique')
  const stored = await db.shopApiClient.findUniqueOrThrow({ where: { name } })

  const at = (seconds: number) => new Date(Date.UTC(2026, 11, 25, 12, 0, seconds))
  const seen = async () => (await db.shopApiClient.findUniqueOrThrow({ where: { name } })).lastSeenAt
  assert.deepEqual(await authenticateShopClient(bearer, at(0)), { clientId: stored.id, name })
  assert.deepEqual(await seen(), at(0))
  await authenticateShopClient(bearer, at(59))
  assert.deepEqual(await seen(), at(0))
  await authenticateShopClient(bearer, at(60))
  assert.deepEqual(await seen(), at(60))

  const listed = await run(['list'])
  assert.ok(listed.out.some((line) => line.startsWith(`${stored.id}  ${name}  `)))
  assert.ok(!listed.out.join('\n').includes(stored.tokenHash))

  assert.equal((await run(['revoke', '--id', stored.id, ...who])).code, 0)
  const entries = await db.activityLog.findMany({ where: { entityId: stored.id }, orderBy: { createdAt: 'asc' }, select: { action: true, metadata: true } })
  assert.deepEqual(entries.map((entry) => entry.action), ['shop_api_credential_created', 'shop_api_credential_revoked'])
  assert.deepEqual(entries[1]!.metadata, { by: 'db test', reason: 'db test', name, id: stored.id })
  assert.equal(await authenticateShopClient(bearer, at(200)), null)
  assert.deepEqual(await seen(), at(60))
})
