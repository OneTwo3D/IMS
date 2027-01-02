'use server'

import { applyStockBaseline } from '@/lib/connectors/woocommerce/sync/stock-baseline'
import { WC_STOCK_BASELINE_KEY, trustedStockBaselineMs } from '@/lib/connectors/woocommerce/sync/stock-held-orders'
import { refuseGuardedSettingWithoutAttestation, type AttestationDb } from '@/lib/domain/writer-attestation/store'
import { resolveWritableTaxRateId } from '@/lib/tax/writable-tax-rate'
import { lockStorefrontMappingWrites, repointStorefrontTaxMapping } from '@/lib/tax/storefront-mapping-write'
import { revalidatePath } from 'next/cache'
import { db } from '@/lib/db'
import { logActivity, logActivityInTransaction } from '@/lib/activity-log'
import { freshAuthFailureResult, requireFreshAdmin, requireFreshPermission, requirePermission } from '@/lib/auth/server'
import { decryptSettingValue } from '@/lib/security/encrypted-settings'
import { isMaskedSecret, shouldFreshGateSecretWrite } from '@/lib/security/secret-mask'
import { isAdmin } from '@/lib/permissions'
import {
  getActiveSettingEnvOverrides,
  getSettingValue,
  getSettingValues,
  maskSettingSecret,
  SENSITIVE_SETTING_KEYS,
  serializeSettingValue,
} from '@/lib/settings-store'
import { validateWooCommerceBaseUrl } from '@/lib/connectors/woocommerce/url-safety'
import { WC_ERASURE_PASSWORD_URL_KEY } from '@/lib/connectors/woocommerce/erasure-request'
import { wcFetch } from '@/lib/connectors/woocommerce/api'
import { getBaseCurrencyCode } from '@/lib/base-currency'
import { getPublicAppUrl } from '@/lib/public-app-url'
import {
  WC_SYNC_ADVISORY_LOCK_KEY,
  WC_SETTINGS_VERSION_KEY,
} from '@/lib/connectors/woocommerce/sync-lock'
import {
  getIntegrationConnectionTestState,
  recordIntegrationConnectionTest,
  type IntegrationConnectionTestState,
} from '@/lib/integration-connection-test-gate'
import {
  buildWooCommerceConnectionFingerprint,
  evaluateWooCommerceEnableConnectionGate,
} from '@/lib/connectors/woocommerce/connection-test-gate'
import { normaliseStoreIdentity } from '@/lib/connectors/woocommerce/tax-rate-plan'
import type { Prisma } from '@/app/generated/prisma/client'
import { normaliseExcludedSku, WC_PRODUCT_PULL_EXCLUDED_SKUS_KEY, parseWcProductPullExcludedSkus, validateWcProductPullExcludedSkus } from '@/lib/connectors/woocommerce/sync/product-pull-exclusions'
import { normaliseWcOrderStatus } from '@/lib/connectors/woocommerce/order-status-filter'
import { WC_WEBHOOK_SECRET_GRACE_HOURS, WC_WEBHOOK_SECRET_PREVIOUS_KEY, WC_WEBHOOK_SECRET_PREVIOUS_UNTIL_KEY } from '@/lib/connectors/woocommerce/sync/webhook-verify'
import {
  UNRESOLVED_WC_ORDER_ROW_DESCRIPTIONS,
  isUnresolvedWcOrderRowFamily,
  unresolvedWcOrderRowWhere,
} from '@/lib/domain/sales/wc-sync-row-families'

// Ordinary sync operations require the `sync` permission (ADMIN and MANAGER). Anything that writes,
// replaces, tests or revokes the connection itself (store URL, consumer key and secret, webhook
// secret, erasure application password) uses the shared ADMIN-only `requireFreshAdmin`. Never give a
// local helper the name of a shared guard (tests/security/shared-guard-name-shadowing.test.ts).
async function requireSyncPermission() {
  return requirePermission('sync')
}

async function requireFreshSyncPermission() {
  return requireFreshPermission('sync')
}

// ---------------------------------------------------------------------------
// Sync settings
// ---------------------------------------------------------------------------

export type WcSyncSettings = {
  wc_sync_enabled: string
  wc_sync_order_statuses: string
  wc_sync_product_enabled: string
  wc_sync_product_direction: string
  /** SKUs the WooCommerce product pull never creates in IMS: one per line (a JSON array is also accepted). Existing products are still updated. */
  wc_product_pull_excluded_skus: string
  wc_stock_sync_enabled: string
  /** When IMS on-hand was counted/opened for this store (ISO instant, '' = not set). Stored with the connection generation; see stock-held-orders.ts BASELINE-COVERED COMPLETED ORDERS. */
  /** Read-only here: changed only by saveWcStockBaseline. */
  wc_stock_baseline_at: string
  wc_cogs_sync_enabled: string
  /** o3d-taro: push the estimated back-in-stock date (`_oti_eta_date` product meta) with the stock push. Default 'false'. */
  wc_back_in_stock_date_enabled: string
  wc_back_in_stock_date_buffer_days: string
  /** o3d-mu0a: GTIN/MPN identifier split for the storefront and warehouse product writes. Default 'false'. */
  product_identifier_split_enabled: string
  /** Read-only report of WooCommerce orders that no longer match the IMS order (Sync > Exceptions). Default 'false'. Changes nothing when off. */
  wc_order_divergence_detection_enabled: string
  wc_order_amendment_write_enabled: string
  /** An UNPAID order edited in WooCommerce before picking is rewritten in IMS to exactly WooCommerce's lines and totals. Default 'false'. */
  wc_order_amendment_unpaid_rewrite_enabled: string
  /** Courier -> AST provider slug on the tracking IMS writes to WooCommerce. Default 'false'. */
  wc_ast_provider_mapping_enabled: string
  // The webhook secret itself is never sent to the client (masked to ''); the
  // UI only needs to know whether one is configured.
  wc_webhook_secret: string
  wc_webhook_secret_set: string
  wc_webhook_last_received_at: string
  wc_order_webhook_last_received_at: string
  wc_product_webhook_last_received_at: string
  last_wc_order_sync_at: string
  last_wc_order_reconcile_at: string
  last_wc_product_sync_at: string
  last_wc_product_reconcile_at: string
  last_wc_stock_sync_at: string
  wc_initial_import_completed: string
  wc_fx_push_enabled: string
  last_wc_fx_push_at: string
  /** Anonymise asks the storefront to run its own erasure request first (lib/domain/erasure/storefront-erasure.ts). Default 'false'. */
  wc_erasure_request_enabled: string
  /** WordPress user (role with erase_others_personal_data) and its application password. The password is never sent to the client (masked to ''). */
  wc_erasure_api_user: string
  wc_erasure_api_password: string
  wc_erasure_api_password_set: string
  envOverrides: Record<string, string>
}

/**
 * o3d-potv: `wc_sync_interval_minutes` USED TO BE HERE, and nothing ever read it.
 *
 * It was typed, defaulted to '5', saved by `saveWcSyncSettings` and rendered as an editable
 * "Polling interval (minutes)" input — while the cadence that actually decides when
 * WooCommerce is polled is the `wc-reconcile` cron schedule (lib/cron-jobs/woocommerce.ts,
 * `0 * * * *` by default), stored as `cron_wc_reconcile_schedule` and edited in
 * Settings -> System -> Scheduler. An operator who set five minutes after a webhook outage
 * got a daily 04:00 sweep and was told nothing.
 *
 * It is REMOVED rather than wired up. The cron registry genuinely owns this fact — schedule,
 * enable flag and crontab sync all hang off it — so a second minutes field would be a second
 * writer of one value with no defined precedence, and the job it would have to drive polls
 * orders, releases held sales invoices, polls products and reconciles stock, none of which an
 * "order polling interval" can express. Dropping the key from this list is also what makes a
 * stale client's posted value a no-op rather than a silently stored one.
 */
const SYNC_SETTING_KEYS = [
  'wc_sync_enabled', 'wc_sync_order_statuses',
  'wc_sync_product_enabled', 'wc_sync_product_direction', WC_PRODUCT_PULL_EXCLUDED_SKUS_KEY, 'wc_stock_sync_enabled', WC_STOCK_BASELINE_KEY, 'wc_cogs_sync_enabled', 'wc_back_in_stock_date_enabled', 'wc_back_in_stock_date_buffer_days',
  'product_identifier_split_enabled', 'wc_order_divergence_detection_enabled', 'wc_order_amendment_write_enabled', 'wc_order_amendment_unpaid_rewrite_enabled', 'wc_ast_provider_mapping_enabled',
  'wc_webhook_secret', 'wc_webhook_last_received_at', 'wc_order_webhook_last_received_at', 'wc_product_webhook_last_received_at',
  'wc_order_webhook_last_processed_at', 'wc_product_webhook_last_processed_at',
  'last_wc_order_sync_at', 'last_wc_order_reconcile_at', 'last_wc_product_sync_at', 'last_wc_product_reconcile_at', 'last_wc_stock_sync_at',
  'wc_initial_import_completed',
  'wc_fx_push_enabled', 'last_wc_fx_push_at',
  'wc_erasure_request_enabled', 'wc_erasure_api_user', 'wc_erasure_api_password',
]

