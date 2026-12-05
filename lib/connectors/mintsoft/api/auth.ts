import { createHash, createHmac, timingSafeEqual } from 'crypto'
import { db } from '@/lib/db'
import {
  getMintsoftSettings,
  resolveMintsoftAuthMode,
  type MintsoftAuthMode,
} from '@/lib/connectors/mintsoft/settings/schema'
import { isMintsoftLoginForbidden, MINTSOFT_POLL_NEEDS_KEY_TEXT } from '@/lib/connectors/mintsoft/api/auth-no-login'
import { withMintsoftAuthLock } from '@/lib/connectors/mintsoft/api/auth-lock'
import { connectorFetch } from '@/lib/security/connector-fetch'
import { assertMintsoftKeyMintingAllowed, mintsoftHopGate, mintsoftProducerHoldEnforced } from '../producer-egress'
import { validateExternalBaseUrl } from '@/lib/security/external-url-safety'
import { getSettingValue, serializeSettingValue } from '@/lib/settings-store'
import { describeUpstreamBody } from '@/lib/observability/upstream-body'

// The cached 24-hour Mintsoft API key lives in the same setting slot that older
// code treated as the credential itself. That keeps one canonical "current API
// key" row in storage while username/password remain the renewable source.
export const MINTSOFT_AUTH_TOKEN_KEY = 'mintsoft_api_key'
export const DEFAULT_MINTSOFT_CONNECTION_LABEL = 'Primary'

const AUTH_TOKEN_TTL_MS = 24 * 60 * 60 * 1000
const AUTH_TOKEN_REFRESH_BUFFER_MS = 15 * 60 * 1000

let mintsoftAuthRefreshInFlight: Promise<string> | null = null


function normalizeSignatureValue(signature: string): string {
  return signature.trim().replace(/^sha256=/i, '')
}

function safeCompareSignature(expected: string, provided: string): boolean {
  const expectedBuffer = createHash('sha256').update(expected, 'utf8').digest()
  const providedBuffer = createHash('sha256').update(provided, 'utf8').digest()
  return timingSafeEqual(expectedBuffer, providedBuffer) && expected === provided
}

export function normalizeMintsoftBaseUrl(value: string): string | null {
  const validated = validateMintsoftBaseUrl(value)
  return validated.ok ? validated.normalizedUrl : null
}

export function validateMintsoftBaseUrl(value: string) {
  return validateExternalBaseUrl(value, {
    connectorName: 'Mintsoft',
    allowMissingProtocol: true,
    allowE2eLocalHttp: true,
  })
}

function buildMintsoftRequestUrl(path: string, baseUrl: string): URL {
  const normalizedBaseUrl = baseUrl.endsWith('/') ? baseUrl : `${baseUrl}/`
  const normalizedPath = path.replace(/^\/+/, '')
  return new URL(normalizedPath, normalizedBaseUrl)
}

function buildMintsoftAuthHeaders(baseUrl: string): HeadersInit {
  const url = buildMintsoftRequestUrl('/', baseUrl)
  const e2eSecret = process.env.E2E_ROUTE_SECRET?.trim()

  return {
    Accept: 'application/json, text/plain;q=0.9',
    'Content-Type': 'application/json',
    ...(e2eSecret && url.pathname.startsWith('/api/e2e/mintsoft')
      ? { 'x-e2e-secret': e2eSecret }
      : {}),
  }
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null
}

function getFirstString(record: Record<string, unknown>, keys: readonly string[]): string | null {
  for (const key of keys) {
    const value = record[key]
    if (typeof value === 'string' && value.trim()) return value.trim()
  }

  return null
}

export function extractMintsoftAuthToken(value: unknown): string | null {
  if (typeof value === 'string' && value.trim()) {
    return value.trim()
  }

  const record = asRecord(value)
  if (!record) return null

  return getFirstString(record, ['apiKey', 'ApiKey', 'key', 'Key', 'token', 'Token', 'accessToken', 'AccessToken'])
}

function getMintsoftAuthExpiry(now = Date.now()): Date {
  return new Date(now + AUTH_TOKEN_TTL_MS)
}

function isMintsoftAuthTokenFresh(token: string | null, expiresAt: Date | null, now = Date.now()): boolean {
  if (!token || !expiresAt) return false
  return expiresAt.getTime() - AUTH_TOKEN_REFRESH_BUFFER_MS > now
}

