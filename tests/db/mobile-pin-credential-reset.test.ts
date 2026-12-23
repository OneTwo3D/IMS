import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import test, { mock } from 'node:test'
import { randomUUID } from 'node:crypto'

/**
 * A password reset (by an administrator, or by e-mailed link) also ends the scanner PIN; a change of one's own password
 * does not. Against a real database, with the scanner's own sign-in route.
 * GATED on RUN_DB_RETENTION_TESTS (npm run test:db).
 */
const skip = process.env.RUN_DB_RETENTION_TESTS !== '1'

const state = { session: null as { user: Record<string, unknown> } | null }
const require = createRequire(import.meta.url)
mock.module('@/lib/auth', { namedExports: { auth: async () => state.session } })
mock.module('next/cache', { namedExports: { revalidatePath: () => undefined, revalidateTag: () => undefined } })
mock.module('next/headers', { namedExports: { headers: async () => new Headers() } })
mock.module('next/server', { namedExports: { ...require('next/server'), after: () => undefined } })

const PIN = '482915'
const OTHER_PIN = '907316'
const PASSWORD = 'Correct-Horse-Battery-9!'
const NEW_PASSWORD = 'Purple-Otter-Lantern-4?'

test('password resets and the scanner PIN', { skip }, async (t) => {
  const { mobileFixtures } = await import('../helpers/mobile-api-fixtures.ts')
  const fx = await mobileFixtures()
  const { db, run, call, mkDevice, signIn } = fx
  const bcrypt = (await import('bcryptjs')).default
  const operator = await import('../../app/api/mobile/v1/operator/route.ts')
  const users = await import('../../app/actions/users.ts')
  const profile = await import('../../app/actions/profile.ts')
  const { resetPassword } = await import('../../app/actions/password-reset.ts')
  const { setAuthToken } = await import('../../lib/auth/token-store.ts')
  const { passwordResetTokenKey } = await import('../../lib/auth/password-reset.ts')
  const { pinRateLimitKey, pinUserRateLimitKey } = await import('../../lib/mobile/operator.ts')
  const { clearRateLimit } = await import('../../lib/security/rate-limit.ts')

  const created: string[] = []
  const pinHash = await bcrypt.hash(PIN, 4)
  const mkUser = async (suffix: string, extra: Record<string, unknown> = {}) => {
    const user = await db.user.create({
      data: {
        email: `${run}-${suffix}@example.test`.toLowerCase(), name: `${run} ${suffix}`, role: 'WAREHOUSE',
        passwordHash: await bcrypt.hash(PASSWORD, 4), mobilePinHash: pinHash, mobilePinFailures: 7, ...extra,
      },
    })
    created.push(user.id)
    return user
  }
  t.after(async () => {
    await db.mobileDevice.updateMany({ where: { operatorUserId: { in: created } }, data: { operatorUserId: null } })
    await fx.restore()
    await db.activityLog.deleteMany({ where: { OR: [{ userId: { in: created } }, { entityId: { in: created } }] } })
    await db.oneTimeToken.deleteMany({ where: { value: { in: created } } })
    await db.user.deleteMany({ where: { id: { in: created } } })
  })

  const admin = await mkUser('admin', { role: 'ADMIN' })
  const bystander = await mkUser('bystander', { mobilePinHash: await bcrypt.hash(OTHER_PIN, 4) })

  const asWeb = (user: { id: string; email: string; name: string; role: string }) => {
    state.session = {
      user: { id: user.id, email: user.email, name: user.name, role: user.role, supplierId: null, totpEnabled: false, totpVerified: true, sessionVersion: 1, sessionAuthTime: Math.floor(Date.now() / 1000) },
    }
  }
  const row = (id: string) => db.user.findUniqueOrThrow({ where: { id }, select: { mobilePinHash: true, mobilePinFailures: true } })
  const session = (deviceId: string) => db.mobileDevice.findUniqueOrThrow({
    where: { id: deviceId }, select: { operatorUserId: true, operatorSessionVersion: true, operatorSeenAt: true, revokedAt: true, tokenHash: true },
  })
  const mkSignedIn = async (userId: string) => {
    const scanner = await mkDevice()
    created.push(scanner.user.id)
    await signIn(scanner.deviceId, userId)
    return scanner
  }
  const pinSignIn = async (scanner: { token: string; deviceId: string }, userId: string, pin: string) => {
    state.session = null
    await clearRateLimit(pinRateLimitKey(scanner.deviceId))
    await clearRateLimit(pinUserRateLimitKey(userId))
    return call(operator.POST, scanner.token, { body: { userId, pin } })
  }

  const assertReset = async (user: { id: string }, scanner: Awaited<ReturnType<typeof mkSignedIn>>, other: Awaited<ReturnType<typeof mkSignedIn>>) => {
    assert.deepEqual(await row(user.id), { mobilePinHash: null, mobilePinFailures: 0 })
    const ended = await session(scanner.deviceId)
    assert.deepEqual([ended.operatorUserId, ended.operatorSessionVersion, ended.operatorSeenAt], [null, null, null])
    assert.equal(ended.revokedAt, null, 'the scanner stays paired')
    assert.equal((await session(other.deviceId)).operatorUserId, bystander.id)
    assert.equal((await row(bystander.id)).mobilePinFailures, 7)
    assert.ok((await row(bystander.id)).mobilePinHash)
    const refused = await pinSignIn(scanner, user.id, PIN)
    assert.equal(refused.status, 401)
    assert.equal((await session(scanner.deviceId)).operatorUserId, null)
  }
  const auditOf = async (userId: string, action: string) => (await db.activityLog.findFirstOrThrow({
    where: { entityId: userId, action }, orderBy: { createdAt: 'desc' },
  }))

  await t.test('administrator reset', async () => {
    const user = await mkUser('by-admin')
    const scanner = await mkSignedIn(user.id)
    const other = await mkSignedIn(bystander.id)
    asWeb(admin)
    assert.deepEqual(await users.updateUser(user.id, { password: NEW_PASSWORD }), { success: true, scannerPinCleared: true })
    const audit = await auditOf(user.id, 'updated')
    assert.equal(audit.userId, admin.id)
    assert.match(audit.description, /scanner PIN cleared/)
    assert.deepEqual(audit.metadata, { scannerPinCleared: true })
    await assertReset(user, scanner, other)

    // Nothing to clear the second time, and nothing said about it.
    asWeb(admin)
    assert.deepEqual(await users.updateUser(user.id, { password: PASSWORD }), { success: true })
    assert.doesNotMatch((await auditOf(user.id, 'updated')).description, /PIN/)
  })

  await t.test('e-mailed reset', async () => {
    const user = await mkUser('by-mail')
    const scanner = await mkSignedIn(user.id)
    const other = await mkSignedIn(bystander.id)
    const token = randomUUID()
    await setAuthToken(passwordResetTokenKey(token), user.id, 60_000)
    state.session = null
    assert.deepEqual(await resetPassword(token, NEW_PASSWORD), { success: true, scannerPinCleared: true })
    assert.match((await auditOf(user.id, 'password_reset')).description, /scanner PIN cleared/)
    await assertReset(user, scanner, other)
  })

  await t.test('changing your own password keeps the PIN', async () => {
    const user = await mkUser('own', { mobilePinFailures: 3 })
    const scanner = await mkDevice()
    created.push(scanner.user.id)
    asWeb(user)
    assert.deepEqual(await profile.changePassword({ currentPassword: PASSWORD, newPassword: NEW_PASSWORD }), { success: true })
    assert.deepEqual(await row(user.id), { mobilePinHash: pinHash, mobilePinFailures: 3 })
    assert.equal((await pinSignIn(scanner, user.id, PIN)).status, 200)
  })
})