// Machine-managed sync state — written by the import / sync / webhook jobs, never
// by the settings form. Excluded from saveSyncSettings so a settings save can't
// silently wipe the initial-import-completed flag or the sync cursors (which would
// turn live order sync back off).
const MACHINE_MANAGED_SYNC_KEYS = new Set<string>([
  'wc_initial_import_completed',
  'wc_webhook_last_received_at',
  'wc_order_webhook_last_received_at',
  'wc_product_webhook_last_received_at',
  'wc_order_webhook_last_processed_at',
  'wc_product_webhook_last_processed_at',
  'last_wc_order_sync_at',
  'last_wc_order_reconcile_at',
  'last_wc_product_sync_at',
  'last_wc_product_reconcile_at',
  'last_wc_stock_sync_at',
  'last_wc_fx_push_at',
])

const SYNC_DEFAULTS: WcSyncSettings = {
  wc_sync_enabled: 'false',
  wc_sync_order_statuses: '["processing"]',
  wc_sync_product_enabled: 'false',
  wc_sync_product_direction: 'from_wc',
  wc_product_pull_excluded_skus: '',
  wc_stock_sync_enabled: 'false',
  wc_stock_baseline_at: '',
  wc_cogs_sync_enabled: 'false',
  wc_back_in_stock_date_enabled: 'false',
  wc_back_in_stock_date_buffer_days: '3',
  product_identifier_split_enabled: 'false',
  wc_order_divergence_detection_enabled: 'false',
  wc_order_amendment_write_enabled: 'false',
  wc_order_amendment_unpaid_rewrite_enabled: 'false',
  wc_ast_provider_mapping_enabled: 'false',
  wc_webhook_secret: '',
  wc_webhook_secret_set: 'false',
  wc_webhook_last_received_at: '',
  wc_order_webhook_last_received_at: '',
  wc_product_webhook_last_received_at: '',
  last_wc_order_sync_at: '',
  last_wc_order_reconcile_at: '',
  last_wc_product_sync_at: '',
  last_wc_product_reconcile_at: '',
  last_wc_stock_sync_at: '',
  wc_initial_import_completed: '',
  wc_fx_push_enabled: 'false',
  last_wc_fx_push_at: '',
  wc_erasure_request_enabled: 'false',
  wc_erasure_api_user: '',
  wc_erasure_api_password: '',
  wc_erasure_api_password_set: 'false',
  envOverrides: {},
}

export async function getWcSyncSettings(): Promise<WcSyncSettings> {
  await requireSyncPermission()
  const map = await getSettingValues([...SYNC_SETTING_KEYS, WC_SETTINGS_VERSION_KEY])
  const result = { ...SYNC_DEFAULTS }
  for (const k of Object.keys(result) as (keyof WcSyncSettings)[]) {
    if (k === 'envOverrides') continue
    const v = map.get(k)
    if (v) result[k] = v
  }
  result.envOverrides = getActiveSettingEnvOverrides(SYNC_SETTING_KEYS)
  // The baseline is stored with its connection generation; show it only while it belongs to the current one (a rebind has none until set again).
  const baselineMs = trustedStockBaselineMs(map.get(WC_STOCK_BASELINE_KEY), map.get(WC_SETTINGS_VERSION_KEY) ?? '0')
  result.wc_stock_baseline_at = baselineMs === null ? '' : new Date(baselineMs).toISOString()

  // Never expose the webhook secret to the client. Report only whether one is
  // configured (from DB value or an env override); the UI masks it on display
  // and re-generation produces a fresh client-side value.
  const secretFromEnv = !!result.envOverrides.wc_webhook_secret
  result.wc_webhook_secret_set = result.wc_webhook_secret || secretFromEnv ? 'true' : 'false'
  result.wc_webhook_secret = ''
  if (secretFromEnv) result.envOverrides.wc_webhook_secret = '(set via environment)'
  result.wc_erasure_api_password_set = result.wc_erasure_api_password ? 'true' : 'false'
  result.wc_erasure_api_password = ''

  return result
}

function extractWooStoreCurrency(data: unknown): string | null {
  if (Array.isArray(data)) {
    for (const row of data) {
      if (!row || typeof row !== 'object') continue
      const id = typeof (row as { id?: unknown }).id === 'string' ? (row as { id: string }).id : null
      const value = typeof (row as { value?: unknown }).value === 'string' ? (row as { value: string }).value : null
      if (id && value && (id === 'woocommerce_currency' || id === 'currency')) return value.toUpperCase()
    }
  }
  if (data && typeof data === 'object') {
    const obj = data as Record<string, unknown>
    const id = typeof obj.id === 'string' ? obj.id : null
    const value = typeof obj.value === 'string' ? obj.value : null
    if (id && value && (id === 'woocommerce_currency' || id === 'currency')) {
      return value.toUpperCase()
    }
    const direct = obj.currency
    if (typeof direct === 'string' && direct) return direct.toUpperCase()
    const settings = obj.settings
    if (settings && typeof settings === 'object') {
      const general = (settings as Record<string, unknown>).general
      if (general && typeof general === 'object') {
        const currency = (general as Record<string, unknown>).currency
        if (typeof currency === 'string' && currency) return currency.toUpperCase()
      }
    }
    const environment = obj.environment
    if (environment && typeof environment === 'object') {
      const currency = (environment as Record<string, unknown>).currency
      if (typeof currency === 'string' && currency) return currency.toUpperCase()
    }
  }
  return null
}

async function validateWooStoreBaseCurrency(credentials?: { url: string; key: string; secret: string } | null): Promise<{ ok: true; storeCurrency: string; baseCurrency: string } | { ok: false; error: string }> {
  const baseCurrency = await getBaseCurrencyCode()
  const probes = [
    { label: 'settings/general/woocommerce_currency', response: await wcFetch('/settings/general/woocommerce_currency', {}, credentials ?? undefined) },
    { label: 'settings/general', response: await wcFetch('/settings/general', {}, credentials ?? undefined) },
    { label: 'system_status', response: await wcFetch('/system_status', {}, credentials ?? undefined) },
  ]
  const storeCurrency = probes
    .map((probe) => (probe.response.error ? null : extractWooStoreCurrency(probe.response.data)))
    .find((currency): currency is string => !!currency)

  if (!storeCurrency) {
    const probeErrors = probes
      .filter((probe) => probe.response.error)
      .map((probe) => `${probe.label}: ${probe.response.error}`)
    if (probeErrors.length > 0) {
      return { ok: false, error: `Could not determine the WooCommerce store currency. ${probeErrors.join(' ')}` }
    }
    return { ok: false, error: 'Could not determine the WooCommerce store currency from the API.' }
  }
  if (storeCurrency !== baseCurrency) {
    return { ok: false, error: `WooCommerce store currency (${storeCurrency}) must match the IMS base currency (${baseCurrency}).` }
  }
  return { ok: true, storeCurrency, baseCurrency }
}

/**
 * o3d-tj6v follow-up: refuse to STORE an empty order-status selection.
 *
 * `wc_sync_order_statuses` holds a JSON array of WooCommerce statuses. Unticking every box
 * in Settings -> Sync -> WooCommerce writes `[]`, and `[]` is not a usable configuration on
 * any route: the sweeps turn the selection into a `?status=<list>` query, and an EMPTY
 * `status=` means ANY status to the WooCommerce REST API — so "import nothing" was read by
 * the store as "import everything", the exact inversion of the request. Honouring it as
 * "import nothing" instead is correct at read time, but then every sweep run reports a
 * configuration error for a state the operator was allowed to save in the first place.
 *
 * So it is rejected HERE, at the persistence boundary, the same way a WC->SHIPPED status
 * mapping is (o3d-gz6). Disabling order sync is what "import nothing" is for, and it is one
 * checkbox away.
 *
 * DELIBERATELY NARROW. Only a well-formed array that selects nothing is refused:
 *
 *   - a MISSING key means a partial save that is not touching this setting;
 *   - a BLANK value means "unset", which every reader resolves to the default selection;
 *   - a non-array or otherwise malformed value is a corrupt row, not an expressed choice,
 *     and readers already fall back to the default for it.
 *
 * Only emptiness is decided here — normalisation (`wc-processing` -> `processing`, de-duping)
 * belongs to the readers, and is not re-implemented in this gate.
 */
