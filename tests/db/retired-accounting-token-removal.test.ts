/**
 * The retired QuickBooks connector left no screen that can revoke its stored token, so docs/architecture.md gives the operator a psql command.
 * This runs THE DOCUMENTED SQL against the real schema, so a renamed table or column cannot leave the operator with a command that fails, and it
 * proves the command leaves the live Xero connection alone. Everything happens in a transaction that is rolled back.
 *
 * Gated on RUN_DB_RETENTION_TESTS (npm run test:db). Scratch database only; no network.
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import { config } from 'dotenv'

const skip = process.env.RUN_DB_RETENTION_TESTS !== '1'

test('the documented command removes a stored QuickBooks token and nothing else', { skip }, async () => {
  config({ path: '.env.local', quiet: true })
  config({ quiet: true })
  const doc = readFileSync(path.join(process.cwd(), 'docs/architecture.md'), 'utf8')
  const sql = /-c "(DELETE FROM accounting_tokens [^"]*)"/.exec(doc)?.[1]
  assert.ok(sql, 'docs/architecture.md gives the removal command')

  const { db } = await import('../../lib/db')
  const rollback = new Error('rollback')
  await assert.rejects(db.$transaction(async (tx) => {
    await tx.accountingToken.deleteMany({ where: { connector: { in: ['quickbooks', 'xero'] } } })
    for (const connector of ['quickbooks', 'xero']) {
      await tx.accountingToken.create({ data: { connector, accessToken: 'test', refreshToken: 'test', expiresAt: new Date(), tenantId: `token-removal-${connector}` } })
    }
    assert.equal(await tx.$executeRawUnsafe(sql), 1, 'exactly one row is deleted')
    assert.deepEqual((await tx.accountingToken.findMany({ where: { connector: { in: ['quickbooks', 'xero'] } }, select: { connector: true } })).map((row) => row.connector), ['xero'])
    throw rollback
  }), (error) => error === rollback)
})
