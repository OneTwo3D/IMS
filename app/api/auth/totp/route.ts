/**
 * POST /api/auth/totp
 * Verifies a TOTP code during the 2FA challenge step.
 * Returns a one-time token the client uses to securely update the session.
 */
import { randomBytes } from 'crypto'
import { NextRequest } from 'next/server'
import { auth } from '@/lib/auth'
import { db } from '@/lib/db'
import { z } from 'zod'
import { setAuthToken } from '@/lib/auth/token-store'
import { checkRateLimit, clearRateLimit } from '@/lib/rate-limit'
import { readTotpSecrets } from '@/lib/totp-secrets'
import { verifyTotpCodeOnce } from '@/lib/auth/totp-replay'
import { recordSignInFailure, recordSignInSuccess } from '@/lib/auth/sign-in-audit'

const schema = z.object({ code: z.string().length(6) })

export async function POST(request: NextRequest) {
  const session = await auth()
  if (!session?.user?.id) {
    return Response.json({ error: 'Unauthorised' }, { status: 401 })
  }
  // This route intentionally cannot use requireApiAuthSession: pending-TOTP
  // sessions must be allowed to complete verification, but invalidated sessions
  // still need to be rejected before rate-limit state is consumed.
  if (session.user.sessionInvalidReason) {
    return Response.json({ error: 'Session expired' }, { status: 401 })
  }

  const account = { id: session.user.id, name: session.user.name }
  const rlKey = `totp_verify:${session.user.id}`
  const rl = await checkRateLimit(rlKey, 5, 5 * 60_000, { failClosed: true })
  if (!rl.allowed) {
    await recordSignInFailure({ method: 'totp', reason: 'throttled', account, headers: request.headers })
    return Response.json(
      { error: 'Too many attempts, try again later.' },
      { status: 429, headers: { 'Retry-After': String(rl.retryAfterSec) } },
    )
  }

  const body = await request.json()
  const parsed = schema.safeParse(body)
  if (!parsed.success) {
    return Response.json({ error: 'Invalid code format' }, { status: 400 })
  }

  const user = await db.user.findUnique({
    where: { id: session.user.id },
    select: { totpEnabled: true },
  })
  const secrets = await readTotpSecrets(session.user.id)
  if (!user?.totpEnabled || !secrets?.totpSecret) {
    return Response.json({ error: '2FA not enabled' }, { status: 400 })
  }

  const outcome = await verifyTotpCodeOnce({
    userId: session.user.id,
    secret: secrets.totpSecret,
    code: parsed.data.code,
  })
  if (outcome !== 'ok') {
    await recordSignInFailure({ method: 'totp', reason: outcome === 'replayed' ? 'replayed_code' : 'bad_code', account, headers: request.headers })
  }
  if (outcome === 'replayed') {
    return Response.json(
      { error: 'That code was already used. Wait for the next code and try again.' },
      { status: 400 },
    )
  }
  if (outcome !== 'ok') {
    return Response.json({ error: 'Invalid code' }, { status: 400 })
  }

  // Success — clear the rate-limit bucket so the next genuine verify is clean.
  await clearRateLimit(rlKey)

  // Generate a one-time token for secure session update
  const totpToken = randomBytes(32).toString('hex')
  await setAuthToken(`totp_verify:${totpToken}`, session.user.id, 60_000) // 60s TTL
  // This is where a password sign-in with 2FA completes.
  if (!session.user.totpVerified) await recordSignInSuccess({ account, method: 'password_totp', headers: request.headers })

  return Response.json({ success: true, totpToken })
}