function rejectEmptyWcOrderStatusSelection(raw: string | undefined): string | null {
  if (raw === undefined) return null
  if (raw.trim() === '') return null

  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return null
  }
  if (!Array.isArray(parsed)) return null

  const selected = parsed.filter((entry) => typeof entry === 'string' && entry.trim() !== '')
  if (selected.length > 0) return null

  return 'Select at least one WooCommerce order status to import. '
    + 'An empty selection cannot be saved: it is not a filter WooCommerce can be asked for, '
    + 'and it would leave every order sweep reporting a configuration error. '
    + 'To stop importing orders entirely, turn off "Enable order sync" instead.'
}

async function getCurrentWcConnectionFingerprint(): Promise<string> {
  const [url, key, secret] = await Promise.all([
    getSettingValue('wc_url'),
    getSettingValue('wc_consumer_key'),
    getSettingValue('wc_consumer_secret'),
  ])
  return buildWooCommerceConnectionFingerprint({
    url: url ?? '',
    key: key ?? '',
    secret: secret ?? '',
  })
}

export async function saveWcSyncSettings(data: Partial<WcSyncSettings>): Promise<{ success: boolean; error?: string; code?: string; reason?: string }> {
  await requireSyncPermission()
  // The settings form echoes the erasure user name on every save, so only a CHANGE of it counts.
  const changesConnection = shouldFreshGateSecretWrite(data, 'wc_webhook_secret') && data.wc_webhook_secret !== ''
    || shouldFreshGateSecretWrite(data, 'wc_erasure_api_password') && data.wc_erasure_api_password !== ''
    || typeof data.wc_erasure_api_user === 'string' && data.wc_erasure_api_user !== ((await getSettingValue('wc_erasure_api_user')) ?? '')
  if (changesConnection) {
    // audit-ohou: return the structured fresh-auth failure so the client can
    // prompt step-up re-auth and retry, instead of throwing an opaque 500 that
    // surfaces as "An unexpected response was received from the server".
    try {
      await requireFreshAdmin()
    } catch (e) {
      const freshAuthFailure = freshAuthFailureResult(e)
      if (freshAuthFailure) return freshAuthFailure
      throw e
    }
  }
  // Cheap, local and specific, so it is decided before the remote currency probe and the
  // connection gate: an operator who unticked every status should be told that, not handed
  // whichever unrelated check happens to fail first.
  if (typeof data.wc_back_in_stock_date_buffer_days === 'string' && !/^\d{1,3}$/.test(data.wc_back_in_stock_date_buffer_days.trim())) {
    return { success: false, error: 'The back-in-stock buffer must be a whole number of days (0-365).', code: 'wc_back_in_stock_buffer_invalid' }
  }
  if (typeof data.wc_product_pull_excluded_skus === 'string') {
    const excludedSkusError = validateWcProductPullExcludedSkus(data.wc_product_pull_excluded_skus)
    if (excludedSkusError) return { success: false, error: excludedSkusError, code: 'wc_product_pull_excluded_skus_invalid' }
  }
  // Turning the stock push ON needs the owner's confirmation that Qoblex's push is stopped (two writers would otherwise push stock).
  const attestationRefusal = await refuseGuardedSettingWithoutAttestation(data, {
    db: db as unknown as AttestationDb,
    currentValue: (key) => getSettingValue(key),
  })
  if (attestationRefusal) return { success: false, error: attestationRefusal, code: 'writer_attestation_required' }
  const emptyStatusSelection = rejectEmptyWcOrderStatusSelection(data.wc_sync_order_statuses)
  if (emptyStatusSelection) {
    return { success: false, error: emptyStatusSelection, code: 'wc_no_order_statuses_selected' }
  }
  if (data.wc_sync_enabled === 'true') {
    const validation = await validateWooStoreBaseCurrency()
    if (!validation.ok) return { success: false, error: validation.error }
  }
  const gate = await evaluateWooCommerceEnableConnectionGate(data, {
    getCurrentSettings: (keys) => getSettingValues([...keys]),
    getCurrentFingerprint: getCurrentWcConnectionFingerprint,
    getConnectionTestState: () => getIntegrationConnectionTestState('woocommerce'),
  })
  if (!gate.ok) return { success: false, error: gate.error }
  const ops: Prisma.PrismaPromise<unknown>[] = Object.entries(data)
    .filter((entry): entry is [string, string] => SYNC_SETTING_KEYS.includes(entry[0]) && entry[0] !== WC_STOCK_BASELINE_KEY && !MACHINE_MANAGED_SYNC_KEYS.has(entry[0]) && typeof entry[1] === 'string')
    // SEC-M8: a masked secret means "keep the stored one". It skips the step-up gate above
    // (shouldFreshGateSecretWrite), so it must also skip the write, or a caller could set the
    // webhook secret to a value it knows ("abcd****") without ever re-authenticating.
    .filter(([k, v]) => !(isMaskedSecret(v) && SENSITIVE_SETTING_KEYS.has(k)))
    // The form echoes a secret as '' (the server never sends it): an empty value means "unchanged", never "clear" (this wiped the stored webhook secret and erasure password on every routine save).
    .filter(([k, v]) => !(v === '' && SENSITIVE_SETTING_KEYS.has(k)))
    .map(([k, v]) =>
      db.setting.upsert({
        where: { key: k },
        create: { key: k, value: serializeSettingValue(k, v ?? '') },
        update: { value: serializeSettingValue(k, v ?? '') },
      }),
    )
  // The erasure application password is BOUND to the storefront it is entered for: writing a new one records the shop address of this moment, and the erasure step refuses to send
  // unless that equals the shop address then (lib/connectors/woocommerce/erasure-request.ts). A shop address that cannot be validated binds to nothing, which refuses every send.
  const newErasurePassword = typeof data.wc_erasure_api_password === 'string' ? data.wc_erasure_api_password : ''
  if (newErasurePassword !== '' && !isMaskedSecret(newErasurePassword)) {
    // GUARD: this reads the STORED wc_url, before any of the save ops run, and that is what makes the binding
    // trustworthy. wc_url is owned by saveWcCredentials (a rebind there is gated, locked and wipes mappings) and
    // must never become a field of the sync-settings form or a key in SYNC_SETTING_KEYS: if it did, one save could
    // change the shop address and bind the password to the new address in the same batch, so the binding would
    // follow the address instead of recording the one the password was entered for. Pinned by
    // tests/wc-sync-settings-wc-url-guard.test.ts.
    const shop = validateWooCommerceBaseUrl((await getSettingValue('wc_url')) ?? '')
    const bound = shop.ok ? shop.normalizedUrl : ''
    ops.push(db.setting.upsert({
      where: { key: WC_ERASURE_PASSWORD_URL_KEY },
      create: { key: WC_ERASURE_PASSWORD_URL_KEY, value: serializeSettingValue(WC_ERASURE_PASSWORD_URL_KEY, bound) },
      update: { value: serializeSettingValue(WC_ERASURE_PASSWORD_URL_KEY, bound) },
    }))
  }
  // o3d-hqvrp.91: a rotated webhook secret leaves every existing WC webhook signing with the old one
  // until "Setup Webhooks" is re-run, so keep the replaced secret for a grace window instead of
  // refusing every delivery (verifyWcWebhook accepts it until the stored expiry).
  const newSecret = typeof data.wc_webhook_secret === 'string' ? data.wc_webhook_secret : null
  if (newSecret && !isMaskedSecret(newSecret)) {
    const priorSecret = await getSettingValue('wc_webhook_secret')
    if (priorSecret && priorSecret !== newSecret) {
      const until = String(Date.now() + WC_WEBHOOK_SECRET_GRACE_HOURS * 3_600_000)
      for (const [key, value] of [[WC_WEBHOOK_SECRET_PREVIOUS_KEY, priorSecret], [WC_WEBHOOK_SECRET_PREVIOUS_UNTIL_KEY, until]] as const) {
        ops.push(db.setting.upsert({
          where: { key },
          create: { key, value: serializeSettingValue(key, value) },
          update: { value: serializeSettingValue(key, value) },
        }))
      }
    }
  }
  // A SKU taken OFF the never-create list must be importable again, but the pull advanced its modified-date cursor past the (unchanged) skipped product,
  // so a cursor-windowed pull would never see it. Clear both product cursors in the same transaction so the next pull is a full walk. Adding SKUs resets nothing.
  if (typeof data.wc_product_pull_excluded_skus === 'string') {
    const previous = new Set(parseWcProductPullExcludedSkus(await getSettingValue(WC_PRODUCT_PULL_EXCLUDED_SKUS_KEY)).map(normaliseExcludedSku))
    const next = new Set(parseWcProductPullExcludedSkus(data.wc_product_pull_excluded_skus).map(normaliseExcludedSku))
    if ([...previous].some((sku) => !next.has(sku))) {
      ops.push(db.setting.deleteMany({ where: { key: { in: ['last_wc_product_sync_at', 'last_wc_product_reconcile_at'] } } }))
    }
  }
  await db.$transaction(ops)
  const excludedNote = typeof data.wc_product_pull_excluded_skus === 'string'
    ? ` (product pull exclusion list: ${parseWcProductPullExcludedSkus(data.wc_product_pull_excluded_skus).length} SKU(s))`
    : ''
  await logActivity({ entityType: 'SETTING', tag: 'settings', action: 'updated', description: `Updated WooCommerce sync settings${excludedNote}` })
  revalidatePath('/sync')
  return { success: true }
}

