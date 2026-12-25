import assert from 'node:assert/strict'
import test, { mock } from 'node:test'

/**
 * The sign-in audit trail: what each sign-in path records, what it never records, that failure entries are bounded,
 * and that a failing write never blocks a sign-in.
 */
process.env.AUTH_SECRET = 'test-auth-secret-for-sign-in-audit'
process.env.TRUSTED_PROXY_IPS = '10.0.0.1'
delete process.env.TURNSTILE_SECRET_KEY

type Row = { action: string; level?: string; userId?: string | null; entityId?: string | null; description: string; metadata?: Record<string, unknown>; tag: string }

const state = {
  rows: [] as Row[],
  userUpdates: [] as Array<{ where: { id: string }; data: Record<string, unknown> }>,
  failUserUpdate: false,
  failLog: false,
  user: null as Record<string, unknown> | null,
  session: null as { user: Record<string, unknown> } | null,
  passwordMatches: false,
  throttled: false,
  tokens: new Map<string, string>(),
  rateAllowed: true,
  totpOutcome: 'ok',
}

mock.module('@/lib/activity-log', {
  namedExports: {
    logActivity: async (row: Row) => {
      if (state.failLog) throw new Error('log store down')
      state.rows.push(row)
    },
  },
})
mock.module('@/lib/db', {
  namedExports: {
    db: {
      user: {
        findUnique: async () => state.user,
        update: async (args: { where: { id: string }; data: Record<string, unknown> }) => {
          if (state.failUserUpdate) throw new Error('database is read only')
          state.userUpdates.push(args)
        },
      },
      passkey: { findUnique: async () => null },
      oneTimeToken: { deleteMany: async () => ({}) },
    },
  },
})
mock.module('@/lib/auth/token-store', {
  namedExports: {
    consumeAuthToken: async (key: string) => state.tokens.get(key) ?? null,
    setAuthToken: async () => {},
  },
})
mock.module('bcryptjs', { defaultExport: { compare: async () => state.passwordMatches, hash: async () => 'hash' } })
mock.module('next/headers', {
  namedExports: {
    cookies: async () => ({ set: () => {} }),
    headers: async () => new Headers({ 'x-forwarded-for': '203.0.113.7' }),
  },
})
mock.module('@/lib/auth/login-throttle', {
  namedExports: {
    LOGIN_DEVICE_COOKIE_NAME: 'd',
    LOGIN_DEVICE_COOKIE_MAX_AGE_SEC: 1,
    LoginThrottledError: class extends Error {},
    readCookie: () => null,
    signDeviceCookie: () => 'c',
    verifyDeviceCookie: () => null,
    beginLoginAttempt: async () => (state.throttled
      ? { allowed: false, retryAfterSec: 8, reason: 'cooldown' }
      : { allowed: true, finish: async () => {} }),
  },
})
mock.module('@/lib/auth', { namedExports: { auth: async () => state.session } })
mock.module('@/lib/auth/server', { namedExports: { getSession: async () => state.session } })
mock.module('@/lib/public-app-url', { namedExports: { getPublicAppUrl: async () => 'https://ims.example.test' } })
mock.module('@/lib/rate-limit', {
  namedExports: {
    checkRateLimit: async () => ({ allowed: state.rateAllowed, retryAfterSec: 60, remaining: 0 }),
    clearRateLimit: async () => {},
  },
})
mock.module('@/lib/totp-secrets', { namedExports: { readTotpSecrets: async () => ({ totpSecret: 's' }) } })
mock.module('@/lib/auth/totp-replay', { namedExports: { verifyTotpCodeOnce: async () => state.totpOutcome } })

const alice = () => ({
  id: 'u-alice', email: 'alice@example.com', name: 'Alice', passwordHash: 'h', role: 'ADMIN', supplierId: null,
  pictureUrl: null, totpEnabled: false, active: true, sessionVersion: 1,
})

let audit: typeof import('../../lib/auth/sign-in-audit.ts')

test.beforeEach(async () => {
  audit = await import('../../lib/auth/sign-in-audit.ts')
  audit.resetSignInAuditForTests()
  state.rows = []
  state.userUpdates = []
  state.failUserUpdate = false
  state.failLog = false
  state.user = alice()
  state.session = null
  state.passwordMatches = false
  state.throttled = false
  state.tokens = new Map()
  state.rateAllowed = true
  state.totpOutcome = 'ok'
})

const headers = () => new Headers({ 'x-forwarded-for': '203.0.113.7' })

async function authorize(id: 'credentials' | 'passkey', credentials: Record<string, string>) {
  const { authConfig } = await import('../../lib/auth/config.ts')
  const providers = authConfig.providers as unknown as Array<{ options: { id: string; authorize: (c: unknown, r: Request) => Promise<unknown> } }>
  const provider = providers.find((p) => p.options.id === id)!
  return provider.options.authorize(credentials, new Request('http://localhost/x', { headers: headers() }))
}

