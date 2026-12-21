/**
 * ASKING THE STOREFRONT TO ERASE A PERSON, through WordPress's own personal-data erasure request system.
 *
 * WHY. Erasure has ONE path. When an operator clicks Anonymise on a contact that has a WooCommerce account or orders, IMS asks the shop (the
 * o3d-privacy plugin's `erasure-api` module: POST /wp-json/o3d-privacy/v1/erasure-requests) to run a normal erasure request. WooCommerce's
 * erasers, the plugin's cross-system erasure (warehouse, helpdesk, carrier portal) and IMS's own storefront-anonymisation detection then act exactly
 * as for a customer-initiated request. IMS makes NO separate call to any of those systems.
 *
 * AUTH. A WordPress application password of a user who passes `erase_others_personal_data` AND `delete_users` (an Administrator-equivalent user) (settings `wc_erasure_api_user`,
 * `wc_erasure_api_password`, the password encrypted at rest). The WooCommerce consumer key does not authenticate plugin routes.
 *
 * SAFETY. Off unless `wc_erasure_request_enabled` is 'true'. A write to the shop, so it asks the producer seam first (operation
 * `erasure-request`) and goes through the egress barrier and the outbound-write hold: on stage, or while the hold stands, nothing is sent and the
 * outcome is `held`. The endpoint is idempotent (an open request is reused, a completed one is replayed), so every non-success outcome is safe to retry.
 * BINDING. The application password is bound to the storefront it was entered for: saving it records the shop address (`wc_erasure_api_password_url`, written by saveWcSyncSettings
 * only), and a send is refused unless that equals the shop address now. A password entered for one shop therefore never authorises an erasure at another (the shop address changed, or
 * the settings were copied), and a password saved before the binding existed is refused until it is entered again.
 * The email is sent in the body only; it is never logged, never in an outcome and never in an error.
 */

import { getSettingValues } from '@/lib/settings-store'
import { connectorFetch } from '@/lib/security/connector-fetch'
import { isOutboundWriteHeldError } from '@/lib/security/outbound-write-grant'
import { validateWooCommerceBaseUrl } from './url-safety'
import { wooEgressHold } from './producer-egress'

export const WC_ERASURE_ENABLED_KEY = 'wc_erasure_request_enabled'
export const WC_ERASURE_USER_KEY = 'wc_erasure_api_user'
export const WC_ERASURE_PASSWORD_KEY = 'wc_erasure_api_password'
/** The shop address (normalised) the stored application password was entered for. Written only with the password, by saveWcSyncSettings. */
export const WC_ERASURE_PASSWORD_URL_KEY = 'wc_erasure_api_password_url'
export const WC_ERASURE_PATH = '/wp-json/o3d-privacy/v1/erasure-requests'
/** The plugin spends at most 45 s erasing; allow a little more. */
export const WC_ERASURE_TIMEOUT_MS = 60_000

export type WooErasureOutcome =
  /** `retained`: the storefront's erasers that reported items KEPT (for example order data under WooCommerce's own retention setting): completed, but not everything is gone. */
  | { status: 'completed'; requestId: number; replayed: boolean; retained: string[] }
  /** The shop did not finish inside its time budget (HTTP 202). Retry continues. */
  | { status: 'incomplete'; requestId: number | null }
  /** A producer hold or the outbound-write hold refused: nothing was sent. */
  | { status: 'held'; notice: string }
  | { status: 'not_configured'; error: string }
  /** The shop answered with a failure (including an eraser that failed: HTTP 500 status "failed") or could not be reached. */
  | { status: 'failed'; error: string; requestId: number | null; httpStatus?: number }

/** Names of the erasers that kept something. Names only: messages can carry order numbers and stay in the shop. */
function retainedEraserNames(erasers: unknown): string[] {
  if (!Array.isArray(erasers)) return []
  return erasers
    .filter((e): e is { name?: unknown; id?: unknown; items_retained?: unknown } => !!e && typeof e === 'object' && (e as { items_retained?: unknown }).items_retained === true)
    .map((e) => String(typeof e.name === 'string' && e.name ? e.name : e.id ?? 'eraser').slice(0, 80))
}

export async function isWooErasureRequestEnabled(): Promise<boolean> {
  const map = await getSettingValues([WC_ERASURE_ENABLED_KEY])
  return map.get(WC_ERASURE_ENABLED_KEY) === 'true'
}