/**
 * Set or clear the STOCK BASELINE (see BASELINE-COVERED COMPLETED ORDERS in stock-held-orders.ts). Its own action, never part of Save Settings, so a
 * stale form cannot re-bind it. It widens what the push may publish (an exempted order's units stop being held), so it needs the permission IMS
 * asks for other stock/accounting-affecting settings (`settings.company`) with a fresh sign-in. The value must carry an explicit UTC offset, may not
 * be in the future, and is stored with the current connection generation. Any change deletes the proven completed-history boundary in the same
 * locked transaction, so the next read is exhaustive again. An unchanged value writes nothing.
 */
export async function saveWcStockBaseline(atIso: string): Promise<{ success: boolean; error?: string; code?: string; reason?: string }> {
  try {
    await requireFreshPermission('settings.company')
  } catch (e) {
    const freshAuthFailure = freshAuthFailureResult(e)
    if (freshAuthFailure) return freshAuthFailure
    throw e
  }
  const outcome = await applyStockBaseline(db, atIso)
  if (outcome.success && outcome.changed) {
    await logActivity({ entityType: 'SETTING', tag: 'settings', action: 'updated', description: outcome.atMs === null ? 'Cleared the WooCommerce stock baseline' : `Set the WooCommerce stock baseline to ${new Date(outcome.atMs).toISOString()}` })
    revalidatePath('/sync')
  }
  return outcome.success ? { success: true } : outcome
}

// ---------------------------------------------------------------------------
// WC connection credentials
// ---------------------------------------------------------------------------

/**
 * Save WooCommerce credentials.
 *
 * Cache-integrity contract: `Product.externalProductId` is an id against one
 * specific WooCommerce installation. Changing the store URL or the
 * consumer key means cached mappings may now point at unrelated
 * products on a different catalog. Rather than trying to detect
 * store identity from inside the sync path (which historically
 * collapsed into false "same store" decisions or flushed on routine
 * catalog edits), invalidation is enforced HERE, atomically with the
 * credentials write: if the effective url/key/secret changes, we
 * null every `externalProductId` in the same transaction that writes the
 * new values. The next sync re-resolves via SKU lookup against the
 * new store.
 *
 * Concurrency contract with in-flight stock syncs: a rebind must not
 * race a concurrently running `pushStockToWc`. The whole write
 * (credentials + cache wipe + version bump) runs inside a transaction
 * that first takes `pg_advisory_xact_lock(WC_SYNC_ADVISORY_LOCK_KEY)`.
 * `pushStockToWc` takes the same advisory lock when it snapshots its
 * credentials at start-of-run and again for every externalProductId write.
 * Whichever side commits first wins cleanly: a persist that races us
 * and loses the lock will, on the far side, observe the new
 * `wc_settings_version` and abort its write before any old-store id
 * can land on top of the wiped cache.
 *
 * Manual DB edits to these settings outside this action are explicitly
 * out of scope — operators that rewrite the settings table directly
 * must also call `resetWcProductIdCache()` (or click the "Reset cached
 * product IDs" button) to flush the cache.
 */