async function persistMintsoftAuthSession(token: string, expiresAt: Date): Promise<void> {
  const now = new Date()

  await db.$transaction(async (tx) => {
    await tx.setting.upsert({
      where: { key: MINTSOFT_AUTH_TOKEN_KEY },
      create: {
        key: MINTSOFT_AUTH_TOKEN_KEY,
        value: serializeSettingValue(MINTSOFT_AUTH_TOKEN_KEY, token),
      },
      update: {
        value: serializeSettingValue(MINTSOFT_AUTH_TOKEN_KEY, token),
      },
    })

    const existingConnection = await tx.wmsConnection.findFirst({
      where: { connector: 'mintsoft' },
      orderBy: [{ createdAt: 'asc' }],
      select: { id: true },
    })

    if (existingConnection) {
      // Update by id (not by label): a Mintsoft connection can be renamed via the
      // connection-settings form, so a label-keyed write could miss the row if a
      // rename races this refresh and end up inserting a duplicate. Updating by id
      // is immune to that.
      await tx.wmsConnection.update({
        where: { id: existingConnection.id },
        data: { tokenExpiresAt: expiresAt, lastAuthAt: now },
      })
      return
    }

    // No connection yet: upsert on the default-label unique so two concurrent
    // first-time refreshes can't both create the row and trip the (connector,
    // label) unique constraint — the prior bare create was racy.
    await tx.wmsConnection.upsert({
      where: { connector_label: { connector: 'mintsoft', label: DEFAULT_MINTSOFT_CONNECTION_LABEL } },
      create: {
        connector: 'mintsoft',
        label: DEFAULT_MINTSOFT_CONNECTION_LABEL,
        tokenExpiresAt: expiresAt,
        lastAuthAt: now,
      },
      update: {
        tokenExpiresAt: expiresAt,
        lastAuthAt: now,
      },
    })
  })
}

async function requestMintsoftAuthSession(
  baseUrl: string,
  username: string,
  password: string,
  clientId: string,
): Promise<{ token: string; expiresAt: Date }> {
  // The producer hold applies to key minting itself, before anything is built or sent: a new key invalidates the one the other
  // integrations use. Not enforced (the default): no-op, the legacy behaviour byte for byte.
  assertMintsoftKeyMintingAllowed()
  const response = await connectorFetch(buildMintsoftRequestUrl('/api/Auth', baseUrl), {
    method: 'POST',
    headers: buildMintsoftAuthHeaders(baseUrl),
    body: JSON.stringify({
      Username: username,
      Password: password,
    }),
    cache: 'no-store',
  }, {
    connectorName: 'Mintsoft',
    allowE2eLocalHttp: true,
    // Key minting is held like every other Mintsoft write, and is bound to the granted ClientId: the
    // ClientId this installation is configured with must equal the one the grant names.
    outboundWriteContext: { writeScopeId: clientId },
    // While the producer hold is enforced, key minting goes to exactly the origin named: a redirect is an error and its target is never
    // requested (a 302 from POST /api/Auth onto a write-classified GET would otherwise be followed under the login grant). With the
    // hold not enforced the legacy behaviour is unchanged: redirects are followed.
    refuseRedirects: mintsoftProducerHoldEnforced(),
  })

  const bodyText = await response.text()
  const parsedBody = (() => {
    if (!bodyText.trim()) return null

    try {
      return JSON.parse(bodyText) as unknown
    } catch {
      return bodyText
    }
  })()

  if (!response.ok) {
    // Status plus a short scrubbed excerpt, never the whole body: this error can reach the error tracker as free text.
    const excerpt = typeof parsedBody === 'string' ? describeUpstreamBody(parsedBody) : ''
    const details = excerpt ? `: ${excerpt}` : ''
    throw new Error(`Mintsoft auth failed with status ${response.status}${details}`)
  }

  const token = extractMintsoftAuthToken(parsedBody)
  if (!token) {
    throw new Error('Mintsoft auth response did not include an API key')
  }

  return {
    token,
    expiresAt: getMintsoftAuthExpiry(),
  }
}

