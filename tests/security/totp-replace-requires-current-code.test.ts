import assert from 'node:assert/strict'
import test, { mock } from 'node:test'
import { generate, generateSecret } from 'otplib'

/**
 * /api/auth/totp-setup: replacing an ACTIVE authenticator needs a code from that authenticator,
 * not just a recent sign-in. First-time setup needs only the new authenticator's code.
 */
process.env.SETTINGS_ENCRYPTION_KEY ??= 'a1'.repeat(32)

// The clock is frozen. A code is valid only inside its own 30 s step (otplib's default tolerance is 0), so a code
// generated just before a boundary and posted just after it is rightly refused as invalid.
mock.timers.enable({ apis: ['Date'], now: Date.now() })

type Row = { id: string; totpEnabled: boolean; totpSecret: string | null; pendingTotpSecret: string | null }
const row: Row = { id: 'u1', totpEnabled: false, totpSecret: null, pendingTotpSecret: null }
const usedSteps = new Set<string>()
const rate = { allowed: true, calls: 0, cleared: 0 }

mock.module('@/lib/auth', {
  namedExports: {
    auth: async () => ({
      user: {
        id: 'u1', email: 'u1@example.com', name: 'U', role: 'ADMIN', supplierId: null,
        totpEnabled: row.totpEnabled, totpVerified: true, sessionVersion: 1,
        sessionAuthTime: Math.floor(Date.now() / 1000) - 30, sessionInvalidReason: null,
      },
    }),
  },
})
mock.module('@/lib/db', {
  namedExports: {
    db: {
      user: {
        findUnique: async () => ({ ...row }),
        update: async ({ data }: { data: Partial<Row> }) => {
          const { totpEnabled, totpSecret, pendingTotpSecret } = data
          if (totpEnabled !== undefined) row.totpEnabled = totpEnabled
          if (totpSecret !== undefined) row.totpSecret = totpSecret
          if (pendingTotpSecret !== undefined) row.pendingTotpSecret = pendingTotpSecret
        },
      },
      oneTimeToken: {
        deleteMany: async () => ({}),
        create: async ({ data }: { data: { key: string } }) => {
          if (usedSteps.has(data.key)) throw Object.assign(new Error('unique'), { code: 'P2002' })
          usedSteps.add(data.key)
        },
      },
    },
  },
})
mock.module('@/lib/rate-limit', {
  namedExports: {
    checkRateLimit: async () => { rate.calls += 1; return { allowed: rate.allowed, retryAfterSec: 60, remaining: 0 } },
    clearRateLimit: async () => { rate.cleared += 1 },
  },
})
mock.module('@/lib/activity-log', { namedExports: { logActivity: async () => {} } })

const route = () => import('../../app/api/auth/totp-setup/route.ts')
const secrets = () => import('../../lib/totp-secrets.ts')

async function post(body: unknown) {
  const { POST } = await route()
  const res = await POST(new Request('http://localhost/api/auth/totp-setup', {
    method: 'POST', body: JSON.stringify(body), headers: { 'content-type': 'application/json' },
  }) as never)
  return { status: res.status, body: await res.json() as { error?: string; code?: string; success?: boolean } }
}

async function activeSecret() {
  return (await (await secrets()).readTotpSecrets('u1'))?.totpSecret ?? null
}

async function pendingSecret() {
  return (await (await secrets()).readTotpSecrets('u1'))?.pendingTotpSecret ?? null
}

/** A six-digit code the secret does not produce in any step around now. */
async function wrongCodeFor(secret: string) {
  const now = Math.floor(Date.now() / 1000)
  const real = new Set(await Promise.all([-30, 0, 30].map((d) => generate({ secret, epoch: now + d }))))
  return ['000000', '111111', '222222', '333333'].find((c) => !real.has(c)) as string
}

/** Enrolled user with a staged replacement secret. */
async function enrolledWithStagedReplacement() {
  const { serializeTotpSecret } = await secrets()
  const current = generateSecret()
  Object.assign(row, { totpEnabled: true, totpSecret: serializeTotpSecret(current), pendingTotpSecret: null })
  usedSteps.clear()
  rate.allowed = true
  rate.calls = 0
  rate.cleared = 0
  const { GET } = await route()
  assert.equal((await GET()).status, 200)
  const next = await pendingSecret()
  assert.ok(next && next !== current)
  return { current, next }
}