export async function saveWcCredentials(url: string, key: string, secret: string): Promise<{ success: boolean; wipedMappings: number; error?: string; message?: string; code?: string; reason?: string }> {
  // Direct credential parameters are action intent, not masked echo values.
  // audit-ohou: return the structured fresh-auth failure (so the client can prompt
  // step-up re-auth and retry) instead of throwing an opaque 500.
  try {
    await requireFreshAdmin()
  } catch (e) {
    const freshAuthFailure = freshAuthFailureResult(e)
    if (freshAuthFailure) return { ...freshAuthFailure, wipedMappings: 0 }
    throw e
  }

  const validatedUrl = validateWooCommerceBaseUrl(url)
  if (!validatedUrl.ok) {
    return { success: false, wipedMappings: 0, error: validatedUrl.error }
  }

  const nextKey = key.trim()
  const nextSecret = secret.trim()
  const incomingKeyIsMasked = isMaskedSecret(nextKey)
  const incomingSecretIsMasked = isMaskedSecret(nextSecret)
  const shouldReuseStoredSecret = incomingSecretIsMasked || !nextSecret
  const resolved = await resolveWcCredentialsForUrl(validatedUrl.normalizedUrl, nextKey, nextSecret)
  if (!resolved.ok) return { success: false, wipedMappings: 0, error: resolved.error }
  const currentKey = resolved.key
  const currentSecret = resolved.secret
  const currencyValidation = await validateWooStoreBaseCurrency({
    url: validatedUrl.normalizedUrl,
    key: currentKey ?? '',
    secret: currentSecret ?? '',
  })
  const testFingerprint = buildWooCommerceConnectionFingerprint({
    url: validatedUrl.normalizedUrl,
    key: currentKey ?? '',
    secret: currentSecret ?? '',
  })
  if (!currencyValidation.ok) {
    await recordIntegrationConnectionTest('woocommerce', {
      success: false,
      fingerprint: testFingerprint,
      message: currencyValidation.error,
    })
    return { success: false, wipedMappings: 0, error: currencyValidation.error }
  }

  const saveOutcome = await db.$transaction(async (tx) => {
    // Serialize against in-flight stock syncs. See the concurrency
    // contract in this function's doc comment.
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(${WC_SYNC_ADVISORY_LOCK_KEY})`

    // Read the current values UNDER the advisory lock so the rebind
    // decision and the write are based on the same serialized view.
    const existing = await tx.setting.findMany({
      where: { key: { in: ['wc_url', 'wc_consumer_key', 'wc_consumer_secret'] } },
    })
    const existingMap = new Map(existing.map((s) => [s.key, s.value]))
    const prevUrl = existingMap.get('wc_url') ?? ''
    const prevKey = existingMap.get('wc_consumer_key') ?? ''
    const prevSecret = existingMap.get('wc_consumer_secret')
      ? decryptSettingValue('wc_consumer_secret', existingMap.get('wc_consumer_secret')!)
      : ''
    // The credentials were validated against the URL read before this transaction. If this save reuses
    // stored credentials, the stored URL read here, under the lock, must still be the URL being saved,
    // or a concurrent save has re-pointed the store and the reuse would pair the wrong credentials.
    if ((incomingKeyIsMasked || shouldReuseStoredSecret) && prevUrl !== validatedUrl.normalizedUrl) {
      return { credentialsMismatch: true as const }
    }
    const effectiveKey = incomingKeyIsMasked ? prevKey : nextKey
    const effectiveSecret = shouldReuseStoredSecret ? prevSecret : nextSecret

    // "Rebind" = any of the three effective values actually differs from
    // what's already stored. A no-op save (operator opened the form and
    // clicked Save without touching fields) leaves everything equal and
    // does NOT wipe the cache. The masked credential passthrough is handled
    // above so a re-save with masked placeholders is NOT seen as a change.
    const isRebind =
      validatedUrl.normalizedUrl !== prevUrl || effectiveKey !== prevKey || effectiveSecret !== prevSecret

    // o3d-7yf finding 2: a store-CHANGING rebind (the URL now points at a DIFFERENT WooCommerce store,
    // not just rotated keys) must not proceed while unresolved refund parks exist. Order links + parks
    // carry the OLD store's externalOrderId with no store-identity binding, so retrying a park after the
    // switch would fetch the NEW store by that id — stranding it (id absent) or MISAPPLYING a different
    // store's refund to the old IMS order. Block until the operator resolves them. (Full fix — bind links/
    // parks to an immutable store identity + reject a retry on mismatch — remains tracked in o3d-7yf.)
    //
    // o3d-272i: THE SET IS THE SAME, THE SENTENCE IS NOT. This was a hand-written copy of the
    // pre-recordKind refund-park shape, so it also counted HELD SALES INVOICES (o3d-k26m.6) — which
    // is the right set to block a rebind on, and for the same reason with the same force: a hold
    // carries the OLD store's externalOrderId with no store-identity binding, so releasing it after
    // the switch would fetch the NEW store by that id. What was wrong was that every one of them was
    // reported to the operator as an "unresolved refund", including the ones that are invoices, and
    // the remedy offered was an inbox that does not list them.
    const storeUrlChanging = prevUrl !== '' && validatedUrl.normalizedUrl !== prevUrl
    if (storeUrlChanging) {
      const unresolvedByKind = await tx.shoppingSyncLog.groupBy({
        by: ['recordKind'],
        where: unresolvedWcOrderRowWhere(),
        _count: { _all: true },
      })
      if (unresolvedByKind.length > 0) {
        return {
          blocked: true as const,
          unresolved: unresolvedByKind.map((group) => ({
            recordKind: group.recordKind,
            count: group._count._all,
          })),
        }
      }
    }

    await tx.setting.upsert({
      where: { key: 'wc_url' },
      create: { key: 'wc_url', value: validatedUrl.normalizedUrl },
      update: { value: validatedUrl.normalizedUrl },
    })
    if (nextKey && !incomingKeyIsMasked) {
      await tx.setting.upsert({
        where: { key: 'wc_consumer_key' },
        create: { key: 'wc_consumer_key', value: nextKey },
        update: { value: nextKey },
      })
    }
    if (nextSecret && !incomingSecretIsMasked) {
      await tx.setting.upsert({
        where: { key: 'wc_consumer_secret' },
        create: { key: 'wc_consumer_secret', value: serializeSettingValue('wc_consumer_secret', nextSecret) },
        update: { value: serializeSettingValue('wc_consumer_secret', nextSecret) },
      })
    }

    if (!isRebind) {
      return { isRebind, wipedMappings: 0 }
    }

    // Bump the settings version. Any stock sync that snapshotted the
    // old value will observe this bump on its next persist attempt
    // (also advisory-lock-guarded) and abort instead of writing.
    const currentVersion = await tx.setting.findUnique({
      where: { key: WC_SETTINGS_VERSION_KEY },
    })
    const nextVersion = String(
      (Number.parseInt(currentVersion?.value ?? '0', 10) || 0) + 1,
    )
    await tx.setting.upsert({
      where: { key: WC_SETTINGS_VERSION_KEY },
      create: { key: WC_SETTINGS_VERSION_KEY, value: nextVersion },
      update: { value: nextVersion },
    })
    // The released-order records (stock-dirty-orders.ts) hold the order ids of the store being left. A DIFFERENT store (the normalised URL
    // changed from a known one) has other ids, so they are deleted. The SAME store (keys rotated, or no previous URL to compare, where keeping
    // can only over-charge) keeps its ids, and this save does not reset the order-sync cursors, so the rows move to the new generation with their
    // snapshots instead of vanishing: otherwise an older released order would be read by neither path. Same transaction and lock as every guard
    // write-back, so a run still on the old generation cannot write afterwards.
    if (storeUrlChanging) await tx.wcStockDirtyOrder.deleteMany({})
    else await tx.wcStockDirtyOrder.updateMany({ data: { syncVersion: nextVersion } })

    // Operator gift-card answers are bound to the store they were given for: those of any other store than the one now configured are deleted with the rebind (the activity log keeps who answered what).
    await tx.euVatGiftCardLineResolution.deleteMany({ where: { NOT: { storeIdentity: normaliseStoreIdentity(validatedUrl.normalizedUrl) ?? '' } } })

    // Wipe the cache in the same transaction. A crash between the
    // credentials write and the wipe would otherwise leave the cache
    // pointing at an ambiguous store.
    const wiped = await tx.product.updateMany({
      where: { externalProductId: { not: null } },
      data: { externalProductId: null },
    })
    return { isRebind, wipedMappings: wiped.count }
  })

  if ('credentialsMismatch' in saveOutcome) {
    return {
      success: false,
      wipedMappings: 0,
      error: 'The saved WooCommerce connection changed while this save was running, so the saved credentials were not reused and nothing was saved.',
    }
  }
  if ('blocked' in saveOutcome && saveOutcome.blocked) {
    // One phrase per family, so an operator counting three "unresolved refunds" that are actually
    // two refunds and an invoice hold is told which is which and where each one is resolved. The
    // fallback branch is unreachable while `unresolvedWcOrderRowWhere` admits only the families it
    // enumerates — and it COUNTS the unrecognised row rather than dropping it, because a rebind
    // refused for a reason this build cannot name is still the safe answer.
    const counted = saveOutcome.unresolved.map(({ recordKind, count }) => (
      isUnresolvedWcOrderRowFamily(recordKind)
        ? `${count} ${UNRESOLVED_WC_ORDER_ROW_DESCRIPTIONS[recordKind].countNoun}`
        : `${count} unresolved WooCommerce sync row(s) of a kind this build does not recognise`
    ))
    return {
      success: false,
      wipedMappings: 0,
      error: `Cannot change the WooCommerce store URL while this store still has ${counted.join(' and ')}. `
        + 'They are bound to the current store — a parked refund is resolved in the sync exceptions inbox, '
        + 'and a held invoice releases once WooCommerce issues its number — so resolve them first, or they '
        + 'would be stranded or misapplied against a different store.',
      code: 'unresolved_refund_parks',
    }
  }

  await logActivity({
    entityType: 'SETTING',
    tag: 'settings',
    action: 'updated',
    description: saveOutcome.isRebind
      ? `Updated WooCommerce connection credentials — cleared ${saveOutcome.wipedMappings} cached externalProductId mapping(s)`
      : 'Updated WooCommerce connection credentials (no change detected, cache preserved)',
    metadata: { isRebind: saveOutcome.isRebind, wipedMappings: saveOutcome.wipedMappings },
  })
  await recordIntegrationConnectionTest('woocommerce', {
    success: true,
    fingerprint: testFingerprint,
    message: `Connection verified against WooCommerce (${currencyValidation.storeCurrency}).`,
  })
  revalidatePath('/sync')
  return {
    success: true,
    wipedMappings: saveOutcome.wipedMappings,
    message: `Connection verified against WooCommerce (${currencyValidation.storeCurrency}).`,
  }
}

/**
 * Operator-invoked nuclear reset of the `externalProductId` cache.
 *
 * Intended for recovery after out-of-band settings edits (manual DB
 * writes, fixture loads, backup restores) that `saveWcCredentials`
 * never saw and therefore could not auto-wipe. Also serves as a
 * panic button if an operator suspects the cache is corrupted for
 * any other reason.
 *
 * Nullifies every non-null `Product.externalProductId` in one update,
 * writes an activity log entry, and revalidates `/sync` so the UI
 * reflects the reset.
 */
export async function resetWcProductIdCache(): Promise<{ success: boolean; wipedMappings: number }> {
  // This reset forces full WooCommerce product-id re-resolution and can leave
  // stock displays temporarily out of sync while the next sync catches up.
  await requireFreshSyncPermission()
  // Serialize with in-flight stock syncs and bump the version so any
  // snapshotted run aborts on its next persist attempt — same contract
  // as `saveWcCredentials`, minus the credentials writes themselves.
  const wipedCount = await db.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(${WC_SYNC_ADVISORY_LOCK_KEY})`
    const currentVersion = await tx.setting.findUnique({
      where: { key: WC_SETTINGS_VERSION_KEY },
    })
    const nextVersion = String(
      (Number.parseInt(currentVersion?.value ?? '0', 10) || 0) + 1,
    )
    await tx.setting.upsert({
      where: { key: WC_SETTINGS_VERSION_KEY },
      create: { key: WC_SETTINGS_VERSION_KEY, value: nextVersion },
      update: { value: nextVersion },
    })
    // A product-id cache reset is the SAME store: its released-order records keep their order ids and snapshots and move to the new generation
    // (the order-sync cursors stay valid and the guard prefers them, so deleting the records would leave an older released order read by neither
    // path). Same transaction, same lock as every guard write-back, so a run still on the old generation cannot write afterwards.
    await tx.wcStockDirtyOrder.updateMany({ data: { syncVersion: nextVersion } })
    const cleared = await tx.product.updateMany({
      where: { externalProductId: { not: null } },
      data: { externalProductId: null },
    })
    return cleared.count
  })
  await logActivity({
    entityType: 'SETTING',
    tag: 'settings',
    action: 'updated',
    description: `Operator reset — cleared ${wipedCount} cached externalProductId mapping(s)`,
    metadata: { wipedMappings: wipedCount },
  })
  revalidatePath('/sync')
  return { success: true, wipedMappings: wipedCount }
}