const password = { email: 'Alice@Example.com', password: 'Sup3r-Secret-Pass!' }

function only(): Row {
  assert.equal(state.rows.length, 1, JSON.stringify(state.rows))
  return state.rows[0]
}

test('a password sign-in records user, client IP and method, and writes lastLoginAt', async () => {
  state.passwordMatches = true
  assert.ok(await authorize('credentials', password))
  const row = only()
  assert.equal(row.action, 'sign_in_succeeded')
  assert.equal(row.tag, 'auth')
  assert.equal(row.userId, 'u-alice')
  assert.equal(row.metadata?.clientIp, '203.0.113.7')
  assert.equal(row.metadata?.method, 'password')
  assert.equal(state.userUpdates.length, 1)
  assert.equal(state.userUpdates[0].where.id, 'u-alice')
  assert.ok(state.userUpdates[0].data.lastLoginAt instanceof Date)
})

test('with 2FA the password step does not count as a sign-in until the code is verified', async () => {
  state.passwordMatches = true
  state.user = { ...alice(), totpEnabled: true }
  assert.ok(await authorize('credentials', password))
  assert.equal(only().action, 'sign_in_password_accepted')
  assert.equal(state.userUpdates.length, 0)
})

test('a wrong password is recorded against the account, not as an action by that user', async () => {
  assert.equal(await authorize('credentials', password), null)
  const row = only()
  assert.equal(row.action, 'sign_in_failed')
  assert.equal(row.level, 'WARNING')
  assert.equal(row.entityId, 'u-alice')
  assert.equal(row.userId ?? null, null)
  assert.equal(state.userUpdates.length, 0)
})

test('an unknown address is recorded only as a keyed hash, and no row ever holds the password or the address', async () => {
  state.user = null
  await authorize('credentials', { email: 'Nobody@Example.com', password: password.password })
  await authorize('credentials', { email: 'nobody@example.com', password: password.password })
  const refs = state.rows.map((r) => r.metadata?.attemptRef)
  assert.match(String(refs[0]), /^[0-9a-f]{16}$/)
  assert.equal(refs[0], refs[1], 'the same address gives the same reference, whatever its case')
  const dump = JSON.stringify(state.rows).toLowerCase()
  assert.ok(!dump.includes('nobody'), dump)
  assert.ok(!dump.includes('sup3r'), dump)
})

test('a throttled attempt is recorded and still refused', async () => {
  state.throttled = true
  await assert.rejects(() => authorize('credentials', password))
  assert.equal(only().action, 'sign_in_throttled')
})

test('a passkey sign-in is recorded and writes lastLoginAt', async () => {
  state.tokens.set('passkey_auth:tok', 'u-alice')
  assert.ok(await authorize('passkey', { userId: 'u-alice', authToken: 'tok' }))
  const row = only()
  assert.equal(row.action, 'sign_in_succeeded')
  assert.equal(row.metadata?.method, 'passkey')
  assert.equal(state.userUpdates.length, 1)
  assert.ok(!JSON.stringify(state.rows).includes('tok"'))
})

test('a bad passkey token and an unknown passkey are recorded as failures', async () => {
  assert.equal(await authorize('passkey', { userId: 'u-alice', authToken: 'forged-token' }), null)
  assert.equal(only().action, 'sign_in_failed')
  assert.ok(!JSON.stringify(state.rows).includes('forged-token'))

  state.rows = []
  state.tokens.set('passkey_challenge:auth:k', 'challenge')
  const { verifyPasskeyAuthentication } = await import('../../app/actions/passkey.ts')
  const out = await verifyPasskeyAuthentication({ id: 'cred' } as never, 'auth:k')
  assert.ok('error' in out)
  const row = only()
  assert.equal(row.action, 'sign_in_failed')
  assert.equal(row.metadata?.method, 'passkey')
  assert.equal(row.metadata?.clientIp, '203.0.113.7')
})

test('sign-in still succeeds when the lastLoginAt write or the log write fails', async () => {
  state.passwordMatches = true
  state.failUserUpdate = true
  assert.ok(await authorize('credentials', password))
  assert.equal(only().action, 'sign_in_succeeded')

  state.failLog = true
  assert.ok(await authorize('credentials', password))
  state.failUserUpdate = false
  state.tokens.set('passkey_auth:tok', 'u-alice')
  assert.ok(await authorize('passkey', { userId: 'u-alice', authToken: 'tok' }))
  assert.equal(state.userUpdates.length, 1)
})

