/**
 * The two Google calls push needs: an OAuth access token for the service account, and FCM HTTP v1 `messages:send`. No Google
 * SDK. SERVER ONLY. Nothing here returns or logs the key, the access token, a device token or Google's message text: a
 * failure is reported as a status and Google's own upper-case code.
 */
import { createHash } from 'node:crypto'
import { importPKCS8, SignJWT } from 'jose'
import { connectorFetch } from '@/lib/security/connector-fetch'
import type { ServiceAccount } from '@/lib/mobile/push/service-account'

export const GOOGLE_TOKEN_URL = 'https://oauth2.googleapis.com/token'
export const FCM_BASE_URL = 'https://fcm.googleapis.com/v1/projects'
const FCM_SCOPE = 'https://www.googleapis.com/auth/firebase.messaging'
const REQUEST_TIMEOUT_MS = 10_000
const TOKEN_MARGIN_MS = 60_000

export type PushSendResult =
  | { kind: 'sent' }
  /** Google no longer knows the device token. */
  | { kind: 'unregistered'; code: string }
  /** This message will never be accepted. */
  | { kind: 'rejected'; code: string }
  /** Try again later. */
  | { kind: 'retry'; code: string; retryAfterMs: number | null; rateLimited: boolean }
  /** The sending key or project is refused: nothing will be sent until somebody fixes it. */
  | { kind: 'config'; code: string }

let cached: { fingerprint: string; accessToken: string; expiresAt: number } | null = null

export function resetAccessTokenCache(): void {
  cached = null
}

async function post(url: string, headers: Record<string, string>, body: string): Promise<Response> {
  return connectorFetch(url, { method: 'POST', headers, body, signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) }, {
    connectorName: 'Firebase Cloud Messaging',
    refuseRedirects: true,
  })
}

function upperCode(value: unknown): string {
  return typeof value === 'string' && /^[A-Za-z_]{1,60}$/.test(value) ? value.toUpperCase() : ''
}

function retryAfterMs(response: Response, now: number): number | null {
  const value = response.headers.get('retry-after')?.trim()
  if (!value) return null
  if (/^\d+$/.test(value)) return Number(value) * 1000
  const at = Date.parse(value)
  return Number.isFinite(at) ? Math.max(0, at - now) : null
}

const retry = (code: string, response?: Response): PushSendResult => ({
  kind: 'retry', code, retryAfterMs: response ? retryAfterMs(response, Date.now()) : null, rateLimited: response?.status === 429,
})

async function accessToken(account: ServiceAccount): Promise<{ ok: true; token: string } | { ok: false; result: PushSendResult }> {
  const fingerprint = createHash('sha256').update(`${account.clientEmail}\n${account.privateKey}`).digest('hex')
  if (cached && cached.fingerprint === fingerprint && cached.expiresAt > Date.now()) return { ok: true, token: cached.accessToken }
  let response: Response
  try {
    const assertion = await new SignJWT({ scope: FCM_SCOPE })
      .setProtectedHeader({ alg: 'RS256', typ: 'JWT', ...(account.privateKeyId ? { kid: account.privateKeyId } : {}) })
      .setIssuer(account.clientEmail)
      .setAudience(GOOGLE_TOKEN_URL)
      .setIssuedAt()
      .setExpirationTime('1h')
      .sign(await importPKCS8(account.privateKey, 'RS256'))
    response = await post(
      GOOGLE_TOKEN_URL,
      { 'Content-Type': 'application/x-www-form-urlencoded' },
      new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion }).toString(),
    )
  } catch {
    return { ok: false, result: retry('NETWORK') }
  }
  const body = await response.json().catch(() => null) as { access_token?: unknown; expires_in?: unknown; error?: unknown } | null
  if (!response.ok) {
    const code = `${response.status} ${upperCode(body?.error)}`.trim()
    return { ok: false, result: response.status === 429 || response.status >= 500 ? retry(code, response) : { kind: 'config', code } }
  }
  if (typeof body?.access_token !== 'string') return { ok: false, result: retry('BAD_TOKEN_REPLY') }
  const lifetime = typeof body.expires_in === 'number' ? body.expires_in * 1000 : 0
  cached = { fingerprint, accessToken: body.access_token, expiresAt: Date.now() + lifetime - TOKEN_MARGIN_MS }
  return { ok: true, token: body.access_token }
}

export async function sendPushMessage(
  account: ServiceAccount,
  deviceToken: string,
  data: Record<string, string>,
  ttlSeconds: number,
): Promise<PushSendResult> {
  const auth = await accessToken(account)
  if (!auth.ok) return auth.result
  let response: Response
  try {
    response = await post(
      `${FCM_BASE_URL}/${account.projectId}/messages:send`,
      { 'Content-Type': 'application/json', Authorization: `Bearer ${auth.token}` },
      // Data only, so the app decides about quiet hours, the channel and what a tap opens.
      JSON.stringify({ message: { token: deviceToken, data, android: { priority: 'HIGH', ttl: `${Math.max(0, Math.floor(ttlSeconds))}s` } } }),
    )
  } catch {
    return retry('NETWORK')
  }
  if (response.ok) return { kind: 'sent' }
  const body = await response.json().catch(() => null) as { error?: { status?: unknown; details?: unknown } } | null
  const details = Array.isArray(body?.error?.details) ? (body.error.details as Array<{ errorCode?: unknown }>) : []
  const errorCode = details.map((detail) => upperCode(detail?.errorCode)).find(Boolean) ?? ''
  const code = `${response.status} ${errorCode || upperCode(body?.error?.status)}`.trim()
  if (errorCode === 'UNREGISTERED') return { kind: 'unregistered', code }
  if (response.status === 401 || response.status === 403) {
    resetAccessTokenCache()
    return { kind: 'config', code }
  }
  if (response.status === 429 || response.status >= 500) return retry(code, response)
  if (response.status >= 400) return { kind: 'rejected', code }
  return retry(code)
}