/**
 * STORED CREDENTIALS GO ONLY TO THE STORED STORE URL.
 *
 * The consumer key and secret are sent to the URL being tested or saved. A masked or blank field means
 * "keep what is stored", which is only safe while the destination is the store the credentials were
 * issued for; against any other URL it would hand them to a host the caller chose. So a reuse is
 * refused unless the normalised URL equals the normalised stored one, and a different URL needs the
 * key and secret typed in the same request.
 */
async function resolveWcCredentialsForUrl(
  normalizedUrl: string,
  nextKey: string,
  nextSecret: string,
): Promise<{ ok: true; key: string; secret: string } | { ok: false; error: string }> {
  const reuseKey = isMaskedSecret(nextKey)
  const reuseSecret = isMaskedSecret(nextSecret) || !nextSecret
  if (!reuseKey && !reuseSecret) return { ok: true, key: nextKey, secret: nextSecret }

  // ONE query for all three, so the URL and the credentials come from the same snapshot: separate reads
  // let a concurrent save pair store B's credentials with store A's URL.
  const stored = await getSettingValues(['wc_url', 'wc_consumer_key', 'wc_consumer_secret'])
  const storedUrl = stored.get('wc_url')
  const storedValidated = storedUrl ? validateWooCommerceBaseUrl(storedUrl) : null
  if (!storedValidated || !storedValidated.ok || storedValidated.normalizedUrl !== normalizedUrl) {
    return { ok: false, error: 'Enter the consumer key and secret to use a store URL other than the saved one. Saved credentials are only used with the saved URL.' }
  }
  return {
    ok: true,
    key: reuseKey ? (stored.get('wc_consumer_key') ?? '') : nextKey,
    secret: reuseSecret ? (stored.get('wc_consumer_secret') ?? '') : nextSecret,
  }
}

export async function testWcCredentials(url: string, key: string, secret: string): Promise<{ success: boolean; error?: string; message?: string }> {
  await requireFreshAdmin()

  const validatedUrl = validateWooCommerceBaseUrl(url)
  if (!validatedUrl.ok) {
    return { success: false, error: validatedUrl.error }
  }

  const resolved = await resolveWcCredentialsForUrl(validatedUrl.normalizedUrl, key.trim(), secret.trim())
  if (!resolved.ok) return { success: false, error: resolved.error }
  const currentKey = resolved.key
  const currentSecret = resolved.secret
  const fingerprint = buildWooCommerceConnectionFingerprint({
    url: validatedUrl.normalizedUrl,
    key: currentKey ?? '',
    secret: currentSecret ?? '',
  })
  const validation = await validateWooStoreBaseCurrency({
    url: validatedUrl.normalizedUrl,
    key: currentKey ?? '',
    secret: currentSecret ?? '',
  })
  await recordIntegrationConnectionTest('woocommerce', {
    success: validation.ok,
    fingerprint,
    message: validation.ok
      ? `Connection verified against WooCommerce (${validation.storeCurrency}).`
      : validation.error,
  })

  if (!validation.ok) return { success: false, error: validation.error }
  revalidatePath('/sync')
  return { success: true, message: `Connection verified against WooCommerce (${validation.storeCurrency}).` }
}

export async function getWcCredentials(): Promise<{ url: string; key: string; secret: string; secretMasked: boolean; envOverrides: Record<string, string>; connectionTest: IntegrationConnectionTestState }> {
  const session = await requireSyncPermission()
  // Only an administrator may see any character of the key or secret. Everyone else gets the bare mask, which says only that one is set.
  const canSeeCredentials = isAdmin(session.user.role)
  const visibleChars = canSeeCredentials ? 7 : 0
  const [map, connectionTest] = await Promise.all([
    getSettingValues(['wc_url', 'wc_consumer_key', 'wc_consumer_secret']),
    getIntegrationConnectionTestState('woocommerce'),
  ])
  const key = map.get('wc_consumer_key') ?? ''
  const secret = map.get('wc_consumer_secret') ?? ''
  return {
    url: map.get('wc_url') ?? '',
    // Never send full credentials to client — mask them.
    // maskSettingSecret (not maskSecret) so the key each mask covers is declared
    // against SENSITIVE_SETTING_KEYS: masking here IS the statement that the value
    // is a credential, and it must reach the gate on getSetting too (o3d-512h).
    key: maskSettingSecret('wc_consumer_key', key, visibleChars),
    secret: maskSettingSecret('wc_consumer_secret', secret, visibleChars),
    secretMasked: !!secret,
    // Deliberately computed rather than hardcoded to `{}`: WC_CONSUMER_KEY / WC_CONSUMER_SECRET are
    // install-time SEEDS, not overrides (o3d-ecbj), so this is normally empty — but if either is ever
    // put back into SETTING_ENV_FALLBACKS, the Connection banner starts telling the operator again
    // instead of quietly lying about which credential is in force.
    //
    // wc_url is absent for the SAME reason and by the same decision, reached separately (o3d-tj6v r2):
    // WC_STORE_URL seeds the setting at install time and never overrides it, so there is no override
    // to warn about. Round 1 of this branch briefly wired it up and round 2 took it back out.
    envOverrides: getActiveSettingEnvOverrides(['wc_consumer_key', 'wc_consumer_secret']),
    // The fingerprint is a digest over the credentials, and only the server compares it.
    connectionTest: canSeeCredentials ? connectionTest : { ...connectionTest, fingerprint: null },
  }
}

// ---------------------------------------------------------------------------
// Tax rate mappings (WC rate id → IMS tax rate)
// ---------------------------------------------------------------------------

export type TaxRateMappingRow = {
  id: string
  externalTaxRateId: string
  externalName: string
  externalCountry: string | null
  externalRatePct: number
  externalClass: string | null
  taxRateId: string
  taxRateName: string
}

export async function getShoppingTaxRateMappings(): Promise<TaxRateMappingRow[]> {
  await requireSyncPermission()
  const rows = await db.shoppingTaxRateMapping.findMany({
    where: { connector: 'woocommerce' },
    include: { taxRate: { select: { name: true } } },
    orderBy: [{ externalCountry: 'asc' }, { externalName: 'asc' }],
  })
  return rows.map((r) => ({
    id: r.id,
    externalTaxRateId: r.externalTaxRateId,
    externalName: r.externalName,
    externalCountry: r.externalCountry,
    externalRatePct: Number(r.externalRatePct),
    externalClass: r.externalClass,
    taxRateId: r.taxRateId,
    taxRateName: r.taxRate.name,
  }))
}

export async function updateShoppingTaxRateMapping(
  externalTaxRateId: string,
  taxRateId: string,
): Promise<{ success: boolean }> {
  const session = await requireSyncPermission()
  // A rate a tax re-key retired follows its replacement; a plainly inactive one is refused (lib/tax/writable-tax-rate.ts).
  await db.$transaction(async (tx) => {
  // The shared mapping-write lock FIRST, before the rate row is locked by the resolution below (one global order: mapping lock, then rate rows).
  await lockStorefrontMappingWrites(tx)
  const writableTaxRateId = (await resolveWritableTaxRateId(tx, taxRateId)) ?? taxRateId
  // The row is read FOR UPDATE, after the rate lock (the order the storefront re-point uses), so the 'from' the audit row records is the value this write replaces, not one a concurrent re-point is about to change.
  const before = (await tx.$queryRaw<Array<{ taxRateId: string }>>`SELECT "taxRateId" FROM shopping_tax_rate_mappings WHERE connector = 'woocommerce' AND "externalTaxRateId" = ${externalTaxRateId} FOR UPDATE`)[0] ?? null
  // Re-pointing a mapped rate at another IMS rate ends any ownership stamp on the row (lib/tax/storefront-mapping-write.ts); re-mapping to the same rate keeps it.
  await repointStorefrontTaxMapping(tx, { connector: 'woocommerce', externalTaxRateId }, writableTaxRateId)
  // The audit row commits with the change (the transactional logger throws, which rolls the change back); a re-map to the same rate changes nothing and logs nothing.
  if (before !== null && before.taxRateId !== writableTaxRateId) {
    await logActivityInTransaction(tx, {
      userId: (session as { user?: { id?: string | null } } | null | undefined)?.user?.id ?? null,
      entityType: 'SETTING',
      tag: 'sync',
      action: 'storefront_tax_mapping_repointed',
      description: `WooCommerce tax rate ${externalTaxRateId} re-pointed from the mapper; the mapping is unadopted until the adoption step`,
      metadata: { externalTaxRateId, fromTaxRateId: before.taxRateId, toTaxRateId: writableTaxRateId, via: 'sync-mapper' },
    })
  }
  })
  revalidatePath('/sync')
  return { success: true }
}