export async function testMintsoftConnectionSettings(
  baseUrl: string,
  username: string,
  password: string,
): Promise<{ expiresAt: Date }> {
  const configuredClientId = (await getMintsoftApiConfiguration()).clientId ?? ''
  const session = await requestMintsoftAuthSession(baseUrl, username, password, configuredClientId)
  return { expiresAt: session.expiresAt }
}

/**
 * Connection test for FIXED-KEY mode.
 *
 * The credentials test above works by logging in — which mints a new tenant key
 * and invalidates the current one. Running that to "test" a fixed-key
 * connection would therefore break the very key it is testing, plus the other
 * two integrations sharing it. So we instead make a cheap authenticated GET
 * with the fixed key and judge it on the response status (o3d-092).
 */
export async function testMintsoftFixedApiKey(
  baseUrl: string,
  apiKey: string,
): Promise<void> {
  const key = apiKey.trim()
  if (!key) {
    throw new Error('No Mintsoft API key configured to test')
  }

  const normalizedBaseUrl = normalizeMintsoftBaseUrl(baseUrl)
  if (!normalizedBaseUrl) {
    throw new Error('Mintsoft base URL is not valid')
  }

  const response = await connectorFetch(
    buildMintsoftRequestUrl('/api/Warehouse', normalizedBaseUrl),
    {
      method: 'GET',
      headers: { ...buildMintsoftAuthHeaders(normalizedBaseUrl), 'ms-apikey': key },
      cache: 'no-store',
    },
    // A read that may be redirected onto a write path (Mintsoft mutates through GET): judged per hop by the producer hold.
    { connectorName: 'Mintsoft', allowE2eLocalHttp: true, hopGate: mintsoftHopGate },
  )

  if (response.status === 401 || response.status === 403) {
    throw new Error('Mintsoft rejected the API key (HTTP ' + response.status + ')')
  }

  if (!response.ok) {
    const body = describeUpstreamBody(await response.text().catch(() => ''))
    throw new Error(
      `Mintsoft API key test failed with status ${response.status}${body ? `: ${body}` : ''}`,
    )
  }
}

export async function getMintsoftConnectionRecord() {
  return db.wmsConnection.findFirst({
    where: { connector: 'mintsoft' },
    orderBy: [{ createdAt: 'asc' }],
  })
}

export type MintsoftApiConfiguration = {
  baseUrl: string
  authMode: MintsoftAuthMode
  staticApiKey: string
  username: string
  password: string
  webhookSecret: string
  /**
   * The configured ClientId, handed to the outbound-write hold so it can compare it with the granted
   * one. Optional on purpose: absent or blank means "not established", which the hold treats as a
   * refusal for any write, never as permission.
   */
  clientId?: string
  orderLookupConnector: string | null
}

export async function getMintsoftApiConfiguration(): Promise<MintsoftApiConfiguration> {
  const [connection, settings] = await Promise.all([
    getMintsoftConnectionRecord(),
    getMintsoftSettings(),
  ])

  return {
    baseUrl: normalizeMintsoftBaseUrl(connection?.baseUrl ?? '') ?? '',
    // Fails CLOSED on a malformed value. This is on the read path of every
    // sync, so the tempting move is to swallow it and carry on — but "carry on"
    // here means username/password, i.e. a login that rotates the tenant key.
    // A typo cannot be assumed to be absent: mintsoft_auth_mode has an env
    // fallback (MINTSOFT_AUTH_MODE), so an invalid value can arrive without
    // ever passing through the validated settings action.
    authMode: resolveMintsoftAuthMode(settings.mintsoft_auth_mode),
    staticApiKey: settings.mintsoft_static_api_key.trim(),
    username: settings.mintsoft_username.trim(),
    password: settings.mintsoft_password.trim(),
    webhookSecret: settings.mintsoft_webhook_secret.trim(),
    clientId: (settings.mintsoft_client_id ?? '').trim(),
    orderLookupConnector: connection?.orderLookupConnector ?? null,
  }
}

/**
 * True when the connector is configured to use a fixed operator-supplied key.
 * In that mode NOTHING may call /api/Auth: a refresh would mint a new tenant
 * key and break the woocommerce-mintsoft-sync sweep and the shipping-label
 * service, which share the same tenant key (o3d-092).
 */
export async function isMintsoftFixedKeyMode(): Promise<boolean> {
  const config = await getMintsoftApiConfiguration()
  return config.authMode === 'api_key'
}

