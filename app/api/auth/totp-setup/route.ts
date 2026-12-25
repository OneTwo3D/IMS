/**
 * GET    /api/auth/totp-setup  — generate a new TOTP secret + QR code data URL
 *                                (secret is staged server-side on the user row)
 * POST   /api/auth/totp-setup  — confirm code and enable 2FA. When 2FA is already on, this
 *                                replaces the authenticator and also needs `currentCode` from
 *                                the one being replaced
 * DELETE /api/auth/totp-setup  — disable 2FA (requires valid code)
 */
import { NextRequest } from 'next/server'
import { requireApiAuth, requireApiFreshAuth } from '@/lib/auth/server'
import { db } from '@/lib/db'
import { logActivity } from '@/lib/activity-log'
import { verify } from 'otplib'
import { z } from 'zod'
import { readTotpSecrets, serializeTotpSecret } from '@/lib/totp-secrets'
import { checkRateLimit, clearRateLimit } from '@/lib/rate-limit'
import { verifyTotpCodeOnce } from '@/lib/auth/totp-replay'
import { defaultTotpSetupGetDependencies, handleTotpSetupGet, totpJsonResponse } from './handler'

const confirmSchema = z.object({ code: z.string().length(6), currentCode: z.string().length(6).optional() })
const disableSchema = z.object({ code: z.string().length(6) })

/**
 * Per-user cap on code guesses against the confirm / disable endpoints. Without it a
 * hijacked (non-pending) session could brute-force the code to switch 2FA off.
 */
async function consumeSetupAttempt(userId: string): Promise<Response | null> {
  const rl = await checkRateLimit(`totp_setup:${userId}`, 5, 5 * 60_000, { failClosed: true })
  if (rl.allowed) return null
  return totpJsonResponse(
    { error: 'Too many attempts, try again later.' },
    { status: 429, headers: { 'Retry-After': String(rl.retryAfterSec) } },
  )
}

/**
 * A code from the ACTIVE authenticator, needed to switch 2FA off or to replace it. Returns null
 * when it is good (the time step is then used up).
 */
async function refuseBadActiveCode(
  userId: string,
  secret: string,
  code: string,
  invalid: { error: string; code?: string },
): Promise<Response | null> {
  const outcome = await verifyTotpCodeOnce({ userId, secret, code })
  if (outcome === 'ok') return null
  if (outcome === 'replayed') {
    return totpJsonResponse({ error: 'That code was already used. Wait for the next code.' }, { status: 400 })
  }
  return totpJsonResponse(invalid, { status: 400 })
}

export async function GET() {
  return handleTotpSetupGet(defaultTotpSetupGetDependencies)
}

export async function POST(request: NextRequest) {
  // Enabling (or replacing) the authenticator needs a recently re-authenticated
  // session: a stolen session must not be able to swap in the attacker's secret.
  const session = await requireApiFreshAuth()
  if ('headers' in session) return session
  const throttled = await consumeSetupAttempt(session.user.id)
  if (throttled) return throttled

  const body = await request.json()
  const parsed = confirmSchema.safeParse(body)
  if (!parsed.success) {
    return totpJsonResponse({ error: 'Invalid request' }, { status: 400 })
  }

  const secrets = await readTotpSecrets(session.user.id)
  if (!secrets?.pendingTotpSecret) {
    return totpJsonResponse({ error: 'No pending 2FA setup — start again' }, { status: 400 })
  }

  // Not recorded as a used step: this proves the NEW secret, which no sign-in can replay,
  // and burning the step would make the user's next sign-in code "already used".
  const result = await verify({ secret: secrets.pendingTotpSecret, token: parsed.data.code })
  if (!result.valid) {
    return totpJsonResponse({ error: 'Invalid code — please try again' }, { status: 400 })
  }

  // Replacing an active authenticator: a recent sign-in is not enough, the holder of the current
  // one has to agree. Checked here, where the active secret is written (GET only stages the pending
  // one), and after the new code so that a typo there does not use up the current code.
  const account = await db.user.findUnique({ where: { id: session.user.id }, select: { totpEnabled: true } })
  if (account?.totpEnabled && secrets.totpSecret) {
    if (!parsed.data.currentCode) {
      return totpJsonResponse(
        { error: 'Enter a code from your current authenticator to replace it.', code: 'current_code_required' },
        { status: 400 },
      )
    }
    const refusal = await refuseBadActiveCode(session.user.id, secrets.totpSecret, parsed.data.currentCode, {
      error: 'Invalid code from your current authenticator.',
      code: 'invalid_current_code',
    })
    if (refusal) return refusal
  }
  await clearRateLimit(`totp_setup:${session.user.id}`)

  await db.user.update({
    where: { id: session.user.id },
    data: {
      totpSecret: serializeTotpSecret(secrets.pendingTotpSecret),
      totpEnabled: true,
      pendingTotpSecret: null,
      sessionVersion: { increment: 1 },
    },
  })

  await logActivity({
    entityType: 'USER',
    entityId: session.user.id,
    tag: 'auth',
    action: 'updated',
    description: account?.totpEnabled
      ? 'Replaced the two-factor authentication (TOTP) authenticator'
      : 'Enabled two-factor authentication (TOTP)',
  })

  return totpJsonResponse({ success: true })
}

export async function DELETE(request: NextRequest) {
  const session = await requireApiAuth()
  if ('headers' in session) return session
  const throttled = await consumeSetupAttempt(session.user.id)
  if (throttled) return throttled

  const body = await request.json()
  const parsed = disableSchema.safeParse(body)
  if (!parsed.success) {
    return totpJsonResponse({ error: 'Invalid request' }, { status: 400 })
  }

  const secrets = await readTotpSecrets(session.user.id)
  if (!secrets?.totpSecret) {
    return totpJsonResponse({ error: '2FA not enabled' }, { status: 400 })
  }

  const refusal = await refuseBadActiveCode(session.user.id, secrets.totpSecret, parsed.data.code, { error: 'Invalid code' })
  if (refusal) return refusal
  await clearRateLimit(`totp_setup:${session.user.id}`)

  await db.user.update({
    where: { id: session.user.id },
    data: {
      totpSecret: null,
      totpEnabled: false,
      pendingTotpSecret: null,
      sessionVersion: { increment: 1 },
    },
  })

  await logActivity({
    entityType: 'USER',
    entityId: session.user.id,
    tag: 'auth',
    action: 'updated',
    description: 'Disabled two-factor authentication (TOTP)',
  })

  return totpJsonResponse({ success: true })
}
