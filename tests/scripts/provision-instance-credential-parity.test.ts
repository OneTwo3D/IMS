import assert from 'node:assert/strict'
import test from 'node:test'

import { resetUserCredentials } from '../../lib/auth/credential-reset'
import { PASSWORD_RESET_KEY_PREFIX } from '../../lib/auth/password-reset'
import { provisionDefaultAdmin } from '../../scripts/provision-instance.mjs'

// scripts/provision-instance.mjs repeats, in SQL, what resetUserCredentials does: it runs under plain node and cannot
// import it. This fails when the shared routine writes something this list does not have. The same effects are compared
// on a real database in tests/db/provision-instance-credential-reset.test.ts.

/** Every write of the shared routine (model.operation and the columns it sets), with the script's statement for it. */
const EFFECTS: Array<[write: string, sql: RegExp[]]> = [
  ['user.updateMany mobilePinHash', [/update users[\s\S]*mobile_pin_hash = null/]],
  ['user.update mobilePinFailures,mobilePinHash,passwordHash,sessionVersion', [
    /update users[\s\S]*mobile_pin_failures = 0/,
    /update users[\s\S]*"passwordHash" = \$3/,
    /update users[\s\S]*"sessionVersion" = "sessionVersion" \+ 1/,
  ]],
  ['mobileDevice.updateMany operatorSeenAt,operatorSessionVersion,operatorUserId', [
    /update mobile_devices\s+set operator_user_id = null, operator_session_version = null, operator_seen_at = null/,
  ]],
  ['passkey.deleteMany ', [/delete from passkeys/]],
  ['oneTimeToken.deleteMany ', [/delete from one_time_tokens/]],
]

async function sharedRoutineWrites(): Promise<string[]> {
  const writes: string[] = []
  const tx = new Proxy({}, {
    get: (_, model) => new Proxy({}, {
      get: (__, operation) => async (args: { data?: Record<string, unknown> }) => {
        writes.push(`${String(model)}.${String(operation)} ${Object.keys(args?.data ?? {}).sort().join(',')}`)
        return { count: 1 }
      },
    }),
  })
  await resetUserCredentials(tx as never, { userId: 'u1', passwordHash: 'hash', scannerPin: 'clear' })
  return writes
}

function fakeDb(userExists: boolean, failOn?: RegExp) {
  const queries: Array<{ sql: string; params: unknown[] }> = []
  return {
    queries,
    async query(sql: string, params: unknown[] = []) {
      queries.push({ sql: sql.trim(), params })
      if (failOn?.test(sql)) throw new Error('statement failed')
      if (/^\s*select id from users/.test(sql)) return userExists ? { rowCount: 1, rows: [{ id: 'u1' }] } : { rowCount: 0, rows: [] }
      return { rowCount: 1, rows: [] }
    },
  }
}

const OPTIONS = { email: 'admin@example.test', name: 'Admin', password: 'a-long-test-password' }

test('the provisioning script has every effect of the shared password reset', async () => {
  assert.deepEqual(
    await sharedRoutineWrites(),
    EFFECTS.map(([write]) => write),
    'resetUserCredentials changed: give scripts/provision-instance.mjs the same effect, then update EFFECTS',
  )

  const db = fakeDb(true)
  assert.deepEqual(await provisionDefaultAdmin(db, OPTIONS), { created: false })
  for (const [write, patterns] of EFFECTS) {
    for (const pattern of patterns) {
      assert.ok(db.queries.some((q) => pattern.test(q.sql)), `no statement for ${write}: ${pattern}`)
    }
  }
  const reset = db.queries.find((q) => /delete from one_time_tokens/.test(q.sql))
  assert.deepEqual(reset?.params, ['u1', PASSWORD_RESET_KEY_PREFIX])
})

test('an existing account is overwritten inside one transaction, which a failure rolls back', async () => {
  const ok = fakeDb(true)
  await provisionDefaultAdmin(ok, OPTIONS)
  const statements = ok.queries.map((q) => q.sql)
  assert.equal(statements[1], 'begin')
  assert.equal(statements.at(-1), 'commit')

  const failing = fakeDb(true, /delete from passkeys/)
  await assert.rejects(provisionDefaultAdmin(failing, OPTIONS), /statement failed/)
  assert.equal(failing.queries.at(-1)?.sql, 'rollback')
  assert.ok(!failing.queries.some((q) => q.sql === 'commit'))
})

test('creating a new account writes only the new row', async () => {
  const db = fakeDb(false)
  assert.deepEqual(await provisionDefaultAdmin(db, OPTIONS), { created: true })
  assert.equal(db.queries.length, 2)
  assert.match(db.queries[1]?.sql ?? '', /^insert into users/)
})