/**
 * Whether a scheduled poll can authenticate WITHOUT logging in: a fixed key, a fresh stored key, or a stored key
 * with no credentials to renew it. Mirrors getMintsoftAccessToken's branches and has none of its side effects.
 */
export async function getMintsoftPollAuthStatus(): Promise<{ ok: true } | { ok: false; reason: string }> {
  const [connection, config, storedToken] = await Promise.all([
    getMintsoftConnectionRecord(),
    getMintsoftApiConfiguration(),
    getSettingValue(MINTSOFT_AUTH_TOKEN_KEY),
  ])
  if (!config.baseUrl) return { ok: false, reason: 'Mintsoft connection is not configured' }
  if (config.authMode === 'api_key') {
    return config.staticApiKey ? { ok: true } : { ok: false, reason: 'Mintsoft is set to a fixed API key but no key is configured' }
  }
  if (isMintsoftAuthTokenFresh(storedToken, connection?.tokenExpiresAt ?? null)) return { ok: true }
  if (!(config.username && config.password)) {
    return storedToken ? { ok: true } : { ok: false, reason: 'Mintsoft username and password are not configured' }
  }
  return { ok: false, reason: MINTSOFT_POLL_NEEDS_KEY_TEXT }
}

export async function invalidateMintsoftAccessToken(): Promise<void> {
  mintsoftAuthRefreshInFlight = null

  await db.$transaction([
    db.setting.deleteMany({
      where: { key: MINTSOFT_AUTH_TOKEN_KEY },
    }),
    db.wmsConnection.updateMany({
      where: { connector: 'mintsoft' },
      data: {
        tokenExpiresAt: null,
        lastAuthAt: null,
      },
    }),
  ])
}

/**
 * `refusedKey` (with `forceRefresh`) is the key Mintsoft just answered 401 to. It makes the refresh a compare-and-swap on that key:
 *  - a stored key that already differs was renewed by someone else, so it is returned and no login is made (a second login would mint a
 *    second tenant key and invalidate the one just handed out);
 *  - a stored key that equals it is marked stale (its expiry cleared), never deleted, so every other caller refreshes through the one
 *    single-flight login; a refresh that is held or fails leaves the key itself exactly as stored;
 *  - with no credentials to renew with, the dead key is dropped (it is the only way a scheduled poll stops presenting it).
 */
