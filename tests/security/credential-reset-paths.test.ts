import assert from 'node:assert/strict'
import test, { mock } from 'node:test'

/**
 * The three ways a password gets replaced (e-mailed link, admin, self-service) must each remove the same other ways
 * into the account: passkeys and open reset links, and end existing sessions.
 */
const writes: Array<{ op: string; args: Record<string, unknown>; inTransaction: boolean }> = []
let inTransaction = false
const record = (op: string) => async (args: Record<string, unknown>) => {
  writes.push({ op, args, inTransaction })
  return { count: 1 }
}

const tx = {
  user: {
    update: record('user.update'),
    updateMany: record('user.updateMany'),
    findUnique: async () => ({
      id: 'target', name: 'T', email: 't@example.com', role: 'MANAGER', supplierId: null, active: true, passwordHash: 'old',
    }),
  },
  passkey: { deleteMany: record('passkey.deleteMany') },
  oneTimeToken: { deleteMany: record('oneTimeToken.deleteMany') },
  salesOrder: { updateMany: record('salesOrder.updateMany') },
  mobileDevice: { updateMany: record('mobileDevice.updateMany') },
}
const db = {
  ...tx,
  $transaction: async (run: (client: typeof tx) => Promise<unknown>) => {
    inTransaction = true
    try {
      return await run(tx)
    } finally {
      inTransaction = false
    }
  },
}

const session = { user: { id: 'me', role: 'ADMIN' } }
mock.module('@/lib/db', { namedExports: { db } })
mock.module('@/lib/activity-log', { namedExports: { logActivity: async () => {} } })
mock.module('next/cache', { namedExports: { revalidatePath: () => {} } })
mock.module('next/headers', { namedExports: { headers: async () => new Headers() } })
mock.module('next/server', { namedExports: { after: () => {} } })
mock.module('bcryptjs', {
  defaultExport: { compare: async () => true, hash: async () => 'new-hash' },
  namedExports: { hash: async () => 'new-hash' },
})
mock.module('@/lib/mailer', { namedExports: { sendEmail: async () => {} } })
mock.module('@/lib/auth/token-store', { namedExports: { setAuthToken: async () => {}, consumeAuthToken: async () => 'target' } })
mock.module('@/lib/auth/server', {
  namedExports: {
    requireAuth: async () => session,
    requireFreshAuth: async () => session,
    requireAdmin: async () => session,
    requireFreshAdmin: async () => session,
    requirePermission: async () => session,
    freshAuthFailureResult: () => null,
  },
})

const STRONG = 'Correct-Horse-Battery-9!'

function assertScannerPinCleared(userId: string) {
  const data = writes.find((w) => w.op === 'user.update')?.args.data as Record<string, unknown>
  assert.equal(data.mobilePinHash, null)
  assert.equal(data.mobilePinFailures, 0)
  assert.deepEqual(writes.find((w) => w.op === 'mobileDevice.updateMany')?.args, {
    where: { operatorUserId: userId },
    data: { operatorUserId: null, operatorSessionVersion: null, operatorSeenAt: null },
  })
}

function assertScannerPinKept() {
  const data = writes.find((w) => w.op === 'user.update')?.args.data as Record<string, unknown>
  assert.ok(!('mobilePinHash' in data) && !('mobilePinFailures' in data))
  assert.deepEqual(writes.filter((w) => w.op === 'user.updateMany' || w.op === 'mobileDevice.updateMany'), [])
}

function assertCredentialsReset(userId: string) {
  const update = writes.find((w) => w.op === 'user.update')
  assert.ok(update, 'the user row is written')
  assert.deepEqual(update.args.where, { id: userId })
  const data = update.args.data as Record<string, unknown>
  assert.equal(data.passwordHash, 'new-hash')
  assert.deepEqual(data.sessionVersion, { increment: 1 })
  assert.deepEqual(writes.find((w) => w.op === 'passkey.deleteMany')?.args.where, { userId })
  assert.deepEqual(writes.find((w) => w.op === 'oneTimeToken.deleteMany')?.args.where, { key: { startsWith: 'password_reset:' }, value: userId })
  assert.ok(writes.every((w) => w.inTransaction), 'all of it commits together')
}

test.beforeEach(() => { writes.length = 0 })

test('e-mailed reset', async () => {
  const { resetPassword } = await import('../../app/actions/password-reset.ts')
  // The mocked conditional write reports one row, i.e. the user had a PIN.
  assert.deepEqual(await resetPassword('token', STRONG), { success: true, scannerPinCleared: true })
  assertCredentialsReset('target')
  assertScannerPinCleared('target')
})

test('admin password reset', async () => {
  const { updateUser } = await import('../../app/actions/users.ts')
  assert.deepEqual(await updateUser('target', { password: STRONG }), { success: true, scannerPinCleared: true })
  assertCredentialsReset('target')
  assertScannerPinCleared('target')
})

test('self-service password change', async () => {
  const { changePassword } = await import('../../app/actions/profile.ts')
  assert.deepEqual(await changePassword({ currentPassword: 'old', newPassword: STRONG }), { success: true })
  assertCredentialsReset('me')
  assertScannerPinKept()
})

test('an admin setting their own password on the Users page keeps their scanner PIN', async () => {
  const { updateUser } = await import('../../app/actions/users.ts')
  assert.deepEqual(await updateUser('me', { password: STRONG }), { success: true })
  assertCredentialsReset('me')
  assertScannerPinKept()
})

test('an admin edit that sets no password leaves passkeys and reset links alone', async () => {
  const { updateUser } = await import('../../app/actions/users.ts')
  assert.deepEqual(await updateUser('target', { role: 'WAREHOUSE' }), { success: true })
  assert.deepEqual(writes.map((w) => w.op), ['user.update'])
})
