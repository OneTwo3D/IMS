import type { NextAuthConfig } from 'next-auth'
import Credentials from 'next-auth/providers/credentials'
import bcrypt from 'bcryptjs'
import { cache } from 'react'
import { z } from 'zod'
import { db } from '@/lib/db'
import { consumeAuthToken } from '@/lib/auth/token-store'
import { cookies } from 'next/headers'
import {
  beginLoginAttempt,
  LOGIN_DEVICE_COOKIE_MAX_AGE_SEC,
  LOGIN_DEVICE_COOKIE_NAME,
  LoginThrottledError,
  readCookie,
  signDeviceCookie,
  verifyDeviceCookie,
} from '@/lib/auth/login-throttle'
import { recordPasswordAccepted, recordSignInFailure, recordSignInSuccess } from '@/lib/auth/sign-in-audit'
import { getClientIp, isTrustedProxyConfigured } from '@/lib/request-ip'
import { isTurnstileEnabled, verifyTurnstileToken } from '@/lib/turnstile'
import {
  evaluateSessionState,
  isSessionInvalidReason,
  SESSION_REVALIDATION_SELECT,
} from '@/lib/auth/session-state'

const loginSchema = z.object({
  email: z.string().email(),
  password: z.string().min(1),
})

const DUMMY_BCRYPT_HASH = '$2b$12$Q7QxTQqR0p6vJY9Yx1m8JOkjH3J0mD6G4jY6YtV2v0mL4YvM1gM9S'

const deviceCookieSecret = () => process.env.NEXTAUTH_SECRET || process.env.AUTH_SECRET || ''

const nowSeconds = () => Math.floor(Date.now() / 1000)

const findLoginUser = (email: string) => db.user.findUnique({
  where: { email },
  select: {
    id: true,
    email: true,
    name: true,
    passwordHash: true,
    role: true,
    supplierId: true,
    pictureUrl: true,
    totpEnabled: true,
    active: true,
    sessionVersion: true,
  },
})

const getSessionRevalidationUser = cache(async (userId: string) => db.user.findUnique({
  where: { id: userId },
  select: SESSION_REVALIDATION_SELECT,
}))