export async function deleteShoppingTaxRateMapping(id: string): Promise<{ success: boolean }> {
  await requireSyncPermission()
  // Under the shared apply lock: a mapping must not vanish between a running tax-rate apply's last ownership check and its send.
  await db.$transaction(async (tx) => {
    await lockStorefrontMappingWrites(tx)
    await tx.shoppingTaxRateMapping.delete({ where: { id } })
  })
  revalidatePath('/sync')
  return { success: true }
}

export async function importWcTaxRatesFromApi(): Promise<{
  success: boolean
  importedRates?: number
  reusedRates?: number
  mappedRates?: number
  errors?: string[]
  error?: string
}> {
  try {
    await requireSyncPermission()
    const { importWcTaxRates } = await import('@/lib/connectors/woocommerce/sync/taxes')
    const result = await importWcTaxRates()

    await logActivity({
      entityType: 'SETTING',
      tag: 'sync',
      action: 'wc_tax_rates_imported',
      description: `Imported ${result.importedRates} new VAT rate(s), reused ${result.reusedRates} existing, mapped ${result.mappedRates} WC tax rate(s) from WooCommerce`,
      metadata: result as unknown as Record<string, unknown>,
    })

    revalidatePath('/sync')
    revalidatePath('/settings/accounting')
    return {
      success: true,
      importedRates: result.importedRates,
      reusedRates: result.reusedRates,
      mappedRates: result.mappedRates,
      errors: result.errors,
    }
  } catch (e) {
    return { success: false, error: String(e) }
  }
}

// ---------------------------------------------------------------------------
// Status mappings
// ---------------------------------------------------------------------------

export type StatusMappingRow = {
  id: string
  externalStatus: string
  imsStatus: string
}

export async function getShoppingStatusMappings(): Promise<StatusMappingRow[]> {
  await requireSyncPermission()
  const rows = await db.shoppingStatusMapping.findMany({
    where: { connector: 'woocommerce' },
    orderBy: { externalStatus: 'asc' },
  })
  return rows.map((r) => ({ id: r.id, externalStatus: r.externalStatus, imsStatus: r.imsStatus }))
}

export async function upsertShoppingStatusMapping(externalStatus: string, imsStatus: string): Promise<{ success: boolean }> {
  await requireSyncPermission()
  // o3d-gz6: never let a WooCommerce status map to SHIPPED. SHIPPED must reflect a REAL dispatch (a
  // shipment row), not a storefront status — importWcOrder writes this mapping straight into
  // SalesOrder.status, so a WC->SHIPPED mapping mints "false-SHIPPED" orders (SHIPPED with no shipment)
  // that then can't be cancelled. Reject it at the persistence boundary; the UI also omits it.
  if (imsStatus === 'SHIPPED') {
    throw new Error(
      'A WooCommerce status cannot map to SHIPPED — SHIPPED is set only by a real dispatch, not a '
      + 'storefront status (o3d-gz6).')
  }
  // o3d-tj6v r4: store the CANONICAL slug. WooCommerce reports `on-hold`; the Sync page lets an
  // operator type `wc-on-hold`, and every reader compared raw strings, so the mapping silently
  // never matched — while the "Import order statuses" selection, which normalises, treated the two
  // as the same status. Normalising at the write boundary means the table can only hold one
  // spelling from here on; `findWcStatusMapping` still reads the older spellings already stored.
  const canonicalStatus = normaliseWcOrderStatus(externalStatus)
  if (!canonicalStatus) throw new Error('A WooCommerce status mapping needs a status slug.')
  await db.shoppingStatusMapping.upsert({
    where: {
      connector_externalStatus: {
        connector: 'woocommerce',
        externalStatus: canonicalStatus,
      },
    },
    create: { connector: 'woocommerce', externalStatus: canonicalStatus, imsStatus: imsStatus as never },
    update: { imsStatus: imsStatus as never },
  })
  revalidatePath('/sync')
  return { success: true }
}

// ---------------------------------------------------------------------------
// Sync logs
// ---------------------------------------------------------------------------

export type SyncLogRow = {
  id: string
  direction: string
  status: string
  entityType: string
  entityId: string | null
  externalId: string | null
  errorMessage: string | null
  syncedAt: string | null
  createdAt: string
}

export async function getShoppingSyncLogs(limit = 50): Promise<SyncLogRow[]> {
  await requireSyncPermission()
  const rows = await db.shoppingSyncLog.findMany({
    where: { connector: 'woocommerce' },
    orderBy: { createdAt: 'desc' },
    take: limit,
  })
  return rows.map((r) => ({
    id: r.id,
    direction: r.direction,
    status: r.status,
    entityType: r.entityType,
    entityId: r.entityId,
    externalId: r.externalId,
    errorMessage: r.errorMessage,
    syncedAt: r.syncedAt?.toISOString() ?? null,
    createdAt: r.createdAt.toISOString(),
  }))
}

// ---------------------------------------------------------------------------
// Auto-create WooCommerce webhooks
// ---------------------------------------------------------------------------

// WooCommerce only supports webhook topics for the coupon/customer/order/product
// resources — there is no `refund` resource, so a `refund.created` topic is rejected
// with woocommerce_rest_shop_webhook_invalid_topic. Refunds are covered by the
// `order.updated` webhook, whose handler calls syncRefundsForOrder().
const WC_WEBHOOK_DEFS = [
  { name: 'OTI – Order created',   topic: 'order.created',   path: '/api/webhooks/shopping/woocommerce/orders' },
  { name: 'OTI – Order updated',   topic: 'order.updated',   path: '/api/webhooks/shopping/woocommerce/orders' },
  { name: 'OTI – Product updated', topic: 'product.updated', path: '/api/webhooks/shopping/woocommerce/products' },
] as const

/**
 * "Revoke previous secret now" (o3d-hqvrp.91): a rotation keeps the replaced secret valid for the grace window so existing
 * webhooks do not fail. When the old secret LEAKED that window is the problem, so this clears it immediately. Same gate as
 * writing the secret itself (ADMIN with a fresh sign-in).
 */
export async function revokePreviousWcWebhookSecret(): Promise<{ success: boolean; error?: string; code?: string; reason?: string }> {
  await requireSyncPermission()
  try {
    await requireFreshAdmin()
  } catch (e) {
    const freshAuthFailure = freshAuthFailureResult(e)
    if (freshAuthFailure) return freshAuthFailure
    throw e
  }
  await db.setting.deleteMany({ where: { key: { in: [WC_WEBHOOK_SECRET_PREVIOUS_KEY, WC_WEBHOOK_SECRET_PREVIOUS_UNTIL_KEY] } } })
  await logActivity({ entityType: 'SETTING', tag: 'settings', action: 'updated', description: 'Revoked the previous WooCommerce webhook secret' })
  revalidatePath('/sync')
  return { success: true }
}