function asRequestId(v: unknown): number | null {
  return typeof v === 'number' && Number.isInteger(v) && v > 0 ? v : null
}

/** The caller has already asked the producer seam (wooErasureRequestShadow, in storefront-erasure.ts); this is the egress barrier and the call. */
export async function requestWooErasure(email: string): Promise<WooErasureOutcome> {
  const map = await getSettingValues(['wc_url', WC_ERASURE_USER_KEY, WC_ERASURE_PASSWORD_KEY, WC_ERASURE_PASSWORD_URL_KEY])
  const url = map.get('wc_url') ?? ''
  const user = map.get(WC_ERASURE_USER_KEY) ?? ''
  const password = map.get(WC_ERASURE_PASSWORD_KEY) ?? ''
  if (!url || !user || !password) return { status: 'not_configured', error: 'The storefront erasure request is switched on but its WordPress user and application password are not set (Sync > WooCommerce).' }
  const validated = validateWooCommerceBaseUrl(url)
  if (!validated.ok) return { status: 'not_configured', error: validated.error }
  // The password must belong to THIS storefront. An old password with no binding is refused (safe side) until it is entered again.
  const boundTo = (map.get(WC_ERASURE_PASSWORD_URL_KEY) ?? '').trim()
  if (!boundTo) return { status: 'not_configured', error: 'The storefront erasure password is not tied to a storefront (it was saved before that check existed). Enter the application password again and save (Sync > WooCommerce > Storefront erasure request). Nothing was sent.' }
  // normalizedUrl already folds scheme and host to lower case (URL parsing) and drops a trailing slash; the path is case-sensitive, so no further lower-casing.
  const boundValidated = validateWooCommerceBaseUrl(boundTo)
  if (!boundValidated.ok || boundValidated.normalizedUrl !== validated.normalizedUrl) {
    return { status: 'not_configured', error: 'The storefront erasure password was entered for a different storefront than the one IMS is connected to now. Enter the application password of this storefront again and save (Sync > WooCommerce > Storefront erasure request). Nothing was sent.' }
  }

  const hold = wooEgressHold()
  if (hold.held) return { status: 'held', notice: hold.notice }

  let res: Response
  try {
    res = await connectorFetch(validated.normalizedUrl + WC_ERASURE_PATH, {
      method: 'POST',
      headers: { Authorization: `Basic ${Buffer.from(`${user}:${password}`).toString('base64')}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ email }),
      signal: AbortSignal.timeout(WC_ERASURE_TIMEOUT_MS),
    }, { connectorName: 'WooCommerce' })
  } catch (e) {
    if (isOutboundWriteHeldError(e)) return { status: 'held', notice: e.message }
    // Fixed text: the error can echo the request.
    return { status: 'failed', error: 'The storefront could not be reached or did not answer in time. Retrying is safe.', requestId: null }
  }

  type Body = { request_id?: unknown; status?: unknown; replayed?: unknown; erasers?: unknown }
  const body: Body | null = await res.json().then((j: unknown) => (j && typeof j === 'object' ? (j as Body) : null), () => null)
  const requestId = asRequestId(body?.request_id)
  if (res.status === 200 && body?.status === 'completed' && requestId !== null) return { status: 'completed', requestId, replayed: body.replayed === true, retained: retainedEraserNames(body.erasers) }
  if (res.status === 202) return { status: 'incomplete', requestId }
  const detail = res.status === 400 ? 'The storefront would not accept this address (it is invalid or WordPress would alter it). This person has to be erased by hand in WP admin (Tools > Erase Personal Data); IMS has not erased them.'
    : res.status === 401 || res.status === 403 ? 'The storefront refused the erasure user (check the application password and that its role can erase personal data).'
    : res.status === 404 ? 'The storefront has no erasure endpoint: enable the erasure-api module of the o3d-privacy plugin.'
    : res.status === 409 ? 'An erasure for this person is already running on the storefront.'
    : body?.status === 'failed' ? 'A storefront eraser failed; the request was not completed.'
    : 'The storefront answered with an error.'
  return { status: 'failed', error: res.status === 400 ? detail : `${detail} Retrying is safe.`, requestId, httpStatus: res.status }
}