export const authConfig: NextAuthConfig = {
  trustHost: true,
  pages: {
    signIn: '/login',
  },
  session: {
    strategy: 'jwt',
    maxAge: 30 * 24 * 60 * 60, // 30 days
  },
  callbacks: {
    authorized({ auth, request: { nextUrl } }) {
      const isLoggedIn = !!auth?.user && !auth.user.sessionInvalidReason
      const isAuthPage =
        nextUrl.pathname.startsWith('/login') ||
        nextUrl.pathname.startsWith('/2fa')
      const isApiAuth = nextUrl.pathname.startsWith('/api/auth')
      const isPublic = isAuthPage || isApiAuth

      if (isPublic) return true
      if (isLoggedIn) return true
      return false // redirect to /login
    },
    async jwt({ token, user, trigger, session }) {
      // Set true only after a valid step-up one-time token is consumed below; the
      // actual sessionAuthTime refresh is applied AFTER session-state validation
      // so it can't resurrect a force-logged-out session (Codex review).
      let stepUpVerified = false
      if (user) {
        token.id = user.id
        token.role = (user as { role?: string }).role
        token.supplierId = (user as { supplierId?: string | null }).supplierId ?? null
        token.totpEnabled = (user as { totpEnabled?: boolean }).totpEnabled
        token.totpVerified = (user as { totpVerified?: boolean }).totpVerified ?? false
        token.pictureUrl = (user as { pictureUrl?: string | null }).pictureUrl ?? null
        token.sessionVersion = (user as { sessionVersion?: number }).sessionVersion ?? 1
        token.sessionAuthTime = (user as { sessionAuthTime?: number }).sessionAuthTime ?? nowSeconds()
        token.sessionInvalidReason = null
      }
      // Allow client-side session.update() to refresh non-sensitive token fields only.
      // SECURITY: totpVerified and totpEnabled must only be set server-side (TOTP API route),
      // never from client session.update() — otherwise a user could bypass 2FA.
      if (trigger === 'update' && session) {
        if (session.pictureUrl !== undefined) token.pictureUrl = session.pictureUrl
        if (session.name !== undefined) token.name = session.name
        // totpVerified can only be set via a server-issued one-time token
        if (session.totpVerified === true && session._totpToken) {
          const verified = await consumeAuthToken(`totp_verify:${session._totpToken}`)
          if (verified === token.id) {
            token.totpVerified = true
          }
        }
        // Step-up re-auth: refresh sessionAuthTime in place ONLY when the client
        // presents a one-time token minted by POST /api/auth/step-up after a
        // successful password (+TOTP) re-verification. Same trust model as
        // _totpToken — the token is server-issued, single-use, bound to the user.
        if (typeof session._stepUpToken === 'string' && session._stepUpToken) {
          const verified = await consumeAuthToken(`step_up:${session._stepUpToken}`)
          // Defer the refresh — see stepUpVerified declaration and its use after
          // session-state validation, so a token minted before a force-logout
          // can't refresh auth time past the forceLogoutAt boundary.
          if (verified === token.id) stepUpVerified = true
        }
      }
      if (typeof token.id === 'string') {
        let user
        try {
          user = await getSessionRevalidationUser(token.id)
        } catch (error) {
          console.warn('[auth] session revalidation lookup failed', {
            userId: token.id,
            error: error instanceof Error ? error.message : String(error),
          })
          return token
        }
        // Fail closed (Codex review): a token with a missing/non-number
        // sessionVersion is NOT silently healed to the current version before
        // validation — that would let a token bypass a sessionVersion bump (the
        // mechanism behind "log out all other sessions" / post-password-change
        // invalidation). Such a token falls through to evaluateSessionState and is
        // rejected as a version mismatch. (The old client-controlled `_refreshTotp`
        // catch-up was dead code — no caller sent it — and is removed.)
        if (user && !user.forceLogoutAt && typeof token.sessionAuthTime !== 'number') {
          // Fail closed: a token missing sessionAuthTime (e.g. a legacy JWT minted
          // before the field existed) must NOT become "fresh" without re-auth.
          // Stamp 0 — the session stays valid (no forceLogoutAt) but reads as stale,
          // so any fresh-gated action requires step-up (Codex review).
          token.sessionAuthTime = 0
        }
        const decision = evaluateSessionState({
          sessionVersion: token.sessionVersion,
          sessionAuthTime: token.sessionAuthTime,
        }, user)
        if (!user) {
          token.sessionInvalidReason = 'missing-user'
          return token
        }
        if (!decision.valid) {
          token.sessionInvalidReason = decision.reason
          return token
        }

        // Reached only after the current user record validates this token.
        token.sessionInvalidReason = null
        // Step-up granted: force-logout + version checks have now passed using the
        // PRIOR auth time, so it's safe to refresh freshness in place. Doing it here
        // (not in the update branch) prevents a pre-force-logout token from
        // refreshing past the forceLogoutAt boundary (Codex review).
        if (stepUpVerified) token.sessionAuthTime = nowSeconds()
        // Identity fields such as name/email/role remain the values minted into the token.
        // Security-sensitive changes bump sessionVersion and force a fresh sign-in.
        token.totpEnabled = user.totpEnabled
        token.sessionVersion = user.sessionVersion
        if (!user.totpEnabled) token.totpVerified = false
      }
      return token
    },
    session({ session, token }) {
      if (token) {
        session.user.id = token.id as string
        session.user.role = token.role as string
        session.user.supplierId = token.supplierId as string | null
        session.user.totpEnabled = token.totpEnabled as boolean
        session.user.totpVerified = token.totpVerified as boolean
        session.user.pictureUrl = token.pictureUrl as string | null
        session.user.sessionVersion = token.sessionVersion as number
        session.user.sessionAuthTime = token.sessionAuthTime as number
        session.user.sessionInvalidReason = isSessionInvalidReason(token.sessionInvalidReason)
          ? token.sessionInvalidReason
          : null
      }
      return session
    },
  },
  providers: [
    Credentials({
      id: 'credentials',
      async authorize(credentials, request) {
        const parsed = loginSchema.safeParse(credentials)
        if (!parsed.success) return null

        const clientIp = getClientIp(request.headers) ?? 'unknown'
        if (isTurnstileEnabled()) {
          const turnstileToken = typeof credentials?.turnstileToken === 'string'
            ? credentials.turnstileToken
            : null
          const turnstileVerified = await verifyTurnstileToken(turnstileToken, request.headers)
          if (!turnstileVerified) {
            await recordSignInFailure({ method: 'password', reason: 'human_check_failed', attemptedEmail: parsed.data.email, headers: request.headers })
            return null
          }
        }

        // Per-account cooldown + one in-flight check per account + failed-attempt IP slowdown; none of it
        // refuses a correct password beyond the short cooldown. See lib/auth/login-throttle.ts.
        // A valid signed device cookie for this account (set after a previous successful sign-in) skips the
        // per-account cooldown so an attacker cannot keep the real user locked out.
        const user = await findLoginUser(parsed.data.email)
        const secret = deviceCookieSecret()
        const device = user && secret
          ? verifyDeviceCookie(readCookie(request.headers.get('cookie'), LOGIN_DEVICE_COOKIE_NAME), user.id, secret)
          : null
        const attempt = await beginLoginAttempt({
          email: parsed.data.email,
          clientIp,
          ipIsTrustworthy: isTrustedProxyConfigured(),
          device,
        })
        const audited = { method: 'password' as const, account: user, attemptedEmail: parsed.data.email, headers: request.headers }
        if (!attempt.allowed) {
          await recordSignInFailure({ ...audited, reason: 'throttled' })
          throw new LoginThrottledError(attempt.retryAfterSec)
        }

        let outcome: 'success' | 'failure' = 'failure'
        let inactive = false
        try {
          const passwordHash = user?.passwordHash ?? DUMMY_BCRYPT_HASH
          const passwordMatch = await bcrypt.compare(parsed.data.password, passwordHash)
          if (user && user.active && passwordMatch) outcome = 'success'
          inactive = !!user && !user.active && passwordMatch
        } finally {
          await attempt.finish(outcome)
        }
        if (outcome !== 'success' || !user) {
          await recordSignInFailure({ ...audited, reason: inactive ? 'account_inactive' : 'bad_credentials' })
          return null
        }
        // With 2FA on, the sign-in completes (and lastLoginAt moves) only when the code is verified.
        if (user.totpEnabled) await recordPasswordAccepted({ account: user, headers: request.headers })
        else await recordSignInSuccess({ account: user, method: 'password', headers: request.headers })

        if (secret) {
          try {
            ;(await cookies()).set(LOGIN_DEVICE_COOKIE_NAME, signDeviceCookie(user.id, secret), {
              httpOnly: true,
              secure: true,
              sameSite: 'lax',
              path: '/',
              maxAge: LOGIN_DEVICE_COOKIE_MAX_AGE_SEC,
            })
          } catch {
            // No request cookie store in this context: the sign-in still succeeds, just without a device cookie.
          }
        }

        return {
          id: user.id,
          email: user.email,
          name: user.name,
          role: user.role,
          supplierId: user.supplierId,
          pictureUrl: user.pictureUrl,
          totpEnabled: user.totpEnabled,
          totpVerified: false,
          sessionVersion: user.sessionVersion,
          sessionAuthTime: nowSeconds(),
        }
      },
    }),
    Credentials({
      id: 'passkey',
      credentials: {
        userId: { type: 'text' },
        authToken: { type: 'text' },
      },
      async authorize(credentials, request) {
        const userId = credentials?.userId as string | undefined
        const authToken = credentials?.authToken as string | undefined
        if (!userId || !authToken) return null

        // Verify the one-time auth token from verifyPasskeyAuthentication.
        // This binds the signIn call to a successful WebAuthn verification,
        // preventing direct signIn('passkey', { userId }) without verification.
        const verifiedUserId = await consumeAuthToken(`passkey_auth:${authToken}`)
        if (!verifiedUserId || verifiedUserId !== userId) {
          // The claimed user id is the caller's word only, so it is not recorded as the account.
          await recordSignInFailure({ method: 'passkey', reason: 'bad_passkey', headers: request.headers })
          return null
        }

        const user = await db.user.findUnique({
          where: { id: userId },
          select: {
            id: true,
            email: true,
            name: true,
            role: true,
            supplierId: true,
            pictureUrl: true,
            totpEnabled: true,
            active: true,
            sessionVersion: true,
          },
        })

        if (!user || !user.active) {
          await recordSignInFailure({ method: 'passkey', reason: 'account_inactive', account: user, headers: request.headers })
          return null
        }

        await recordSignInSuccess({ account: user, method: 'passkey', headers: request.headers })

        return {
          id: user.id,
          email: user.email,
          name: user.name,
          role: user.role,
          supplierId: user.supplierId,
          pictureUrl: user.pictureUrl,
          totpEnabled: user.totpEnabled,
          // Passkey counts as strong auth — skip TOTP
          totpVerified: true,
          sessionVersion: user.sessionVersion,
          sessionAuthTime: nowSeconds(),
        }
      },
    }),
  ],
}