export async function getMintsoftAccessToken(options?: { forceRefresh?: boolean; refusedKey?: string }): Promise<string> {
  const forceRefresh = options?.forceRefresh ?? false
  const refusedKey = forceRefresh ? options?.refusedKey ?? null : null
  const [connection, config, storedToken] = await Promise.all([
    getMintsoftConnectionRecord(),
    getMintsoftApiConfiguration(),
    getSettingValue(MINTSOFT_AUTH_TOKEN_KEY),
  ])

  if (!config.baseUrl) {
    throw new Error('Mintsoft connection is not configured')
  }

  // o3d-092: fixed-key mode short-circuits EVERYTHING below — the freshness
  // check, the forceRefresh override, and the single-flight login. /api/Auth
  // mints a new tenant key and invalidates the old one, so a refresh here
  // would break the woocommerce-mintsoft-sync sweep and the shipping-label
  // service, which share this tenant's key. Note this deliberately ignores
  // `forceRefresh`: the 401 retry path sets it, and honouring it would
  // reintroduce exactly the rotation this mode exists to prevent.
  if (config.authMode === 'api_key') {
    if (!config.staticApiKey) {
      throw new Error(
        'Mintsoft authentication is set to "Fixed API key" but no key is configured. ' +
        'Refusing to fall back to username/password: logging in would regenerate the ' +
        'tenant API key and break the other Mintsoft integrations. Set the key, or ' +
        'switch the connection back to username/password.',
      )
    }
    return config.staticApiKey
  }

  if (!forceRefresh && isMintsoftAuthTokenFresh(storedToken, connection?.tokenExpiresAt ?? null)) {
    return storedToken as string
  }

  if (refusedKey !== null && storedToken && storedToken !== refusedKey) return storedToken

  const hasRenewableCredentials = Boolean(config.username && config.password)
  if (!hasRenewableCredentials) {
    // A forced refresh with nothing to renew with must not hand back the very key that was just refused.
    if (forceRefresh && refusedKey !== null && storedToken === refusedKey) await invalidateMintsoftAccessToken()
    if (storedToken && !forceRefresh) return storedToken
    throw new Error('Mintsoft username and password are not configured')
  }

  // Never a login from a scheduled poll (see withMintsoftNoLogin). Checked before the single-flight login below.
  if (isMintsoftLoginForbidden()) throw new Error(MINTSOFT_POLL_NEEDS_KEY_TEXT)

  const startRefresh = (): Promise<string> => {
    const tracked = withMintsoftAuthLock('credentials-refresh', async ({ assertHeld }) => {
      // Re-read the mode INSIDE the lock, before the request. A transition to
      // fixed-key mode holds this same lease while it tests and commits, so by
      // the time we get here either it has not started (and it will then wait
      // for us) or it has finished (and we see api_key and decline). That is
      // what makes the guarantee hold rather than merely usually hold: the
      // rotation happens at Mintsoft the instant the request lands, so the only
      // real fix is never to send it, not to detect it afterwards.
      const modeNow = await getMintsoftApiConfiguration()
      if (modeNow.authMode === 'api_key') {
        if (!modeNow.staticApiKey) {
          throw new Error(
            'Mintsoft switched to fixed-key authentication but no key is configured.',
          )
        }
        return modeNow.staticApiKey
      }

      // Fence immediately before the irreversible act. Renewal alone is not
      // enough: if the lease lapsed, a mode transition may already be running,
      // and this request would rotate the key out from under it.
      await assertHeld()
      // Inside the lease, for EVERY caller (also another process, where the in-memory single-flight does not apply): a login that finished while
      // this one waited has already replaced the key. Use it instead of logging in again, which would mint a second tenant key and invalidate
      // the one just handed out.
      const [currentKey, currentConnection] = await Promise.all([getSettingValue(MINTSOFT_AUTH_TOKEN_KEY), getMintsoftConnectionRecord()])
      if (currentKey) {
        if (refusedKey !== null) {
          if (currentKey !== refusedKey) return currentKey
        } else if (currentKey !== storedToken || (!forceRefresh && isMintsoftAuthTokenFresh(currentKey, currentConnection?.tokenExpiresAt ?? null))) {
          return currentKey
        }
        // The refused key is still the stored key: mark it stale (expiry cleared; the key itself stays), under the same lease the login's persist
        // takes, so this can never land after another caller's new key and clear ITS expiry. A held or failed login leaves the key as stored.
        if (refusedKey !== null) await db.wmsConnection.updateMany({ where: { connector: 'mintsoft' }, data: { tokenExpiresAt: null } })
      }
      const session = await requestMintsoftAuthSession(modeNow.baseUrl, modeNow.username, modeNow.password, modeNow.clientId ?? '')
      await persistMintsoftAuthSession(session.token, session.expiresAt)
      return session.token
    })
    mintsoftAuthRefreshInFlight = tracked
    // Clear the slot once the refresh settles — resolve OR reject — comparing
    // against the exact promise stored so it always nulls out (the earlier
    // `.finally()` compared against a different, pre-`.finally` promise, so it
    // never matched and a failed refresh leaked). `then(clear, clear)` fulfils on
    // both paths, so the discarded continuation can't surface an unhandled rejection.
    const clearSlot = () => {
      if (mintsoftAuthRefreshInFlight === tracked) {
        mintsoftAuthRefreshInFlight = null
      }
    }
    void tracked.then(clearSlot, clearSlot)
    return tracked
  }

  let result = await (mintsoftAuthRefreshInFlight ?? startRefresh())
  // A forced refresh that was told which key was refused must not settle for a refresh that handed that same key back (an earlier caller's
  // compare-and-swap against an older refused key): it runs one login of its own.
  if (refusedKey !== null && result === refusedKey) {
    result = await (mintsoftAuthRefreshInFlight ?? startRefresh())
  }
  return result
}