export async function createWcWebhooks(): Promise<{
  success: boolean
  created: number
  existing: number
  errors: string[]
}> {
  await requireSyncPermission()

  const appUrl = await getPublicAppUrl()
  if (!appUrl) return { success: false, created: 0, existing: 0, errors: ['Public app URL is not configured'] }

  const secret = await getSettingValue('wc_webhook_secret')
  if (!secret) {
    return { success: false, created: 0, existing: 0, errors: ['Webhook secret not configured — generate one first'] }
  }

  // The producer-side hold: registering webhooks is a write to the store, so with the hold enforced and the decision SHADOW
  // nothing is listed, created or sent; a shadow record is kept and the operator is told why.
  const { wooWebhookRegistrationShadow } = await import('@/lib/connectors/woocommerce/operator-action-seam')
  const webhookShadow = await wooWebhookRegistrationShadow()
  if (webhookShadow) return { success: false, created: 0, existing: 0, errors: [webhookShadow.notice] }

  const { wcFetch, wcPost, wcPut } = await import('@/lib/connectors/woocommerce/api')

  // List existing webhooks to avoid duplicates
  const { data: existing, error: listError } = await wcFetch('/webhooks', { per_page: '100' })
  if (listError) return { success: false, created: 0, existing: 0, errors: [listError] }

  const existingWebhooks = Array.isArray(existing) ? existing as Array<{ id?: number | string; topic?: string; delivery_url?: string }> : []

  let created = 0
  let alreadyExist = 0
  const errors: string[] = []

  for (const def of WC_WEBHOOK_DEFS) {
    const deliveryUrl = `${appUrl}${def.path}`

    const matching = existingWebhooks.filter((wh) => wh.topic === def.topic && wh.delivery_url === deliveryUrl)
    const isDuplicate = matching.length > 0
    if (isDuplicate) {
      alreadyExist++
      // o3d-hqvrp.91: an existing hook keeps the secret it was created with, so after a rotation
      // push the current one to EVERY matching hook (a store can hold duplicates for one topic and URL; a hook left on the
      // old secret would start failing silently when the grace window ends). Each failure is reported.
      for (const hook of matching) {
        if (hook.id === undefined) continue
        const { error: updateError } = await wcPut(`/webhooks/${hook.id}`, { secret })
        if (updateError) errors.push(`${def.topic}: could not update the secret on webhook ${hook.id}: ${updateError}`)
      }
      continue
    }

    const { error } = await wcPost('/webhooks', {
      name: def.name,
      topic: def.topic,
      delivery_url: deliveryUrl,
      secret,
      status: 'active',
    })
    if (error) {
      errors.push(`${def.topic}: ${error}`)
    } else {
      created++
    }
  }

  if (created > 0) {
    await logActivity({
      entityType: 'SETTING',
      tag: 'sync',
      action: 'wc_webhooks_created',
      description: `Created ${created} WooCommerce webhook(s)${alreadyExist > 0 ? `, ${alreadyExist} already existed` : ''}`,
    })
  }

  return { success: errors.length === 0, created, existing: alreadyExist, errors }
}

// ---------------------------------------------------------------------------
// Manual sync triggers
// ---------------------------------------------------------------------------

/**
 * Fetch active (enabled) WooCommerce payment gateways. Used to populate the
 * payment method dropdown in the accounting integration's payment account
 * mapping. Returns an empty list if WC is not connected or the call fails —
 * the UI will simply fall back to free-text entry or historical combos.
 */
export async function getWcActivePaymentGateways(): Promise<Array<{ id: string; title: string }>> {
  await requireSyncPermission()
  try {
    const { wcFetch } = await import('@/lib/connectors/woocommerce/api')
    const { data, error } = await wcFetch('/payment_gateways')
    if (error || !Array.isArray(data)) return []
    return (data as Array<{ id?: string; title?: string; method_title?: string; enabled?: boolean }>)
      .filter((g) => g.enabled && typeof g.id === 'string')
      .map((g) => ({ id: g.id as string, title: g.title || g.method_title || (g.id as string) }))
  } catch {
    return []
  }
}

function toSerializableResult(result: unknown): unknown {
  if (result == null) return result
  return JSON.parse(JSON.stringify(result))
}

export async function probeFxHelperPluginAction(): Promise<{
  status: 'OK' | 'NOT_INSTALLED' | 'BAD_SECRET' | 'NOT_CONFIGURED' | 'UNREACHABLE'
  httpStatus?: number
  message: string
}> {
  await requireSyncPermission()
  // The probe is a POST to the store: the producer-side hold governs it like any other write.
  const { wooFxHelperProbeShadow } = await import('@/lib/connectors/woocommerce/operator-action-seam')
  const probeShadow = await wooFxHelperProbeShadow()
  if (probeShadow) return { status: 'NOT_CONFIGURED', message: probeShadow.notice }
  const { probeFxHelperPlugin } = await import('@/lib/connectors/woocommerce/fx-rates')
  return probeFxHelperPlugin()
}

export async function pushFxRatesToWcNow(): Promise<{ success: boolean; pushed: number; supported: boolean; error?: string; shadowed?: boolean }> {
  await requireSyncPermission()
  try {
    // The FX source is Aelia: the push is disabled (Aelia owns the rates). Nothing is sent, shadowed or logged.
    const { AELIA_PUSH_DISABLED_MESSAGE, getFxRateSource } = await import('@/lib/currencies/fx-source')
    if ((await getFxRateSource()) === 'aelia') return { success: false, pushed: 0, supported: false, error: AELIA_PUSH_DISABLED_MESSAGE }
    // The producer-side hold: with it enforced and the decision SHADOW, nothing is sent and nothing is logged as pushed or failed.
    const { wooFxRatePushShadow } = await import('@/lib/connectors/woocommerce/operator-action-seam')
    const fxShadow = await wooFxRatePushShadow()
    if (fxShadow) return { success: false, pushed: 0, supported: true, shadowed: true, error: fxShadow.notice }
    const { pushCurrentFxRatesToWc } = await import('@/lib/connectors/woocommerce/fx-rates')
    const result = await pushCurrentFxRatesToWc()
    if (!result.supported) {
      return { success: false, pushed: 0, supported: false, error: result.errors[0] ?? 'FX rate push not enabled or WooCommerce not configured' }
    }
    if (result.retired) {
      const { FX_PUSH_RETIRED_MESSAGE } = await import('@/lib/connectors/woocommerce/fx-rates')
      await db.fxRatePushLog.create({ data: { connector: 'woocommerce', ratesCount: 0, status: 'SKIPPED', errorMessage: FX_PUSH_RETIRED_MESSAGE } })
      return { success: false, pushed: 0, supported: false, error: FX_PUSH_RETIRED_MESSAGE }
    }
    if (result.errors.length) {
      await db.fxRatePushLog.create({
        data: {
          connector: 'woocommerce',
          ratesCount: result.pushed,
          status: 'FAILED',
          errorMessage: result.errors.join('; ').slice(0, 500),
        },
      })
      return { success: false, pushed: result.pushed, supported: true, error: result.errors.join('; ') }
    }
    await db.fxRatePushLog.create({
      data: { connector: 'woocommerce', ratesCount: result.pushed, status: 'OK' },
    })
    await db.setting.upsert({
      where: { key: 'last_wc_fx_push_at' },
      create: { key: 'last_wc_fx_push_at', value: new Date().toISOString() },
      update: { value: new Date().toISOString() },
    })
    await logActivity({ entityType: 'SYNC', tag: 'sync', action: 'fx_rates_pushed', description: `Manually pushed ${result.pushed} FX rate(s) to WooCommerce` })
    revalidatePath('/sync')
    return { success: true, pushed: result.pushed, supported: true }
  } catch (e) {
    return { success: false, pushed: 0, supported: true, error: String(e) }
  }
}

export async function triggerManualSync(type: 'orders' | 'products' | 'stock'): Promise<{ success: boolean; result?: unknown; error?: string }> {
  await requireSyncPermission()
  try {
    if (type === 'orders') {
      const { syncNewWcOrders } = await import('@/lib/connectors/woocommerce/sync/order-import')
      const result = await syncNewWcOrders({ mode: 'manual_reconcile' })
      // The erasure backstop rides a manual reconcile too, after the order step, with its own small budget; it never fails the run.
      const { runWcErasureSweep } = await import('@/lib/connectors/woocommerce/sync/anonymisation-sweep')
      const sweep = await runWcErasureSweep()
      result.errors.push(...sweep.errors)
      return { success: true, result: toSerializableResult(result) }
    }
    if (type === 'products') {
      const { readWcProductImportDecision, WC_PRODUCT_IMPORT_DIRECTION_REFUSAL } = await import('@/lib/connectors/woocommerce/sync/product-push-gate')
      if (!(await readWcProductImportDecision()).directionImports) return { success: false, error: WC_PRODUCT_IMPORT_DIRECTION_REFUSAL }
      const { syncAllWcProducts } = await import('@/lib/connectors/woocommerce/sync/product-sync')
      const result = await syncAllWcProducts({ mode: 'manual_reconcile' })
      return { success: true, result: toSerializableResult(result) }
    }
    if (type === 'stock') {
      // Pushing every product's stock to WooCommerce can take ~a minute, which
      // exceeds the request/gateway timeout and surfaces to the user as
      // "something went wrong" even though the server completes. Run it in the
      // background (like the manual product sync) with a polled progress record,
      // and return immediately.
      const { startManualWcStockSync } = await import('@/lib/connectors/woocommerce/sync/stock-sync')
      await startManualWcStockSync()
      return {
        success: true,
        result: {
          started: true,
          message: 'Stock push started in the background — pushing all products to WooCommerce can take a minute.',
        },
      }
    }
    return { success: false, error: 'Unknown sync type' }
  } catch (e) {
    return { success: false, error: String(e) }
  }
}