function post(path: string, body: unknown) {
  return new Request(`http://localhost${path}`, { method: 'POST', body: JSON.stringify(body), headers: { 'x-forwarded-for': '203.0.113.7', 'content-type': 'application/json' } })
}

const session = (over: Record<string, unknown> = {}) => ({ user: { id: 'u-alice', name: 'Alice', totpEnabled: true, totpVerified: false, ...over } })

test('2FA: a wrong or replayed code and a throttled attempt are recorded without the code; success completes the sign-in', async () => {
  const { POST } = await import('../../app/api/auth/totp/route.ts')
  state.session = session()
  state.user = { ...alice(), totpEnabled: true }

  for (const outcome of ['invalid', 'replayed']) {
    state.rows = []
    state.totpOutcome = outcome
    assert.equal((await POST(post('/api/auth/totp', { code: '918273' }) as never)).status, 400)
    const row = only()
    assert.equal(row.action, 'two_factor_failed')
    assert.equal(row.entityId, 'u-alice')
    assert.ok(!JSON.stringify(row).includes('918273'))
  }

  state.rows = []
  state.rateAllowed = false
  assert.equal((await POST(post('/api/auth/totp', { code: '918273' }) as never)).status, 429)
  assert.equal(only().action, 'sign_in_throttled')
  assert.equal(state.userUpdates.length, 0)

  state.rows = []
  state.rateAllowed = true
  state.totpOutcome = 'ok'
  state.failUserUpdate = false
  assert.equal((await POST(post('/api/auth/totp', { code: '918273' }) as never)).status, 200)
  assert.equal(only().action, 'sign_in_succeeded')
  assert.equal(only().metadata?.method, 'password_totp')
  assert.equal(state.userUpdates.length, 1)
})

test('step-up: wrong password, wrong code and throttling are recorded without either secret', async () => {
  const { POST } = await import('../../app/api/auth/step-up/route.ts')
  state.session = session({ totpVerified: true })
  state.user = { ...alice(), totpEnabled: true }
  const attempt = () => POST(post('/api/auth/step-up', { password: password.password, code: '918273' }) as never)

  assert.equal((await attempt()).status, 400)
  assert.equal(only().action, 'step_up_failed')

  state.rows = []
  state.passwordMatches = true
  state.totpOutcome = 'invalid'
  assert.equal((await attempt()).status, 400)
  assert.equal(only().action, 'step_up_failed')
  assert.ok(!JSON.stringify(state.rows).includes('918273'))
  assert.ok(!JSON.stringify(state.rows).includes('Sup3r'))

  state.rows = []
  state.rateAllowed = false
  assert.equal((await attempt()).status, 429)
  assert.equal(only().action, 'sign_in_throttled')
  assert.equal(only().metadata?.method, 'step_up')
})

test('a flood of failures is bounded, does not hide failures on a real account, and the gap is reported', async () => {
  let now = 1_000_000
  const clock = () => now
  for (let i = 0; i < 2000; i += 1) {
    await audit.recordSignInFailure({
      method: 'password', reason: 'bad_credentials', attemptedEmail: `x${i}@example.com`,
      headers: new Headers({ 'x-forwarded-for': `198.51.${Math.floor(i / 250)}.${i % 250}` }), now: clock,
    })
  }
  assert.equal(state.rows.length, audit.SIGN_IN_AUDIT_ANONYMOUS_MAX)

  state.rows = []
  const account = { id: 'u-alice', name: 'Alice' }
  for (let i = 0; i < 100; i += 1) {
    await audit.recordSignInFailure({ method: 'password', reason: 'bad_credentials', account, headers: headers(), now: clock })
  }
  assert.equal(state.rows.length, audit.SIGN_IN_AUDIT_PER_SUBJECT_MAX)

  state.rows = []
  now += audit.SIGN_IN_AUDIT_WINDOW_MS + 1
  await audit.recordSignInFailure({ method: 'password', reason: 'bad_credentials', account, headers: headers(), now: clock })
  assert.deepEqual(state.rows.map((r) => r.action), ['sign_in_entries_suppressed', 'sign_in_failed'])
  assert.equal(state.rows[0].metadata?.suppressed, 2000 - audit.SIGN_IN_AUDIT_ANONYMOUS_MAX + 100 - audit.SIGN_IN_AUDIT_PER_SUBJECT_MAX)
})

test('one source cannot use up the whole budget for unknown addresses', async () => {
  for (let i = 0; i < 100; i += 1) {
    await audit.recordSignInFailure({ method: 'password', reason: 'bad_credentials', attemptedEmail: `x${i}@example.com`, headers: headers() })
  }
  assert.equal(state.rows.length, audit.SIGN_IN_AUDIT_PER_SUBJECT_MAX)
})