/**
 * WHETHER THIS CONNECTION IS SET UP — and the one predicate the WMS boundary now answers with
 * (o3d-pow3 / PR #680 (WMS connector removal) round 12, Codex HIGH 3).
 *
 * EVERY TOKEN THIS READS IS TRIMMED, because a whitespace-only token is not a credential. Round 10
 * made this predicate AUTHORITATIVE for the `configured` flag on the onboarding wizard and the
 * /sync panel (`isWmsConnectorConfigured` → `MintsoftConnector.isConfigured()` → here), and it
 * replaced `mintsoftHasAuthMaterial`, which trimmed. `getMintsoftApiConfiguration` trims the four
 * settings-backed values, but the CACHED key was read raw straight from `getSettingValue`: a
 * whitespace-only `mintsoft_api_key` row therefore ticked the onboarding step and painted /sync
 * "Configured" while every request built `Authorization: ' '` and failed. Nothing downstream can
 * recover from that, because the screens that say it is fine are the screens an operator would use
 * to fix it.
 *
 * WHY THE baseUrl ANSWER IS THE NARROW ONE, DELIBERATELY (the second divergence on o3d-pow3).
 * `config.baseUrl` is `normalizeMintsoftBaseUrl(stored) ?? ''`, so an UNPARSEABLE stored base URL
 * reads as absent here, where the predicate this replaced accepted any non-empty string. The narrow
 * answer is the correct one and it is kept: `getMintsoftApiConfiguration().baseUrl` is the ONLY
 * base URL any Mintsoft request is ever built from, so a value that fails
 * `validateExternalBaseUrl` is a connection that cannot make a single call. Reporting it
 * "configured" describes a connection that does not exist — the same lie as the whitespace key, and
 * it removes the same remedy, since "set up" is what stops an operator re-entering the endpoint.
 * The two divergences therefore resolve the same way: this predicate is true only of a connection
 * something could actually be sent over.
 */
export async function isMintsoftConfigured(): Promise<boolean> {
  const [config, cachedApiKey] = await Promise.all([
    getMintsoftApiConfiguration(),
    getSettingValue(MINTSOFT_AUTH_TOKEN_KEY),
  ])

  if (!config.baseUrl) return false

  // In fixed-key mode the fixed key is the ONLY thing that counts. Falling
  // back to username/password or to a stale cached token here would report
  // "configured" for a connection that is about to throw on every call — and
  // worse, would imply the credentials are still load-bearing when the whole
  // point is that they are not.
  if (config.authMode === 'api_key') {
    return Boolean(config.staticApiKey)
  }

  return Boolean((config.username && config.password) || cachedApiKey?.trim())
}

/**
 * Drop the cached rotating token when switching INTO fixed-key mode.
 *
 * Without this the settings panel keeps showing a token (and an expiry) that
 * nothing uses, and a later switch back to credentials mode could hand out a
 * long-dead key from the cache before its freshness check catches up. The
 * operator's fixed key lives in a separate setting, so nothing is lost.
 */
export async function clearCachedMintsoftTokenForFixedKeyMode(
  mode: MintsoftAuthMode,
): Promise<void> {
  if (mode !== 'api_key') return
  await invalidateMintsoftAccessToken()
}

/**
 * Run an auth-mode transition (test + persist) under the same lease the
 * credentials refresh takes, so the two can never overlap.
 *
 * Entering here waits for any in-flight `/api/Auth` call to finish; while we
 * hold it, a refresh that wants to start blocks, and when it finally runs it
 * re-reads the mode and declines. Without this the switch could verify a fixed
 * key that an already-airborne login was about to invalidate.
 */
export async function withMintsoftAuthModeTransition<T>(
  fn: (ctx: { assertHeld: () => Promise<void> }) => Promise<T>,
): Promise<T> {
  return withMintsoftAuthLock('auth-mode-transition', fn)
}

export function verifyMintsoftWebhookSignature(
  rawBody: string,
  signatureHeader: string | null,
  secret: string,
  options?: { timestamp?: string | null },
): boolean {
  const normalizedProvided = signatureHeader ? normalizeSignatureValue(signatureHeader) : ''
  const normalizedSecret = secret.trim()
  const timestamp = options?.timestamp?.trim()

  if (!normalizedProvided || !normalizedSecret || !timestamp) return false

  const signedPayload = `${timestamp}.${rawBody}`
  const expectedHex = createHmac('sha256', normalizedSecret).update(signedPayload, 'utf8').digest('hex')
  const expectedBase64 = createHmac('sha256', normalizedSecret).update(signedPayload, 'utf8').digest('base64')

  return safeCompareSignature(expectedHex, normalizedProvided)
    || safeCompareSignature(expectedBase64, normalizedProvided)
}
