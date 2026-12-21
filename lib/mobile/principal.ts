import { AsyncLocalStorage } from 'node:async_hooks'
import type { AuthSession } from '@/lib/auth/session-gates'

/**
 * The scanner's identity for the duration of one `/api/mobile/v1` request.
 *
 * `requireAuth`, `getSession` and the activity log read it before they look at the cookie session, so every server action a
 * mobile handler calls checks permissions against the device's session without a second implementation of those checks.
 * It is ambient (AsyncLocalStorage) so two concurrent requests from different devices never see each other's session, and it
 * is null outside a mobile handler, so a cookie session is never shadowed.
 *
 * This module must stay free of imports other than types: `lib/auth/server.ts` and `lib/activity-log.ts` import it.
 */
const storage = new AsyncLocalStorage<AuthSession>()

export function runAsMobilePrincipal<T>(session: AuthSession, fn: () => Promise<T>): Promise<T> {
  return storage.run(session, fn)
}

export function currentMobileSession(): AuthSession | null {
  return storage.getStore() ?? null
}
