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
const storage = new AsyncLocalStorage<{ session: AuthSession; scanner: ScannerActor | null }>()

/** What an activity-log entry says about the scanner it came from: `metadata.scanner`. `operator` is false when nobody signed in. */
export type ScannerActor = { deviceId: string; deviceName: string; operator: boolean }

/** `scanner` may be a DeviceContext as it is: only the id, the name and whether there is an operator are kept. */
export function runAsMobilePrincipal<T>(
  session: AuthSession,
  fn: () => Promise<T>,
  scanner?: { deviceId: string; deviceName: string; operator: unknown },
): Promise<T> {
  const actor = scanner ? { deviceId: scanner.deviceId, deviceName: scanner.deviceName, operator: Boolean(scanner.operator) } : null
  return storage.run({ session, scanner: actor }, fn)
}

export function currentMobileSession(): AuthSession | null {
  return storage.getStore()?.session ?? null
}

/**
 * The `data` of an activity-log write with the current scanner added to its metadata. Outside a scanner request it returns
 * `data` itself. Every write reachable from `/api/mobile/v1` goes through it (lib/activity-log.ts does it for its writers).
 * Metadata that is not a plain object is kept under `value`.
 */
export function withScannerActivity<T>(data: T): T {
  // T is unconstrained so that the Prisma `create` argument type flows into the object literal at each call.
  const scanner = storage.getStore()?.scanner
  if (!scanner) return data
  const { metadata } = data as { metadata?: unknown }
  const isObject = typeof metadata === 'object' && metadata !== null && !Array.isArray(metadata)
  const kept = metadata === undefined || metadata === null ? {} : isObject ? metadata : { value: metadata }
  return { ...data, metadata: { ...kept, scanner } }
}