test('starting a replacement stages a pending secret and leaves the active one in force', async () => {
  const { current } = await enrolledWithStagedReplacement()
  assert.equal(await activeSecret(), current)
  assert.equal(row.totpEnabled, true)
})

test('replacing without the current code is refused', async () => {
  const { current, next } = await enrolledWithStagedReplacement()
  const res = await post({ code: await generate({ secret: next }) })
  assert.equal(res.status, 400)
  assert.equal(res.body.code, 'current_code_required')
  assert.equal(await activeSecret(), current)
})

test('replacing with a wrong current code is refused', async () => {
  const { current, next } = await enrolledWithStagedReplacement()
  const res = await post({ code: await generate({ secret: next }), currentCode: await wrongCodeFor(current) })
  assert.equal(res.status, 400)
  assert.equal(res.body.code, 'invalid_current_code')
  assert.match(res.body.error ?? '', /current authenticator/i)
  assert.equal(await activeSecret(), current)
  assert.equal(rate.calls, 1, 'the guess is counted against the setup rate limit')
  assert.equal(rate.cleared, 0)
})

test('the new authenticator code does not pass as the current one', async () => {
  const { current, next } = await enrolledWithStagedReplacement()
  const code = await generate({ secret: next })
  if (code === await generate({ secret: current })) return
  const res = await post({ code, currentCode: code })
  assert.equal(res.body.code, 'invalid_current_code')
  assert.equal(await activeSecret(), current)
})

test('an already used current code is refused', async () => {
  const { current, next } = await enrolledWithStagedReplacement()
  const { verifyTotpCodeOnce } = await import('../../lib/auth/totp-replay.ts')
  const currentCode = await generate({ secret: current })
  assert.equal(await verifyTotpCodeOnce({ userId: 'u1', secret: current, code: currentCode }), 'ok')
  const res = await post({ code: await generate({ secret: next }), currentCode })
  assert.equal(res.status, 400)
  assert.match(res.body.error ?? '', /already used/i)
  assert.equal(await activeSecret(), current)
})

test('a wrong new code is refused without using up the current code', async () => {
  const { current, next } = await enrolledWithStagedReplacement()
  const res = await post({ code: await wrongCodeFor(next), currentCode: await generate({ secret: current }) })
  assert.equal(res.status, 400)
  assert.equal(usedSteps.size, 0)
  assert.equal(await activeSecret(), current)
})

test('the rate limit applies before any code is looked at', async () => {
  const { current, next } = await enrolledWithStagedReplacement()
  rate.allowed = false
  const res = await post({ code: await generate({ secret: next }), currentCode: await generate({ secret: current }) })
  assert.equal(res.status, 429)
  assert.equal(await activeSecret(), current)
})

test('replacing with the right current code is accepted', async () => {
  const { current, next } = await enrolledWithStagedReplacement()
  const res = await post({ code: await generate({ secret: next }), currentCode: await generate({ secret: current }) })
  assert.equal(res.status, 200)
  assert.equal(await activeSecret(), next)
  assert.equal(await pendingSecret(), null)
  assert.equal(row.totpEnabled, true)
  assert.equal(usedSteps.size, 1)
  assert.equal(rate.cleared, 1)
})

test('first-time setup needs only the new authenticator code', async () => {
  Object.assign(row, { totpEnabled: false, totpSecret: null, pendingTotpSecret: null })
  usedSteps.clear()
  rate.allowed = true
  const { GET } = await route()
  assert.equal((await GET()).status, 200)
  const next = await pendingSecret()
  assert.ok(next)
  const res = await post({ code: await generate({ secret: next }) })
  assert.equal(res.status, 200)
  assert.equal(await activeSecret(), next)
  assert.equal(row.totpEnabled, true)
  assert.equal(usedSteps.size, 0)
})

test('a leftover secret with 2FA switched off does not block setting up again', async () => {
  const { serializeTotpSecret } = await secrets()
  const next = generateSecret()
  Object.assign(row, { totpEnabled: false, totpSecret: serializeTotpSecret(generateSecret()), pendingTotpSecret: serializeTotpSecret(next) })
  rate.allowed = true
  const res = await post({ code: await generate({ secret: next }) })
  assert.equal(res.status, 200)
  assert.equal(await activeSecret(), next)
})
