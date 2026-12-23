import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test from 'node:test'
import { config } from 'dotenv'

/**
 * scripts/provision-instance.mjs overwriting an existing account, against a real Postgres: it must leave the account
 * as an administrator's reset (resetUserCredentials) leaves an identical one, all of it or none of it.
 */
const skip = process.env.RUN_DB_RETENTION_TESTS !== '1'

test('provision-instance resets an existing account like the shared password reset', { skip }, async (t) => {
  config({ path: '.env.local', quiet: true })
  config({ quiet: true })
  if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL is required when RUN_DB_RETENTION_TESTS=1')

  const { db } = await import('../../lib/db/index.ts')
  const { resetUserCredentials } = await import('../../lib/auth/credential-reset.ts')
  const { passwordResetTokenKey, PASSWORD_RESET_KEY_PREFIX } = await import('../../lib/auth/password-reset.ts')
  const { provisionDefaultAdmin, provisioningClient } = await import('../../scripts/provision-instance.mjs')
  const bcrypt = (await import('bcryptjs')).default

  const run = randomUUID()
  const userIds: string[] = []
  const client = provisioningClient(process.env.DATABASE_URL)
  await client.connect()
  t.after(async () => {
    await client.end()
    await db.oneTimeToken.deleteMany({ where: { value: { in: userIds } } })
    await db.mobileDevice.deleteMany({ where: { userId: { in: userIds } } })
    await db.user.deleteMany({ where: { id: { in: userIds } } })
    await db.$disconnect()
  })

  /** An account with everything a reset removes, and the things it must leave. */
  async function seed(label: string) {
    const user = await db.user.create({
      data: {
        email: `provision-${label}-${run}@example.test`, name: 'Admin', passwordHash: 'old-hash', role: 'ADMIN',
        sessionVersion: 3, mobilePinHash: 'old-pin-hash', mobilePinFailures: 20,
      },
    })
    userIds.push(user.id)
    await db.passkey.create({ data: { userId: user.id, credentialId: `${label}-${run}`, credentialPublicKey: new Uint8Array([1]), transports: [] } })
    const expiresAt = new Date(Date.now() + 600_000)
    await db.oneTimeToken.create({ data: { key: passwordResetTokenKey(`${label}-${run}`), value: user.id, expiresAt } })
    // Not a reset link: stays.
    await db.oneTimeToken.create({ data: { key: `totp_verify:${label}-${run}`, value: user.id, expiresAt } })
    await db.mobileDevice.create({
      data: {
        name: 'Scanner', tokenHash: `${label}-${run}`, userId: user.id, pairedSessionVersion: 3,
        operatorUserId: user.id, operatorSessionVersion: 3, operatorSeenAt: new Date(),
      },
    })
    return user
  }

  async function state(userId: string) {
    // Everything on the row except what differs between any two accounts.
    const user = await db.user.findUniqueOrThrow({
      where: { id: userId }, omit: { id: true, email: true, passwordHash: true, createdAt: true, updatedAt: true },
    })
    const tokens = await db.oneTimeToken.findMany({ where: { value: userId } })
    const devices = await db.mobileDevice.findMany({ where: { userId } })
    return {
      user,
      passkeys: await db.passkey.count({ where: { userId } }),
      resetLinks: tokens.filter((row) => row.key.startsWith(PASSWORD_RESET_KEY_PREFIX)).length,
      otherTokens: tokens.filter((row) => !row.key.startsWith(PASSWORD_RESET_KEY_PREFIX)).length,
      devices: devices.map((d) => ({
        pairedSessionVersion: d.pairedSessionVersion, revoked: d.revokedAt !== null,
        operator: d.operatorUserId !== null, operatorSessionVersion: d.operatorSessionVersion, operatorSeen: d.operatorSeenAt !== null,
      })),
    }
  }

  const password = `test-${randomUUID()}`
  const byRoutine = await seed('routine')
  const byScript = await seed('script')
  const bystander = await seed('bystander')
  const untouched = await state(bystander.id)

  await t.test('a failed statement leaves the account as it was', async () => {
    const before = await state(byScript.id)
    const failing = {
      query: (sql: string, params?: unknown[]) =>
        /delete from one_time_tokens/.test(sql) ? Promise.reject(new Error('statement failed')) : client.query(sql, params),
    }
    await assert.rejects(provisionDefaultAdmin(failing as never, { email: byScript.email, name: 'Admin', password }), /statement failed/)
    assert.deepEqual(await state(byScript.id), before)
    assert.equal((await db.user.findUniqueOrThrow({ where: { id: byScript.id } })).passwordHash, 'old-hash')
  })

  await t.test('the overwrite ends the same access as the shared routine', async () => {
    await db.$transaction((tx) => resetUserCredentials(tx, { userId: byRoutine.id, passwordHash: 'new-hash', scannerPin: 'clear' }))
    assert.deepEqual(await provisionDefaultAdmin(client, { email: byScript.email.toUpperCase(), name: 'Admin', password }), { created: false })

    const after = await state(byScript.id)
    assert.deepEqual(after, await state(byRoutine.id))
    assert.equal(after.user.sessionVersion, 4)
    assert.equal(after.user.mobilePinHash, null)
    assert.equal(after.user.mobilePinFailures, 0)
    assert.equal(after.passkeys, 0)
    assert.equal(after.resetLinks, 0)
    assert.equal(after.otherTokens, 1)
    assert.equal(after.devices[0]?.operator, false)
    assert.equal(await bcrypt.compare(password, (await db.user.findUniqueOrThrow({ where: { id: byScript.id } })).passwordHash), true)
    assert.deepEqual(await state(bystander.id), untouched)
  })
})
