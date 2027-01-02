'use client'

import { HelpLink } from '@/components/help/help-link'
import { HELP_TOPICS } from '@/lib/help/help-topics'
import { useState, useTransition, useEffect, useCallback, useRef } from 'react'
import { getFxRateSourceSetting } from '@/app/actions/currencies'
import { useRouter, useSearchParams } from 'next/navigation'
import { Loader2, RefreshCw, Check, AlertTriangle, ArrowDownToLine, ArrowUpFromLine, Trash2, Download, CheckCircle2, Eye, EyeOff, KeyRound, Copy } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Card } from '@/components/ui/card'
import { LoadingProgress } from '@/components/ui/loading-progress'
import { useConfirmAction } from '@/components/ui/use-confirm-action'
import { useStepUpReauth, isFreshAuthFailure, type MaybeFreshAuthFailure } from '@/components/auth/use-step-up-reauth'
import { Table, TableHeader, TableBody, TableRow, TableHead, TableCell } from '@/components/ui/table'
import {
  createShoppingWebhooks,
  revokePreviousShoppingWebhookSecret,
  resetShoppingProductIdCache,
  pushShoppingFxRatesNow,
  saveShoppingConnectorCredentials,
  saveShoppingSyncSettings,
  saveShoppingStockBaseline,
  testShoppingConnectorCredentials,
  triggerShoppingManualSync,
  upsertShoppingStatusMapping,
  type ShoppingConnectorCredentials,
  type ShoppingStatusMappingRow,
  type ShoppingSyncLogRow,
  type ShoppingSyncSettings,
  type ShoppingTaxRateMappingRow,
} from '@/app/actions/shopping-sync'
import { receivedWithin, useNow } from '@/lib/react/use-now'
import { parseWcSyncOrderStatuses } from '@/lib/connectors/woocommerce/order-status-filter'
import { UnifiedTaxRateMapper } from '@/components/settings/unified-tax-rate-mapper'
import { StoreTaxRateMappingCard } from '@/components/settings/store-tax-rate-mapping-card'
import { ShopTaxMatchConfirmCard } from '@/components/settings/shop-tax-match-confirm-card'
import { useFormatDateTime } from '@/components/providers/timezone-provider'
import { StatusBadge } from '@/components/ui/status-badge'

type Props = {
  settings: ShoppingSyncSettings
  taxMappings: ShoppingTaxRateMappingRow[]
  statusMappings: ShoppingStatusMappingRow[]
  logs: ShoppingSyncLogRow[]
  taxRates: { id: string; name: string }[]
  shoppingCredentials: ShoppingConnectorCredentials
  /** ADMIN only: replace the store URL, API keys, webhook secret and erasure login. The actions re-check. */
  canManageConnection: boolean
  /** audit-wrwr: whether the active accounting connector is connected (for the unified tax mapper). */
  accountingConnected: boolean
}

// Refund state is the orthogonal refundStatus now, not a lifecycle status — a WC
// 'refunded' order maps to a lifecycle status and its refund flows through the refund
// records. So REFUNDED/PARTIALLY_REFUNDED are not offered as mapping targets.
// SHIPPED is also excluded (o3d-gz6): it must reflect a REAL dispatch (a shipment row), not a
// storefront status — mapping a WC status straight into SalesOrder.status=SHIPPED mints
// "false-SHIPPED" orders that then can't be cancelled. The server action rejects it too.
const IMS_STATUSES = [
  'DRAFT', 'PENDING_PAYMENT', 'ON_HOLD', 'PROCESSING', 'ALLOCATED', 'PICKING', 'PACKING',
  'COMPLETED', 'DELIVERED', 'CANCELLED',
]

const WC_STATUSES = ['pending', 'failed', 'on-hold', 'processing', 'completed', 'cancelled', 'refunded']

function formatSyncResult(
  type: 'orders' | 'products' | 'stock',
  result: unknown,
): { text: string; isError: boolean } {
  if (!result || typeof result !== 'object') {
    return { text: `${type} sync completed`, isError: false }
  }
  const r = result as Record<string, unknown>

  // Background-started actions (e.g. the stock push runs in after()) return a
  // {started, message} marker instead of a completed result — show the message.
  if (r.started === true) {
    return { text: typeof r.message === 'string' ? r.message : `${type} sync started`, isError: false }
  }

  if (type === 'stock') {
    const message = typeof r.message === 'string' ? r.message : ''
    const synced = Number(r.synced ?? 0)
    const matched = Number(r.matched ?? 0)
    const unmatched = Number(r.unmatched ?? 0)
    const candidates = Number(r.candidates ?? 0)
    const pushed = r.pushed === true
    const errors = Array.isArray(r.errors) ? (r.errors as string[]) : []
    const unmatchedSample = Array.isArray(r.unmatchedSkuSample) ? (r.unmatchedSkuSample as string[]) : []

    // A stock push is a FAILURE when either of these holds:
    //   (a) the result carries any entries in `errors` — stock-sync only
    //       populates this array on real faults (transport/auth/batch
    //       rejections, preflight aborts, persistence collisions, stale-
    //       mapping clears), never on benign no-op paths;
    //   (b) it had work to do (`candidates > 0`) but `pushed === false`,
    //       meaning nothing was POSTed to WooCommerce.
    // The benign no-op paths — sync disabled, no syncing warehouses, no
    // stocked SKUs — set `candidates === 0` and leave `errors` empty, so
    // they still render as neutral/info, not as errors.
    const isError = errors.length > 0 || (!pushed && candidates > 0)

    const prefix = isError ? 'Stock sync failed' : null
    const parts: string[] = [
      `${synced} synced`,
      `${matched} matched`,
      `${unmatched} unmatched`,
      `(${candidates} candidate${candidates === 1 ? '' : 's'})`,
    ]
    if (message) parts.unshift(message)
    if (unmatchedSample.length > 0) parts.push(`unmatched SKUs: ${unmatchedSample.join(', ')}`)
    if (errors.length > 0) parts.push(`errors: ${errors.join('; ')}`)
    const text = prefix ? `${prefix} — ${parts.join(' · ')}` : parts.join(' · ')
    return { text, isError }
  }

  return { text: `${type} sync completed: ${JSON.stringify(result)}`, isError: false }
}

type WcProductSyncProgress = {
  status: 'idle' | 'running' | 'done' | 'error'
  message: string
  productsProcessed: number
  productsImported: number
  productsSkipped: number
  totalProducts: number
  currentPage: number
  totalPages: number
  errors: string[]
  /** o3d-xbt: failures a re-run can never clear. Optional — a progress row written before the split has none. */
  permanentErrors?: string[]
}

function formatWcProductSyncProgress(progress: WcProductSyncProgress): { detail: string; isError: boolean } {
  const blocked = progress.permanentErrors?.length ?? 0
  if (progress.totalProducts > 0) {
    const parts = [`Imported ${progress.productsImported} of ${progress.totalProducts} products`]
    if (progress.productsSkipped > 0) parts.push(`${progress.productsSkipped} skipped`)
    if (progress.errors.length > 0) parts.push(`${progress.errors.length} errors`)
    // Worded so it does not read as "try again": a re-run is the one thing that cannot help.
    if (blocked > 0) parts.push(`${blocked} blocked (needs an operator)`)
    return { detail: parts.join(' · '), isError: progress.errors.length > 0 || blocked > 0 }
  }

  return {
    detail: progress.message || 'Preparing WooCommerce product import...',
    isError: progress.status === 'error',
  }
}

type WcStockSyncProgress = {
  status: 'idle' | 'running' | 'done' | 'error'
  message: string
  processed: number
  synced: number
  total: number
  errors: string[]
}

function formatWcStockSyncProgress(progress: WcStockSyncProgress): { detail: string; isError: boolean } {
  // The server sets a phase-specific message (Resolving… / Verifying… /
  // Pushing X of Y synced / final summary), so surface it directly.
  const isError = progress.status === 'error' || progress.errors.length > 0
  const detail = progress.message
    || (progress.total > 0 ? `Synced ${progress.synced} of ${progress.total} products` : 'Preparing WooCommerce stock push…')
  return { detail: isError && progress.errors.length > 0 ? `${detail} · ${progress.errors.length} error(s)` : detail, isError }
}

// ---------------------------------------------------------------------------
// Tabs
// ---------------------------------------------------------------------------

const TABS = [
  { id: 'connection', label: 'Connection' },
  { id: 'orders', label: 'Orders' },
  { id: 'products', label: 'Products' },
  { id: 'tax', label: 'Tax Rates' },
  { id: 'status', label: 'Status Mapping' },
  { id: 'log', label: 'Sync Log' },
] as const

type TabId = (typeof TABS)[number]['id']

/** A sync log error: one line until opened, then the whole text with a Copy button. Opens by mouse or keyboard. */
function SyncLogError({ message }: { message: string }) {
  const [copied, setCopied] = useState(false)
  function copy() {
    navigator.clipboard.writeText(message).then(() => setCopied(true), () => setCopied(false))
  }
  return (
    <details>
      <summary className="max-w-56 cursor-pointer truncate rounded-sm focus-visible:outline-2 focus-visible:outline-ring">{message}</summary>
      <p className="mt-1 whitespace-pre-wrap break-words">{message}</p>
      <Button type="button" variant="outline" size="sm" className="mt-1 h-7 text-xs" onClick={copy}>
        <Copy className="mr-1 h-3 w-3" />{copied ? 'Copied' : 'Copy error'}
      </Button>
    </details>
  )
}

function EnvOverrideNotice({ overrides }: { overrides: Record<string, string> }) {
  const entries = Object.entries(overrides)
  if (entries.length === 0) return null

  return (
    <div className="rounded-md border border-amber-300 bg-amber-50 px-3 py-2 text-xs text-amber-900">
      <div className="flex gap-2">
        <AlertTriangle className="mt-0.5 h-3.5 w-3.5 flex-none" />
        <span>
          {entries.map(([settingKey, envKey]) => `${settingKey} is overridden by ${envKey}`).join('; ')}.
          {' '}Clear the environment variable to apply changes saved here.
        </span>
      </div>
    </div>
  )
}

// ---------------------------------------------------------------------------
// onetwoInventory Helper plugin — install + FX push controls
// ---------------------------------------------------------------------------

function ErasureRequestCard({
  enabled,
  user,
  passwordSet,
  canManageConnection,
  onSave,
}: {
  enabled: boolean
  user: string
  passwordSet: boolean
  canManageConnection: boolean
  onSave: (values: { enabled: boolean; user: string; password: string }) => Promise<{ success: boolean; error?: string }>
}) {
  const [on, setOn] = useState(enabled)
  const [userName, setUserName] = useState(user)
  const [password, setPassword] = useState('')
  const [message, setMessage] = useState<{ ok: boolean; text: string } | null>(null)
  const [saving, setSaving] = useState(false)
  async function save() {
    setSaving(true)
    setMessage(null)
    try {
      const r = await onSave({ enabled: on, user: userName.trim(), password })
      setMessage(r.success ? { ok: true, text: 'Saved.' } : { ok: false, text: r.error ?? 'Could not save.' })
      if (r.success) setPassword('')
    } finally {
      setSaving(false)
    }
  }
  return (
    <Card className="p-6 space-y-3">
      <h2 className="text-base font-semibold">Storefront erasure request (Anonymise)</h2>
      <p className="text-xs text-muted-foreground">
        When on, <strong>Anonymise</strong> on a contact that has a storefront account or orders first asks WooCommerce to run its own personal-data erasure request (the o3d-privacy plugin&apos;s
        <code className="mx-1 rounded bg-muted px-1 py-0.5">erasure-api</code> module, which must be enabled on the store). The operator&apos;s click confirms the request; the customer is not emailed.
        IMS erases locally only after the storefront request completed. Off by default. Use a dedicated WordPress user with its own application password. It must pass both <em>erase_others_personal_data</em> and <em>delete_users</em>, which in WordPress means an Administrator-equivalent role (a role with only the first capability does not work), so protect this credential as shop-admin.
      </p>
      <label className="flex items-center gap-2 text-sm cursor-pointer">
        <input type="checkbox" checked={on} onChange={(e) => setOn(e.target.checked)} className="rounded border-input" />
        <span>Ask the storefront to erase on Anonymise</span>
      </label>
      {!canManageConnection && (
        <p className="text-xs text-muted-foreground">Only an administrator can change the WordPress user name and application password.</p>
      )}
      <div className="grid gap-3 sm:grid-cols-2">
        <div className="space-y-1.5">
          <Label className="text-xs">WordPress user name</Label>
          <Input value={userName} onChange={(e) => setUserName(e.target.value)} className="h-9" autoComplete="off" disabled={!canManageConnection} />
        </div>
        <div className="space-y-1.5">
          <Label className="text-xs">Application password {passwordSet ? '(set; leave blank to keep)' : ''}</Label>
          <Input type="password" value={password} onChange={(e) => setPassword(e.target.value)} className="h-9" autoComplete="new-password" disabled={!canManageConnection} />
        </div>
      </div>
      <div className="flex items-center gap-2">
        <Button onClick={save} disabled={saving}>{saving && <Loader2 className="h-4 w-4 mr-2 animate-spin" />}Save</Button>
        {message && <span className={`text-sm ${message.ok ? 'text-green-600' : 'text-destructive'}`}>{message.text}</span>}
      </div>
    </Card>
  )
}

function HelperPluginCard({
  webhookSecret,
  fxPushEnabled,
  lastFxPushAt,
  onFxPushToggle,
}: {
  webhookSecret: string
  fxPushEnabled: boolean
  lastFxPushAt: string
  onFxPushToggle: (enabled: boolean) => Promise<void>
}) {
  const formatDateTime = useFormatDateTime()
  const [pushing, setPushing] = useState(false)
  const [pushResult, setPushResult] = useState<{ ok: boolean; text: string } | null>(null)
  // The FX source switch: with 'aelia' the push is disabled (Aelia owns the rates; IMS never writes them to the store).
  const [aeliaSource, setAeliaSource] = useState(false)
  useEffect(() => {
    let cancelled = false
    getFxRateSourceSetting().then((source) => { if (!cancelled) setAeliaSource(source === 'aelia') }).catch(() => undefined)
    return () => { cancelled = true }
  }, [])

  const { ask, dialog } = useConfirmAction()

  function confirmPushNow() {
    ask({
      title: 'Push exchange rates to the store?',
      description: <p>The current IMS exchange rates are sent to WooCommerce now and replace the rates the store holds.</p>,
      confirmLabel: 'Push rates',
      run: () => void handlePushNow(),
    })
  }

  async function handlePushNow() {
    setPushing(true)
    setPushResult(null)
    try {
      const result = await pushShoppingFxRatesNow()
      if (result.success) {
        setPushResult({ ok: true, text: `Pushed ${result.pushed} rate(s)` })
      } else {
        setPushResult({ ok: false, text: result.error ?? 'Push failed' })
      }
    } catch (e) {
      setPushResult({ ok: false, text: String(e) })
    } finally {
      setPushing(false)
    }
  }

  return (
    <Card className="p-6 space-y-4">
      {dialog}
      <div>
        <h2 className="text-base font-semibold">onetwoInventory Helper plugin</h2>
        <p className="text-xs text-muted-foreground mt-1">
          Companion WordPress plugin that adds invoice download buttons to WooCommerce
          and lets IMS push FX rates into the storefront so cart conversions match the
          rates used by IMS and the accounting platform.
        </p>
      </div>

      <div className="rounded-md border bg-muted/20 p-4 space-y-3">
        <div>
          <h3 className="text-sm font-medium">1. Install the plugin</h3>
          <ol className="list-decimal pl-5 text-xs text-muted-foreground space-y-1 mt-1">
            <li>Download the plugin zip below.</li>
            <li>In WordPress admin, go to <strong>Plugins → Add New → Upload Plugin</strong>, choose the zip and click Install Now.</li>
            <li>Activate the plugin.</li>
            <li>Go to <strong>Settings → onetwoInventory</strong> and paste the webhook secret shown below as the shared secret.</li>
          </ol>
          <div className="pt-2">
            <a href="/api/woocommerce/helper-plugin" download>
              <Button variant="outline" size="sm">
                <Download className="h-3.5 w-3.5 mr-1" />
                Download plugin (.zip)
              </Button>
            </a>
          </div>
        </div>

        <div>
          <h3 className="text-sm font-medium">2. Enable FX rate push</h3>
          <p className="text-xs text-muted-foreground mt-1">
            Retired: helper plugin 1.3.0 refuses every rate push and no longer overrides Aelia&apos;s rates (Aelia is the exchange-rate master). With an older plugin, IMS sends the daily FX rates (frankfurter / ECB) after each fetch.
          </p>
          {aeliaSource && (
            <p className="text-xs text-amber-700 mt-2 dark:text-amber-300">
              Disabled: the FX source is Aelia (Settings → Accounting → FX Rates). Aelia owns the exchange rates; IMS reads them and never pushes rates to the store.
            </p>
          )}
          <div className="flex items-center gap-3 pt-2">
            <label className="flex items-center gap-2 text-sm cursor-pointer">
              <input
                type="checkbox"
                checked={fxPushEnabled}
                onChange={(e) => onFxPushToggle(e.target.checked)}
                className="rounded border-input"
                disabled={!webhookSecret || aeliaSource}
              />
              <span>Push FX rates daily</span>
            </label>
            {!webhookSecret && (
              <span className="text-xs text-amber-600">
                Generate a webhook secret in the Orders tab first — the same secret is used to sign FX pushes.
              </span>
            )}
          </div>
          <div className="flex items-center gap-2 pt-3">
            <Button variant="outline" size="sm" onClick={confirmPushNow} disabled={pushing || !fxPushEnabled || aeliaSource}>
              {pushing ? <Loader2 className="h-3.5 w-3.5 mr-1 animate-spin" /> : <RefreshCw className="h-3.5 w-3.5 mr-1" />}
              Push Now
            </Button>
            {lastFxPushAt && (
              <span className="text-xs text-muted-foreground">
                Last push: {formatDateTime(lastFxPushAt)}
              </span>
            )}
            {pushResult && (
              <span className={`text-xs ${pushResult.ok ? 'text-green-600' : 'text-destructive'}`}>
                {pushResult.text}
              </span>
            )}
          </div>
        </div>
      </div>
    </Card>
  )
}

// ---------------------------------------------------------------------------
// Webhook Secret Field — auto-generate, show once, then mask
// ---------------------------------------------------------------------------

function generateSecret(): string {
  const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789'
  let result = ''
  const arr = new Uint8Array(48)
  crypto.getRandomValues(arr)
  for (let i = 0; i < 48; i++) result += chars[arr[i] % chars.length]
  return result
}

function WebhookSecretField({
  value,
  onChange,
  hadSecretOnLoad,
  canManageConnection,
  onSave,
  onRevokePrevious,
}: {
  value: string
  onChange: (v: string) => void
  hadSecretOnLoad: boolean
  canManageConnection: boolean
  onSave: (secret: string) => Promise<void>
  onRevokePrevious: () => Promise<{ success: boolean; error?: string }>
}) {
  // freshlyGenerated tracks whether the user just generated a secret in this session
  const [freshlyGenerated, setFreshlyGenerated] = useState(false)
  const [showSecret, setShowSecret] = useState(false)
  const [copied, setCopied] = useState(false)
  const [saving, setSaving] = useState(false)
  const [setupingWebhooks, setSetupingWebhooks] = useState(false)
  const [webhookResult, setWebhookResult] = useState<string | null>(null)
  const [webhookError, setWebhookError] = useState(false)
  const [revoking, setRevoking] = useState(false)
  const [revokeResult, setRevokeResult] = useState<{ text: string; isError: boolean } | null>(null)
  // A configured secret is never sent to the client, so presence comes from the
  // load-time flag; `value` is only non-empty when freshly generated this session.
  const hasSecret = !!value || hadSecretOnLoad

  const { ask, dialog } = useConfirmAction()

  function handleGenerateClick() {
    if (!value && !hadSecretOnLoad) {
      void handleGenerate()
      return
    }
    ask({
      title: 'Replace the webhook secret?',
      description: <p>A new secret replaces the current one and is saved at once. The old one keeps working for a limited time: run &quot;Setup Webhooks in WooCommerce&quot; afterwards so the store signs with the new one.</p>,
      confirmLabel: 'Replace secret',
      destructive: true,
      run: () => void handleGenerate(),
    })
  }

  async function handleGenerate() {
    const secret = generateSecret()
    onChange(secret)
    setFreshlyGenerated(true)
    setShowSecret(true)
    setCopied(false)
    // Auto-save immediately so WC can verify against the stored secret
    setSaving(true)
    try { await onSave(secret) } finally { setSaving(false) }
  }

  async function handleSetupWebhooks() {
    setSetupingWebhooks(true)
    setWebhookResult(null)
    setWebhookError(false)
    try {
      const result = await createShoppingWebhooks()
      if (result.success) {
        const parts: string[] = []
        if (result.created > 0) parts.push(`Created ${result.created} webhook(s)`)
        if (result.existing > 0) parts.push(`${result.existing} already existed`)
        setWebhookResult(parts.join(', ') || 'All webhooks are up to date')
      } else {
        setWebhookError(true)
        setWebhookResult(result.errors.join('; ') || 'Failed to create webhooks')
      }
    } catch (e) {
      setWebhookError(true)
      setWebhookResult(String(e))
    } finally {
      setSetupingWebhooks(false)
    }
  }

  async function handleRevokePrevious() {
    if (!window.confirm('Revoke the previous webhook secret now? Webhooks that still sign with the old secret will be refused immediately. Run "Setup Webhooks in WooCommerce" first if you have not, unless the old secret leaked.')) return
    setRevoking(true)
    setRevokeResult(null)
    try {
      const result = await onRevokePrevious()
      setRevokeResult(result.success ? { text: 'The previous secret is revoked.', isError: false } : { text: result.error ?? 'Could not revoke the previous secret.', isError: true })
    } catch (e) {
      setRevokeResult({ text: String(e), isError: true })
    } finally {
      setRevoking(false)
    }
  }

  function handleCopy() {
    navigator.clipboard.writeText(value)
    setCopied(true)
    setTimeout(() => setCopied(false), 2000)
  }

  return (
    <div className="space-y-2 rounded-md border border-border bg-muted/20 p-4">
      {dialog}
      <div className="flex items-center gap-2">
        <KeyRound className="h-4 w-4 text-muted-foreground" />
        <Label className="font-medium">Webhook Secret</Label>
      </div>
      <p className="text-xs text-muted-foreground">
        Webhooks let WooCommerce push new orders to One Two Inventory in real-time, instead of
        waiting for a polling interval. The secret is a shared key used to verify that incoming
        webhook requests genuinely come from your WooCommerce store and haven&apos;t been tampered with.
      </p>
      <p className="text-xs text-muted-foreground">
        The same <code className="rounded bg-muted px-1 py-0.5">wc_webhook_secret</code> is also used by the
        OneTwoInventory Helper plugin to sign customer-visible invoice PDF download requests. Paste this exact value in
        WooCommerce Admin - Settings - OneTwoInventory Helper; rotating the secret requires updating both IMS and WordPress.
      </p>
      <div className="text-xs text-muted-foreground space-y-1">
        <p className="font-medium text-foreground/70">Create these webhooks in WooCommerce → Settings → Advanced → Webhooks:</p>
        <table className="text-xs w-full max-w-lg">
          <thead><tr className="text-left"><th className="pr-3 pb-0.5 font-medium">Topic</th><th className="pr-3 pb-0.5 font-medium">Delivery URL</th></tr></thead>
          <tbody>
            <tr><td className="pr-3 py-0.5">Order created</td><td className="py-0.5"><code className="bg-muted px-1 rounded">/api/webhooks/shopping/woocommerce/orders</code></td></tr>
            <tr><td className="pr-3 py-0.5">Order updated</td><td className="py-0.5"><code className="bg-muted px-1 rounded">/api/webhooks/shopping/woocommerce/orders</code></td></tr>
            <tr><td className="pr-3 py-0.5">Product updated</td><td className="py-0.5"><code className="bg-muted px-1 rounded">/api/webhooks/shopping/woocommerce/products</code></td></tr>
          </tbody>
        </table>
        <p>Use the same secret for all webhooks. The product webhook is only needed if product sync is enabled. Refunds are handled automatically via order updates.</p>
        {hasSecret && (
          <div className="flex items-center gap-2 pt-1">
            <Button variant="outline" size="sm" onClick={handleSetupWebhooks} disabled={setupingWebhooks}>
              {setupingWebhooks ? <Loader2 className="h-3.5 w-3.5 mr-1 animate-spin" /> : <RefreshCw className="h-3.5 w-3.5 mr-1" />}
              {setupingWebhooks ? 'Setting up…' : 'Setup Webhooks in WooCommerce'}
            </Button>
            {webhookResult && (
              <span className={`text-xs ${webhookError ? 'text-destructive' : 'text-green-600'}`}>{webhookResult}</span>
            )}
          </div>
        )}
      </div>

      {hasSecret ? (
        <div className="space-y-2">
          <div className="flex items-center gap-2">
            <code className="flex-1 rounded border bg-background px-3 py-1.5 text-xs font-mono max-w-md truncate select-all">
              {showSecret ? value : '••••••••••••••••••••••••••••••••'}
            </code>
            {/* Only allow reveal if freshly generated in this session */}
            {freshlyGenerated && (
              <Button variant="ghost" size="icon" className="h-7 w-7" onClick={() => setShowSecret(!showSecret)} title={showSecret ? 'Hide' : 'Reveal'}>
                {showSecret ? <EyeOff className="h-3.5 w-3.5" /> : <Eye className="h-3.5 w-3.5" />}
              </Button>
            )}
            {freshlyGenerated && showSecret && (
              <Button variant="ghost" size="icon" className="h-7 w-7" onClick={handleCopy} title="Copy">
                {copied ? <Check className="h-3.5 w-3.5 text-green-600" /> : <Copy className="h-3.5 w-3.5" />}
              </Button>
            )}
          </div>
          {freshlyGenerated && (
            <p className="text-xs text-amber-600 font-medium">
              Copy this secret now and paste it into WooCommerce — it won&apos;t be shown again after you leave this page.
            </p>
          )}
          {!freshlyGenerated && hadSecretOnLoad && (
            <p className="text-xs text-muted-foreground">
              {canManageConnection
                ? 'A webhook secret is configured. The secret cannot be revealed — regenerate if you need a new one.'
                : 'A webhook secret is configured. Only an administrator can replace or revoke it.'}
            </p>
          )}
          {canManageConnection && (<>
          <Button variant="outline" size="sm" onClick={handleGenerateClick} disabled={saving}>
            {saving ? <Loader2 className="h-3.5 w-3.5 mr-1 animate-spin" /> : <KeyRound className="h-3.5 w-3.5 mr-1" />}
            {saving ? 'Saving...' : 'Regenerate Secret'}
          </Button>
          <div className="flex items-center gap-2">
            <Button variant="outline" size="sm" onClick={handleRevokePrevious} disabled={revoking}>
              {revoking ? <Loader2 className="h-3.5 w-3.5 mr-1 animate-spin" /> : <KeyRound className="h-3.5 w-3.5 mr-1" />}
              {revoking ? 'Revoking...' : 'Revoke previous secret now'}
            </Button>
            <span className="text-xs text-muted-foreground">After a rotation the old secret stays valid for 48 hours. Use this if the old secret leaked.</span>
            {revokeResult && (
              <span className={`text-xs ${revokeResult.isError ? 'text-destructive' : 'text-green-600'}`}>{revokeResult.text}</span>
            )}
          </div>
          </>)}
        </div>
      ) : !canManageConnection ? (
        <p className="text-xs text-muted-foreground">No webhook secret is configured. Only an administrator can generate one.</p>
      ) : (
        <div className="space-y-2">
          <p className="text-xs text-muted-foreground">
            No webhook secret configured. Generate one and paste it into WooCommerce → Settings → Advanced → Webhooks.
          </p>
          <Button variant="outline" size="sm" onClick={handleGenerateClick} disabled={saving}>
            {saving ? <Loader2 className="h-3.5 w-3.5 mr-1 animate-spin" /> : <KeyRound className="h-3.5 w-3.5 mr-1" />}
            {saving ? 'Saving...' : 'Generate Secret'}
          </Button>
        </div>
      )}

      <p className="text-xs text-muted-foreground">
        Webhook URL: <code className="bg-muted px-1 rounded">/api/webhooks/shopping/woocommerce/orders</code>
      </p>
    </div>
  )
}

export function SyncClient({ settings: init, statusMappings, logs, shoppingCredentials, canManageConnection, accountingConnected }: Props) {
  const router = useRouter()
  const formatDateTime = useFormatDateTime()
  const { promptReauth, stepUpDialog } = useStepUpReauth()

  // audit-ohou: prompt step-up re-auth + retry once when a gated save returns the
  // fresh_auth_required failure (the same 15-min gate that hit onboarding).
  async function withStepUp<T extends MaybeFreshAuthFailure>(run: () => Promise<T>): Promise<T> {
    const result = await run()
    if (isFreshAuthFailure(result) && (await promptReauth())) {
      return run()
    }
    return result
  }
  const [isPending, startTransition] = useTransition()
  const { ask, dialog } = useConfirmAction()
  const [s, setS] = useState(init)
  const [saved, setSaved] = useState(false)
  const [baselineText, setBaselineText] = useState(init.wc_stock_baseline_at ?? '')
  // router.refresh() (after a rebind, say) hands down a new `init`; the field follows the server value, never a stale one.
  const [baselineSeen, setBaselineSeen] = useState(init.wc_stock_baseline_at ?? '')
  if (baselineSeen !== (init.wc_stock_baseline_at ?? '')) {
    setBaselineSeen(init.wc_stock_baseline_at ?? '')
    setBaselineText(init.wc_stock_baseline_at ?? '')
  }
  // The server-side value of the stock-push toggle. Ticking the checkbox only
  // mutates local state (`s`), but the manual push runs against the SAVED
  // setting — pushing with an unsaved toggle is guaranteed to no-op on the
  // server gate, so the button blocks until Save Settings has persisted it.
  // Resynced from the prop during render (React's derived-state adjustment
  // pattern) so an out-of-band save (another tab/session) followed by
  // router.refresh() doesn't leave the button falsely blocked.
  const serverStockSyncEnabled = init.wc_stock_sync_enabled === 'true'
  const [savedStockSyncEnabled, setSavedStockSyncEnabled] = useState(serverStockSyncEnabled)
  const [lastServerStockSyncEnabled, setLastServerStockSyncEnabled] = useState(serverStockSyncEnabled)
  if (lastServerStockSyncEnabled !== serverStockSyncEnabled) {
    setLastServerStockSyncEnabled(serverStockSyncEnabled)
    setSavedStockSyncEnabled(serverStockSyncEnabled)
  }
  const isStockPushUnsaved = s.wc_stock_sync_enabled === 'true' && !savedStockSyncEnabled
  const [connectionMessage, setConnectionMessage] = useState<string | null>(null)
  const [connectionError, setConnectionError] = useState(false)
  const [testingConnection, setTestingConnection] = useState(false)
  const [syncResult, setSyncResult] = useState<{ text: string; isError: boolean } | null>(null)
  const [syncingType, setSyncingType] = useState<'orders' | 'products' | 'stock' | null>(null)
  const [wcUrl, setWcUrl] = useState(shoppingCredentials.url)
  const [wcKey, setWcKey] = useState(shoppingCredentials.key)
  const [wcSecret, setWcSecret] = useState(shoppingCredentials.secret)
  const wcConfigured = !!wcUrl && !!wcKey && !!wcSecret
  const initialImportDone = s.wc_initial_import_completed === 'true'
  const now = useNow()
  const orderWebhookActive = s.wc_webhook_secret_set === 'true' && receivedWithin(s.wc_order_webhook_last_received_at, now, 24 * 60 * 60 * 1000)
  const productWebhookActive = s.wc_webhook_secret_set === 'true' && receivedWithin(s.wc_product_webhook_last_received_at, now, 24 * 60 * 60 * 1000)
  // The tax banner's link (`?show=`) opens the tab holding the shop's tax-rate links.
  const wantsTaxRates = useSearchParams().get('show') === 'shop-tax-rates'
  const [tab, setTab] = useState<TabId>(wantsTaxRates ? 'tax' : 'connection')
  const [wantedTaxRates, setWantedTaxRates] = useState(wantsTaxRates)
  if (wantsTaxRates !== wantedTaxRates) {
    setWantedTaxRates(wantsTaxRates)
    if (wantsTaxRates) setTab('tax')
  }

  // Initial import progress polling
  type InitialImportProgress = {
    status: 'idle' | 'running' | 'done' | 'error'
    message: string
    activeOrdersImported: number
    activeOrdersSkipped: number
    /** Orders a guard blocked, each recorded under Sync > Exceptions. Absent on progress saved before the field existed. */
    ordersBlocked?: number
    /** Blocked orders that need a MANUAL import (the exact store-credit check refused them); a subset of ordersBlocked. */
    manualImportOrders?: Array<{ orderNumber: string; reason: string; difference: string; tolerance: string; currency: string }>
    manualImportTotal?: number
    totalOrders: number
    currentPage: number
    totalPages: number
    errors: string[]
  }
  const [importProgress, setImportProgress] = useState<InitialImportProgress | null>(null)
  const [importStarting, setImportStarting] = useState(false)
  const pollRef = useRef<ReturnType<typeof setInterval> | null>(null)
  const [productSyncProgress, setProductSyncProgress] = useState<WcProductSyncProgress | null>(null)
  const [productSyncStarting, setProductSyncStarting] = useState(false)
  const productPollRef = useRef<ReturnType<typeof setInterval> | null>(null)
  const productSyncStartedByUserRef = useRef(false)
  const productSyncBusy = productSyncStarting || productSyncProgress?.status === 'running'
  // The server reads the SAVED direction, so an unsaved change away from IMS → WC does not enable the button yet.
  const productImportBlocked = s.wc_sync_product_direction === 'to_wc' || init.wc_sync_product_direction === 'to_wc'

  const [stockSyncProgress, setStockSyncProgress] = useState<WcStockSyncProgress | null>(null)
  const [stockSyncStarting, setStockSyncStarting] = useState(false)
  const stockPollRef = useRef<ReturnType<typeof setInterval> | null>(null)
  const stockSyncStartedByUserRef = useRef(false)
  const stockSyncBusy = stockSyncStarting || stockSyncProgress?.status === 'running'

  const stopPolling = useCallback(() => {
    if (pollRef.current) { clearInterval(pollRef.current); pollRef.current = null }
  }, [])

  const pollProgress = useCallback(async () => {
    try {
      const res = await fetch('/api/import/initial-orders')
      if (res.ok) {
        const data = await res.json() as InitialImportProgress
        setImportProgress(data)
        if (data.status === 'done' || data.status === 'error') {
          stopPolling()
          if (data.status === 'done') router.refresh()
        }
      }
    } catch { /* ignore poll errors */ }
  }, [stopPolling, router])

  const startPolling = useCallback(() => {
    stopPolling()
    pollRef.current = setInterval(pollProgress, 2000)
  }, [pollProgress, stopPolling])

  const stopProductPolling = useCallback(() => {
    if (productPollRef.current) {
      clearInterval(productPollRef.current)
      productPollRef.current = null
    }
  }, [])

  const pollProductSyncProgress = useCallback(async () => {
    try {
      const res = await fetch('/api/shopping/manual-sync?connector=woocommerce&type=products', {
        cache: 'no-store',
      })
      if (!res.ok) return

      const data = await res.json() as WcProductSyncProgress
      setProductSyncProgress(data)

      if (data.status === 'done' || data.status === 'error') {
        stopProductPolling()
        if (productSyncStartedByUserRef.current) {
          const formatted = formatWcProductSyncProgress(data)
          setSyncResult({ text: data.message || formatted.detail, isError: formatted.isError })
          productSyncStartedByUserRef.current = false
          if (data.status === 'done') router.refresh()
        }
      }
    } catch {
      // Ignore intermittent progress polling failures.
    }
  }, [router, stopProductPolling])

  const startProductPolling = useCallback(() => {
    stopProductPolling()
    productPollRef.current = setInterval(() => {
      void pollProductSyncProgress()
    }, 2000)
  }, [pollProductSyncProgress, stopProductPolling])

  const stopStockPolling = useCallback(() => {
    if (stockPollRef.current) {
      clearInterval(stockPollRef.current)
      stockPollRef.current = null
    }
  }, [])

  const pollStockSyncProgress = useCallback(async () => {
    try {
      const res = await fetch('/api/shopping/manual-sync?connector=woocommerce&type=stock', {
        cache: 'no-store',
      })
      if (!res.ok) return
      const data = await res.json() as WcStockSyncProgress
      setStockSyncProgress(data)
      if (data.status === 'done' || data.status === 'error') {
        stopStockPolling()
        if (stockSyncStartedByUserRef.current) {
          const formatted = formatWcStockSyncProgress(data)
          setSyncResult({ text: data.message || formatted.detail, isError: formatted.isError })
          stockSyncStartedByUserRef.current = false
          if (data.status === 'done') router.refresh()
        }
      }
    } catch {
      // Ignore intermittent progress polling failures.
    }
  }, [router, stopStockPolling])

  const startStockPolling = useCallback(() => {
    stopStockPolling()
    stockPollRef.current = setInterval(() => {
      void pollStockSyncProgress()
    }, 2000)
  }, [pollStockSyncProgress, stopStockPolling])

  // Check progress on mount if not completed yet
  useEffect(() => {
    if (wcConfigured && !initialImportDone) {
      // eslint-disable-next-line react-hooks/set-state-in-effect -- mount poll: the fetch is awaited, so state is only set after the response, never synchronously in the effect
      pollProgress().then((/* void */) => {
        // If running, start polling
      })
    }
    return stopPolling
  }, [wcConfigured, initialImportDone, pollProgress, stopPolling])

  useEffect(() => {
    if (!wcConfigured) return undefined
    // eslint-disable-next-line react-hooks/set-state-in-effect -- mount poll: the fetch is awaited, so state is only set after the response, never synchronously in the effect
    void pollProductSyncProgress()
    return stopProductPolling
  }, [pollProductSyncProgress, stopProductPolling, wcConfigured])

  // Start polling when import is running
  useEffect(() => {
    if (importProgress?.status === 'running' && !pollRef.current) {
      startPolling()
    }
  }, [importProgress?.status, startPolling])

  useEffect(() => {
    if (productSyncProgress?.status === 'running' && !productPollRef.current) {
      startProductPolling()
    }
  }, [productSyncProgress?.status, startProductPolling])

  useEffect(() => {
    if (!wcConfigured) return undefined
    // eslint-disable-next-line react-hooks/set-state-in-effect -- mount poll: the fetch is awaited, so state is only set after the response, never synchronously in the effect
    void pollStockSyncProgress()
    return stopStockPolling
  }, [pollStockSyncProgress, stopStockPolling, wcConfigured])

  useEffect(() => {
    if (stockSyncProgress?.status === 'running' && !stockPollRef.current) {
      startStockPolling()
    }
  }, [stockSyncProgress?.status, startStockPolling])

  async function handleStartInitialImport() {
    setImportStarting(true)
    try {
      const res = await fetch('/api/import/initial-orders', { method: 'POST' })
      if (res.ok) {
        setImportProgress({ status: 'running', message: 'Starting\u2026', activeOrdersImported: 0, activeOrdersSkipped: 0, totalOrders: 0, currentPage: 0, totalPages: 0, errors: [] })
        startPolling()
      }
    } finally {
      setImportStarting(false)
    }
  }

  async function handleProductSync() {
    setSyncResult(null)
    setProductSyncStarting(true)
    productSyncStartedByUserRef.current = true
    setProductSyncProgress({
      status: 'running',
      message: 'Starting WooCommerce product import...',
      productsProcessed: 0,
      productsImported: 0,
      productsSkipped: 0,
      totalProducts: 0,
      currentPage: 0,
      totalPages: 0,
      errors: [],
    })

    try {
      const response = await fetch('/api/shopping/manual-sync', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ connector: 'woocommerce', type: 'products' }),
      })

      const data = await response.json() as { success?: boolean; error?: string }
      if (!response.ok || !data.success) {
        productSyncStartedByUserRef.current = false
        setProductSyncProgress(null)
        setSyncResult({
          text: `Error: ${data.error ?? `Request failed (${response.status})`}`,
          isError: true,
        })
        return
      }

      await pollProductSyncProgress()
      startProductPolling()
    } catch (error) {
      productSyncStartedByUserRef.current = false
      setProductSyncProgress(null)
      setSyncResult({
        text: `Error: ${error instanceof Error ? error.message : String(error)}`,
        isError: true,
      })
    } finally {
      setProductSyncStarting(false)
    }
  }

  async function handleStockSync() {
    // Belt-and-braces behind the disabled button: the server gate reads the
    // SAVED setting, so a push with an unsaved toggle can only no-op.
    if (isStockPushUnsaved) {
      setSyncResult({
        text: 'Stock push is still disabled on the server — click "Save Settings" first, then push.',
        isError: true,
      })
      return
    }
    setSyncResult(null)
    setStockSyncStarting(true)
    stockSyncStartedByUserRef.current = true
    setStockSyncProgress({
      status: 'running',
      message: 'Starting WooCommerce stock push…',
      processed: 0,
      synced: 0,
      total: 0,
      errors: [],
    })

    try {
      const response = await fetch('/api/shopping/manual-sync', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ connector: 'woocommerce', type: 'stock' }),
      })

      const data = await response.json() as { success?: boolean; error?: string }
      if (!response.ok || !data.success) {
        stockSyncStartedByUserRef.current = false
        setStockSyncProgress(null)
        setSyncResult({
          text: `Error: ${data.error ?? `Request failed (${response.status})`}`,
          isError: true,
        })
        return
      }

      await pollStockSyncProgress()
      startStockPolling()
    } catch (error) {
      stockSyncStartedByUserRef.current = false
      setStockSyncProgress(null)
      setSyncResult({
        text: `Error: ${error instanceof Error ? error.message : String(error)}`,
        isError: true,
      })
    } finally {
      setStockSyncStarting(false)
    }
  }

  function handleSaveConnection() {
    setConnectionMessage(null)
    setConnectionError(false)
    startTransition(async () => {
      const credentialResult = await withStepUp(() => saveShoppingConnectorCredentials(wcUrl.trim(), wcKey.trim(), wcSecret.trim()))
      if (!credentialResult.success) {
        setConnectionError(true)
        setConnectionMessage(credentialResult.error ?? 'Failed to save connector settings.')
        return
      }
      router.refresh()
      setConnectionMessage(credentialResult.message ?? 'Connection verified and saved.')
    })
  }

  async function handleTestConnection() {
    setConnectionMessage(null)
    setConnectionError(false)
    setTestingConnection(true)
    try {
      const result = await testShoppingConnectorCredentials(wcUrl.trim(), wcKey.trim(), wcSecret.trim())
      if (!result.success) {
        setConnectionError(true)
        setConnectionMessage(result.error ?? 'Connection test failed.')
        return
      }
      setConnectionMessage(result.message ?? 'Connection test passed.')
      router.refresh()
    } finally {
      setTestingConnection(false)
    }
  }

  function handleSaveBaseline() {
    startTransition(async () => {
      const result = await withStepUp(() => saveShoppingStockBaseline(baselineText.trim()))
      if (!result.success) {
        setSyncResult({ text: `Error: ${result.error ?? 'Failed to save the stock baseline.'}`, isError: true })
        return
      }
      setSyncResult({ text: baselineText.trim() === '' ? 'Stock baseline cleared.' : 'Stock baseline saved.', isError: false })
      router.refresh()
    })
  }

  function handleSaveSettings() {
    setSaved(false)
    startTransition(async () => {
      // A non-administrator does not send the connection fields back: a stale echo of one would count as a change.
      const { wc_webhook_secret, wc_erasure_api_user, wc_erasure_api_password, ...ordinary } = s
      const values = canManageConnection ? { ...ordinary, wc_webhook_secret, wc_erasure_api_user, wc_erasure_api_password } : ordinary
      const settingsResult = await withStepUp(() => saveShoppingSyncSettings(values))
      if (!settingsResult.success) {
        setSyncResult({ text: `Error: ${settingsResult.error ?? 'Failed to save sync settings.'}`, isError: true })
        return
      }
      setSavedStockSyncEnabled(s.wc_stock_sync_enabled === 'true')
      router.refresh()
      setSyncResult(null)
      setSaved(true)
      setTimeout(() => setSaved(false), 2000)
    })
  }

  function handleSync(type: 'orders' | 'products' | 'stock') {
    if (type === 'products') {
      void handleProductSync()
      return
    }
    if (type === 'stock') {
      void handleStockSync()
      return
    }

    setSyncResult(null)
    setSyncingType(type)
    startTransition(async () => {
      const result = await triggerShoppingManualSync(type)
      setSyncingType(null)
      if (result.success) {
        // formatSyncResult inspects the payload for in-band failure
        // signals (errors[], pushed=false + candidates>0) and flips
        // `isError` accordingly. A resolved server-action call with a
        // failed push is NOT a UI success.
        setSyncResult(formatSyncResult(type, result.result))
        router.refresh()
      } else {
        setSyncResult({ text: `Error: ${result.error}`, isError: true })
      }
    })
  }

  function handleResetWcIdCache() {
    setSyncResult(null)
    startTransition(async () => {
      const result = await resetShoppingProductIdCache()
      setSyncResult({
        text: `Reset cached WC product IDs — ${result.wipedMappings} mapping(s) cleared`,
        isError: false,
      })
      router.refresh()
    })
  }

  function confirmReimport() {
    ask({
      title: 'Re-import active orders?',
      description: <p>IMS reads the active orders from WooCommerce again and creates sales orders for those it does not hold yet, which can reserve stock.</p>,
      confirmLabel: 'Re-import',
      run: () => void handleStartInitialImport(),
    })
  }

  function confirmProductSync() {
    ask({
      title: 'Sync products now?',
      description: <p>IMS reads products from WooCommerce and creates or updates IMS products from them, which can overwrite product details in IMS. This button does not send IMS product data to the store.</p>,
      confirmLabel: 'Sync products',
      run: () => handleSync('products'),
    })
  }

  function confirmStockPush() {
    ask({
      title: 'Push stock to WooCommerce now?',
      description: <p>The available quantity of every matched product is sent to the store and replaces the stock figures there.</p>,
      confirmLabel: 'Push stock',
      run: () => handleSync('stock'),
    })
  }

  function confirmResetWcIdCache() {
    ask({
      title: 'Reset cached product IDs?',
      description: <p>IMS forgets the WooCommerce product ID of every product. An ID is found again by SKU only when a later sync reaches that product: a stock push (if stock push is on) for the products it sends, and product sync for products that have changed in WooCommerce. Until then the product has no ID. A stock push that is running stops. Nothing changes in WooCommerce.</p>,
      confirmLabel: 'Reset IDs',
      destructive: true,
      run: handleResetWcIdCache,
    })
  }

  function handleStatusMappingChange(externalStatus: string, imsStatus: string) {
    startTransition(async () => {
      await upsertShoppingStatusMapping(externalStatus, imsStatus)
      router.refresh()
    })
  }

  // Parsed by the SAME function the importer uses, so what the checkboxes show
  // and what gets fetched cannot disagree — including the empty case, which the
  // old inline JSON.parse rendered as "nothing ticked" while the fetch read it
  // as "every status".
  const orderStatuses = parseWcSyncOrderStatuses(s.wc_sync_order_statuses)
  const noOrderStatusesSelected = orderStatuses.length === 0

  // Only show non-connection tabs when WC is configured
  const visibleTabs = wcConfigured ? TABS : TABS.filter((t) => t.id === 'connection')

  return (
    <div className="space-y-4">
      {stepUpDialog}
      {dialog}
      {/* Tab bar */}
      <div className="flex gap-1 border-b border-border">
        {visibleTabs.map((t) => (
          <button
            key={t.id}
            type="button"
            onClick={() => setTab(t.id)}
            className={`px-3 py-2 text-sm font-medium transition-colors relative ${
              tab === t.id
                ? 'text-foreground'
                : 'text-muted-foreground hover:text-foreground'
            }`}
          >
            {t.label}
            {tab === t.id && (
              <span className="absolute inset-x-0 -bottom-px h-0.5 bg-primary rounded-full" />
            )}
          </button>
        ))}
        <HelpLink target={HELP_TOPICS.woocommerce} className="ml-auto" />
      </div>

      {/* Connection tab */}
      {tab === 'connection' && (
        <div className="space-y-6">
        <Card className="p-6 space-y-4">
          <h2 className="text-base font-semibold">Connection</h2>
          <p className="text-xs text-muted-foreground">
            {canManageConnection
              ? 'Enter your WooCommerce store URL and REST API credentials. Generate API keys in WooCommerce → Settings → Advanced → REST API.'
              : 'Only an administrator can change the WooCommerce store URL and API keys.'}
          </p>
          <EnvOverrideNotice overrides={shoppingCredentials.envOverrides} />
          {!canManageConnection && (
            <div className="space-y-1 text-sm">
              <p>Store URL: <span className="font-mono">{wcUrl || 'not set'}</span></p>
              <p>Consumer Key: {wcKey ? 'Configured' : 'Not set'}</p>
              <p>Consumer Secret: {wcSecret ? 'Configured' : 'Not set'}</p>
            </div>
          )}
          {canManageConnection && <div className="grid grid-cols-1 gap-3 max-w-lg">
            <div className="space-y-1.5">
              <Label>Store URL</Label>
              <Input
                data-testid="wc-url-input"
                value={wcUrl}
                onChange={(e) => setWcUrl(e.target.value)}
                placeholder="https://yourstore.com"
                className="h-9 text-sm font-mono"
              />
            </div>
            <div className="space-y-1.5">
              <Label>Consumer Key</Label>
              <Input value={wcKey} onChange={(e) => setWcKey(e.target.value)} placeholder="ck_..." className="h-9 text-sm font-mono" />
            </div>
            <div className="space-y-1.5">
              <Label>Consumer Secret</Label>
              <Input type="password" value={wcSecret} onChange={(e) => setWcSecret(e.target.value)} placeholder="cs_..." className="h-9 text-sm font-mono" />
            </div>
          </div>}
          {wcConfigured && (
            <p className="text-xs text-green-600 flex items-center gap-1"><Check className="h-3 w-3" />Connected to {wcUrl}</p>
          )}
          {shoppingCredentials.connectionTest.status !== 'never' && (
            <p className="text-xs text-muted-foreground">
              Last connection test: <StatusBadge domain="connectionTest" status={shoppingCredentials.connectionTest.status} size="sm" />
              {shoppingCredentials.connectionTest.testedAt ? ` at ${formatDateTime(shoppingCredentials.connectionTest.testedAt)}` : ''}
              {shoppingCredentials.connectionTest.message ? ` — ${shoppingCredentials.connectionTest.message}` : ''}
            </p>
          )}
          {canManageConnection && <div className="flex items-center gap-2 pt-2">
            <Button variant="outline" onClick={handleTestConnection} disabled={isPending || testingConnection}>
              {testingConnection ? <Loader2 className="h-4 w-4 mr-2 animate-spin" /> : <RefreshCw className="h-4 w-4 mr-2" />}Test Connection
            </Button>
            <Button onClick={handleSaveConnection} disabled={isPending || testingConnection}>
              {isPending && <Loader2 className="h-4 w-4 mr-2 animate-spin" />}Save Connection
            </Button>
            {connectionMessage && (
              <span className={`text-sm ${connectionError ? 'text-destructive' : 'text-green-600'}`}>
                {connectionMessage}
              </span>
            )}
          </div>}
        </Card>

        {wcConfigured && (
          <ErasureRequestCard
            enabled={s.wc_erasure_request_enabled === 'true'}
            user={s.wc_erasure_api_user}
            passwordSet={s.wc_erasure_api_password_set === 'true'}
            canManageConnection={canManageConnection}
            onSave={async ({ enabled, user, password }) => {
              const r = await withStepUp(() => saveShoppingSyncSettings({
                wc_erasure_request_enabled: enabled ? 'true' : 'false',
                ...(canManageConnection ? { wc_erasure_api_user: user } : {}),
                ...(password ? { wc_erasure_api_password: password } : {}),
              }))
              if (r.success) setS({ ...s, wc_erasure_request_enabled: enabled ? 'true' : 'false', wc_erasure_api_user: user, wc_erasure_api_password_set: password || s.wc_erasure_api_password_set === 'true' ? 'true' : 'false' })
              return { success: r.success, error: 'error' in r ? (r as { error?: string }).error : undefined }
            }}
          />
        )}

        {wcConfigured && (
          <HelperPluginCard
            webhookSecret={s.wc_webhook_secret_set === 'true' ? 'configured' : ''}
            fxPushEnabled={s.wc_fx_push_enabled === 'true'}
            lastFxPushAt={s.last_wc_fx_push_at}
            onFxPushToggle={async (enabled) => {
              setS({ ...s, wc_fx_push_enabled: enabled ? 'true' : 'false' })
              await withStepUp(() => saveShoppingSyncSettings({ wc_fx_push_enabled: enabled ? 'true' : 'false' }))
            }}
          />
        )}
        </div>
      )}

      {/* Orders tab */}
      {tab === 'orders' && wcConfigured && (
        <div className="space-y-6">
          {/* Import Active Orders */}
          <Card className="p-6 space-y-4">
            <h2 className="text-base font-semibold">Import Active Orders</h2>
            {initialImportDone ? (
              <div className="flex items-center gap-2 text-green-600">
                <CheckCircle2 className="h-4 w-4" />
                <span className="text-sm">Active order import completed</span>
              </div>
            ) : importProgress?.status === 'running' ? (
              <div className="space-y-3">
                <p className="text-sm text-muted-foreground">{importProgress.message}</p>
                {importProgress.totalPages > 0 && (
                  <div className="space-y-1">
                    <div className="w-full bg-muted rounded-full h-2 overflow-hidden">
                      <div
                        className="bg-primary h-2 rounded-full transition-all duration-300"
                        style={{ width: `${Math.min(100, (importProgress.currentPage / importProgress.totalPages) * 100)}%` }}
                      />
                    </div>
                    <p className="text-xs text-muted-foreground">
                      Page {importProgress.currentPage} / {importProgress.totalPages}
                    </p>
                  </div>
                )}
                <div className="flex flex-wrap gap-4 text-xs text-muted-foreground">
                  <span>Imported: {importProgress.activeOrdersImported}</span>
                  <span>Skipped: {importProgress.activeOrdersSkipped}</span>
                  {(importProgress.ordersBlocked ?? 0) > 0 && <span>Blocked (see Exceptions): {importProgress.ordersBlocked}</span>}
                  {importProgress.errors.length > 0 && <span className="text-destructive">Errors: {importProgress.errors.length}</span>}
                </div>
              </div>
            ) : importProgress?.status === 'done' ? (
              <div className="space-y-2">
                <div className="flex items-center gap-2 text-green-600">
                  <CheckCircle2 className="h-4 w-4" />
                  <span className="text-sm">Import completed</span>
                </div>
                <p className="text-xs text-muted-foreground">{importProgress.message}</p>
                {(importProgress.manualImportOrders?.length ?? 0) > 0 && (
                  <div className="space-y-1 text-xs">
                    <p className="font-medium">Orders that need a manual import ({importProgress.manualImportTotal ?? importProgress.manualImportOrders?.length})</p>
                    <ul className="list-disc pl-5 text-muted-foreground">
                      {importProgress.manualImportOrders?.map((o) => (
                        <li key={o.orderNumber}>#{o.orderNumber}: {o.reason}; difference {o.difference} {o.currency} (allowed {o.tolerance})</li>
                      ))}
                    </ul>
                  </div>
                )}
                <Button size="sm" variant="outline" onClick={confirmReimport} disabled={importStarting}>
                  {importStarting ? <Loader2 className="h-3 w-3 mr-1 animate-spin" /> : <RefreshCw className="h-3 w-3 mr-1" />}
                  Re-import active orders
                </Button>
              </div>
            ) : importProgress?.status === 'error' ? (
              <div className="space-y-2">
                <div className="flex items-center gap-2 text-destructive">
                  <AlertTriangle className="h-4 w-4" />
                  <span className="text-sm">Import failed</span>
                </div>
                <p className="text-xs text-muted-foreground">{importProgress.message}</p>
                <Button size="sm" onClick={handleStartInitialImport} disabled={importStarting}>
                  {importStarting ? <Loader2 className="h-3 w-3 mr-1 animate-spin" /> : <RefreshCw className="h-3 w-3 mr-1" />}
                  Retry Import
                </Button>
              </div>
            ) : (
              <div className="space-y-3">
                <p className="text-xs text-muted-foreground">
                  Import WooCommerce orders as sales orders, using the statuses selected under Order
                  Sync below{noOrderStatusesSelected ? '' : <> — currently <strong>{orderStatuses.join(', ')}</strong></>}.
                  This does not create demand data or accounting entries. Historical sales data for
                  forecasting can be imported from the Forecast page.
                </p>
                {noOrderStatusesSelected && (
                  <p className="text-xs text-destructive">
                    No import order statuses are selected under Order Sync below, so this import has
                    nothing to fetch. Tick at least one status and save before running it.
                  </p>
                )}
                <Button size="sm" onClick={handleStartInitialImport} disabled={importStarting}>
                  {importStarting ? <Loader2 className="h-3 w-3 mr-1 animate-spin" /> : <Download className="h-3 w-3 mr-1" />}
                  Import Active Orders
                </Button>
              </div>
            )}
          </Card>

          {/* Order Sync */}
          <Card className="p-6 space-y-5">
            <h2 className="text-base font-semibold">Order Sync</h2>

            <label className="flex items-center gap-3 cursor-pointer">
              <input type="checkbox" checked={s.wc_sync_enabled === 'true'} onChange={(e) => setS({ ...s, wc_sync_enabled: e.target.checked ? 'true' : 'false' })} className="rounded border-input" />
              <div>
                <span className="text-sm font-medium">Enable order sync</span>
                <p className="text-xs text-muted-foreground">Automatically import orders from WooCommerce</p>
              </div>
            </label>

            <label className="flex items-start gap-3 cursor-pointer">
              <input type="checkbox" checked={s.wc_order_divergence_detection_enabled === 'true'} onChange={(e) => setS({ ...s, wc_order_divergence_detection_enabled: e.target.checked ? 'true' : 'false' })} className="mt-1 rounded border-input" />
              <div>
                <span className="text-sm font-medium">Report orders edited in WooCommerce</span>
                <p className="text-xs text-muted-foreground">Off by default. When on, IMS compares each updated WooCommerce order with the IMS order (items, quantities, prices, shipping, discount, tax and total, with refunds taken out) and lists any difference under Sync &gt; Exceptions. It only reports: nothing is changed in IMS, WooCommerce or the warehouse.</p>
              </div>
            </label>

            <label className="flex items-start gap-3 cursor-pointer">
              <input type="checkbox" checked={s.wc_order_amendment_write_enabled === 'true'} onChange={(e) => setS({ ...s, wc_order_amendment_write_enabled: e.target.checked ? 'true' : 'false' })} className="mt-1 rounded border-input" />
              <div>
                <span className="text-sm font-medium">Act on orders reduced in WooCommerce</span>
                <p className="text-xs text-muted-foreground">Off by default; needs the report above to be on. Latest edit wins, line by line. When a PAID order is reduced in WooCommerce, IMS records the reduction through the refund path (credit note, stock released) and never edits the paid amount. When the warehouse has started picking, IMS sends nothing and raises a warehouse task instead. A paid order that is INCREASED in WooCommerce (more units, an added item, a higher price) is not changed in IMS: an operator task names the lines and the difference. Other differences stay on the exceptions list.</p>
              </div>
            </label>

            <label className="flex items-start gap-3 cursor-pointer">
              <input type="checkbox" checked={s.wc_order_amendment_unpaid_rewrite_enabled === 'true'} onChange={(e) => setS({ ...s, wc_order_amendment_unpaid_rewrite_enabled: e.target.checked ? 'true' : 'false' })} className="mt-1 rounded border-input" />
              <div>
                <span className="text-sm font-medium">Rewrite unpaid orders edited in WooCommerce</span>
                <p className="text-xs text-muted-foreground">Off by default; needs the report above to be on. When an UNPAID order is edited in WooCommerce before the warehouse picks it, IMS rewrites its lines and totals to exactly what WooCommerce shows (WooCommerce&apos;s own figures, nothing re-priced). It refuses, and lists the order under Sync &gt; Exceptions, when it cannot take the edit exactly (an unknown SKU, a tax or total that does not add up, a different currency, an order already invoiced). At or after picking it raises a warehouse task instead. A paid order is never rewritten; IMS never writes order lines or totals back to WooCommerce.</p>
              </div>
            </label>

            <label className="flex items-start gap-3 cursor-pointer">
              <input type="checkbox" checked={s.wc_ast_provider_mapping_enabled === 'true'} onChange={(e) => setS({ ...s, wc_ast_provider_mapping_enabled: e.target.checked ? 'true' : 'false' })} className="mt-1 rounded border-input" />
              <div>
                <span className="text-sm font-medium">Map couriers to tracking providers</span>
                <p className="text-xs text-muted-foreground">Off by default. When on, the tracking IMS writes to a WooCommerce order names the Advanced Shipment Tracking provider (for example royal-mail or ups) so the customer&apos;s tracking link and branding work. FedEx-labelled orders are written as FedEx and Click &amp; Drop orders as Royal Mail. A courier IMS does not know is written as before and counted in the activity log.</p>
              </div>
            </label>

            <div className="grid grid-cols-2 gap-4">
              <div className="space-y-1.5">
                <Label>Import order statuses</Label>
                <div className="flex flex-wrap gap-1.5">
                  {WC_STATUSES.map((st) => (
                    <label key={st} className="flex items-center gap-1.5 text-xs cursor-pointer bg-muted/50 rounded px-2 py-1">
                      <input type="checkbox" checked={orderStatuses.includes(st)} onChange={(e) => {
                        const next = e.target.checked ? [...orderStatuses, st] : orderStatuses.filter((s) => s !== st)
                        setS({ ...s, wc_sync_order_statuses: JSON.stringify(next) })
                      }} className="rounded border-input" />
                      {st}
                    </label>
                  ))}
                </div>
                <p className="text-xs text-muted-foreground">
                  Decides which orders IMS <strong>takes on</strong>. It applies to every import that
                  fetches orders from WooCommerce — Import Active Orders above, the polling sweep and the
                  backup reconciliation — and to orders pushed by the order webhook, which are imported
                  only if they arrive in a selected status. Reconciliation also fetches{' '}
                  <code>completed</code> so a finished order is never stranded, and customer withdrawal
                  statuses are always included.
                </p>
                <p className="text-xs text-muted-foreground">
                  An order in an unselected status is skipped, not lost: if it later moves into a
                  selected status it is imported then, and every skipped order is remembered by its
                  WooCommerce order number and re-checked every 15 minutes — so when you tick a
                  status, the orders that were skipped while it was unticked are imported within the
                  next quarter of an hour whether or not WooCommerce ever sends them again. Once IMS
                  has an order it keeps following it whatever status it moves to afterwards — this
                  setting never stops updates to an order
                  you already have.
                </p>
                {noOrderStatusesSelected && (
                  <p className="text-xs text-destructive">
                    No statuses selected — nothing will be imported, by fetch or by webhook. Tick at
                    least one status and save.
                  </p>
                )}
              </div>
              <div className="space-y-1.5">
                {/*
                  o3d-potv: this used to be an editable minutes input bound to the
                  wc_sync_interval_minutes setting, which nothing read. The sweep runs on the
                  WooCommerce Reconcile cron schedule and always did, so the field is replaced by a
                  pointer at the control that works rather than by a second copy of it. The removed
                  key is deliberately spelled without the `s.` binding form so a guard can tell a
                  gravestone from a resurrection.
                */}
                <Label>Polling cadence</Label>
                <p className="text-xs text-muted-foreground">
                  How often IMS sweeps WooCommerce is the <strong>WooCommerce Reconcile</strong>{' '}
                  schedule (daily at 04:00 unless you change it), edited in{' '}
                  <a href="/settings/system?tab=scheduler" className="underline underline-offset-2">
                    Settings → System → Scheduler
                  </a>
                  . There is no separate interval here.
                </p>
                {orderWebhookActive && (
                  <p className="text-xs text-muted-foreground">Orders are received in real-time via webhook (last received: {formatDateTime(s.wc_order_webhook_last_received_at)}), so that sweep acts only as backup reconciliation.</p>
                )}
                {s.wc_webhook_secret_set === 'true' && !orderWebhookActive && (
                  <p className="text-xs text-amber-600">Webhook secret is set but no recent order webhook has been received — the sweep is the only route orders are arriving by, at whatever cadence the WooCommerce Reconcile schedule sets.</p>
                )}
              </div>
            </div>

            <WebhookSecretField
              value={s.wc_webhook_secret}
              onChange={(v) => setS({ ...s, wc_webhook_secret: v })}
              hadSecretOnLoad={init.wc_webhook_secret_set === 'true'}
              canManageConnection={canManageConnection}
              onSave={async (secret) => {
                await withStepUp(() => saveShoppingSyncSettings({ wc_webhook_secret: secret }))
              }}
              onRevokePrevious={() => withStepUp(() => revokePreviousShoppingWebhookSecret())}
            />
            <EnvOverrideNotice
              overrides={
                s.envOverrides.wc_webhook_secret
                  ? { wc_webhook_secret: s.envOverrides.wc_webhook_secret }
                  : {}
              }
            />

            <div className="flex items-center gap-2">
              <Button size="sm" onClick={() => handleSync('orders')} disabled={isPending || !initialImportDone}>
                {syncingType === 'orders' ? <Loader2 className="h-3 w-3 mr-1 animate-spin" /> : <RefreshCw className="h-3 w-3 mr-1" />}
                Sync Orders Now
              </Button>
              {!initialImportDone && (
                <span className="text-xs text-muted-foreground">Complete initial import first</span>
              )}
              {s.last_wc_order_sync_at && (
                <span className="text-xs text-muted-foreground">Last order sweep position: {formatDateTime(s.last_wc_order_sync_at)}</span>
              )}
              {s.last_wc_order_reconcile_at && (
                <span className="text-xs text-muted-foreground">Last reconcile: {formatDateTime(s.last_wc_order_reconcile_at)}</span>
              )}
            </div>
          </Card>

          {/* Save */}
          <div className="flex items-center gap-2">
            <Button onClick={handleSaveSettings} disabled={isPending}>
              {isPending && <Loader2 className="h-4 w-4 mr-2 animate-spin" />}Save Settings
            </Button>
            {saved && <span className="text-sm text-green-600 flex items-center gap-1"><Check className="h-3 w-3" />Saved</span>}
            {syncResult && (
              <span
                data-testid="sync-result"
                data-sync-status={syncResult.isError ? 'error' : 'ok'}
                className={`text-xs ml-2 ${syncResult.isError ? 'text-red-600 font-medium' : 'text-muted-foreground'}`}
              >
                {syncResult.text}
              </span>
            )}
          </div>
        </div>
      )}

      {/* Products tab */}
      {tab === 'products' && wcConfigured && (
        <div className="space-y-6">
          {/* Product Sync */}
          <Card className="p-6 space-y-4">
            <h2 className="text-base font-semibold">Product Sync</h2>
            <label className="flex items-center gap-3 cursor-pointer">
              <input type="checkbox" checked={s.wc_sync_product_enabled === 'true'} onChange={(e) => setS({ ...s, wc_sync_product_enabled: e.target.checked ? 'true' : 'false' })} className="rounded border-input" />
              <span className="text-sm font-medium">Enable product sync</span>
            </label>
            <label className="flex items-start gap-3 cursor-pointer">
              <input type="checkbox" checked={s.product_identifier_split_enabled === 'true'} onChange={(e) => setS({ ...s, product_identifier_split_enabled: e.target.checked ? 'true' : 'false' })} className="mt-1 rounded border-input" />
              <div>
                <span className="text-sm font-medium">Split product identifiers (GTIN / MPN)</span>
                <p className="text-xs text-muted-foreground">Off by default. When on, IMS sends only a real GTIN to WooCommerce&apos;s GTIN field and the part number to the Yoast MPN field, and writes the GTIN to the warehouse EAN field and the part number to the warehouse UPC field. Applies to both connectors.</p>
              </div>
            </label>
            <div className="space-y-1">
              <Label htmlFor="wc-product-pull-excluded-skus">Never create these SKUs from WooCommerce</Label>
              <textarea
                id="wc-product-pull-excluded-skus"
                rows={4}
                value={s.wc_product_pull_excluded_skus ?? ''}
                onChange={(e) => setS({ ...s, wc_product_pull_excluded_skus: e.target.value })}
                placeholder={'One SKU per line'}
                className="w-full rounded border border-input px-2 py-1 font-mono text-xs"
              />
              <p className="text-xs text-muted-foreground">The WooCommerce product pull (and product webhook) will not create an IMS product for these SKUs. A variable product on the list is skipped with all its variations; a listed variation is skipped on its own. Matching ignores case and surrounding spaces. A product already in IMS is still updated. Takes effect on the next pull after you save.</p>
            </div>
            {s.wc_sync_product_enabled === 'true' && (
              <div className="space-y-2">
                <Label>Direction</Label>
                <div className="flex gap-3">
                  {[{ v: 'from_wc', l: 'WC → IMS', icon: ArrowDownToLine }, { v: 'to_wc', l: 'IMS → WC', icon: ArrowUpFromLine }, { v: 'both', l: 'Both ways', icon: RefreshCw }].map(({ v, l, icon: Icon }) => (
                    <label key={v} className="flex items-center gap-2 text-sm cursor-pointer">
                      <input type="radio" name="productDir" value={v} checked={s.wc_sync_product_direction === v} onChange={() => setS({ ...s, wc_sync_product_direction: v })} />
                      <Icon className="h-3 w-3" />{l}
                    </label>
                  ))}
                </div>
                <Button size="sm" onClick={confirmProductSync} disabled={isPending || productSyncBusy || productImportBlocked}>
                  {productSyncBusy ? <Loader2 className="h-3 w-3 mr-1 animate-spin" /> : <RefreshCw className="h-3 w-3 mr-1" />}
                  Sync Products Now
                </Button>
                {productImportBlocked && (
                  <p className="text-xs text-amber-600">
                    Sync Products Now reads products from WooCommerce into IMS, so it is off while the direction is IMS → WC (IMS is the product master). To import, choose WC → IMS or Both ways and save the settings.
                  </p>
                )}
                <LoadingProgress
                  active={productSyncBusy}
                  label="Syncing WooCommerce products..."
                  value={productSyncProgress?.totalProducts ? productSyncProgress.productsProcessed : undefined}
                  max={productSyncProgress?.totalProducts || undefined}
                  detail={productSyncProgress ? formatWcProductSyncProgress(productSyncProgress).detail : 'Preparing WooCommerce product import...'}
                  className="max-w-sm"
                />
                {productWebhookActive && (
                  <p className="text-xs text-muted-foreground">Primary product polling is disabled — products are updated via webhook (last received: {formatDateTime(s.wc_product_webhook_last_received_at)}). Cron only runs backup reconciliation.</p>
                )}
                {s.last_wc_product_sync_at && (
                  <p className="text-xs text-muted-foreground">Last product sweep position: {formatDateTime(s.last_wc_product_sync_at)}</p>
                )}
                {s.last_wc_product_reconcile_at && (
                  <p className="text-xs text-muted-foreground">Last product reconcile: {formatDateTime(s.last_wc_product_reconcile_at)}</p>
                )}
              </div>
            )}
          </Card>

          {/* Stock Sync */}
          <Card className="p-6 space-y-4">
            <h2 className="text-base font-semibold">Stock Sync (IMS → WC)</h2>
            <label className="flex items-center gap-3 cursor-pointer">
              <input type="checkbox" checked={s.wc_stock_sync_enabled === 'true'} onChange={(e) => setS({ ...s, wc_stock_sync_enabled: e.target.checked ? 'true' : 'false' })} className="rounded border-input" />
              <div>
                <span className="text-sm font-medium">Push stock levels to WooCommerce</span>
                <p className="text-xs text-muted-foreground">Syncs available stock from warehouses with store sync enabled</p>
              </div>
            </label>
            {s.wc_stock_sync_enabled === 'true' && (
              <div className="space-y-3">
                <label className="flex items-center gap-3 cursor-pointer">
                  <input type="checkbox" checked={s.wc_cogs_sync_enabled === 'true'} onChange={(e) => setS({ ...s, wc_cogs_sync_enabled: e.target.checked ? 'true' : 'false' })} className="rounded border-input" />
                  <div>
                    <span className="text-sm font-medium">Include COGS (Cost of Goods Sold)</span>
                    <p className="text-xs text-muted-foreground">Pushes the next FIFO unit cost to WooCommerce&apos;s native Cost of Goods Sold field</p>
                  </div>
                </label>
                <label className="flex items-center gap-3 cursor-pointer">
                  <input type="checkbox" checked={s.wc_back_in_stock_date_enabled === 'true'} onChange={(e) => setS({ ...s, wc_back_in_stock_date_enabled: e.target.checked ? 'true' : 'false' })} className="rounded border-input" />
                  <div>
                    <span className="text-sm font-medium">Include estimated back-in-stock date</span>
                    <p className="text-xs text-muted-foreground">For out-of-stock products, pushes the earliest committed supplier arrival date (never a past or undated one) as the _oti_eta_date product meta. Clears it when stock returns.</p>
                  </div>
                </label>
                <label className="flex items-center gap-3">
                  <input type="number" max={365} step={1} value={s.wc_back_in_stock_date_buffer_days ?? '3'} onChange={(e) => setS({ ...s, wc_back_in_stock_date_buffer_days: e.target.value })} className="w-20 rounded border border-input px-2 py-1 text-sm" />
                  <div>
                    <span className="text-sm font-medium">Back-in-stock buffer (days)</span>
                    <p className="text-xs text-muted-foreground">Days added to the supplier ETA before the date is shown to customers. Default 3.</p>
                  </div>
                </label>
                <div className="space-y-1">
                  <span className="text-sm font-medium">Stock baseline</span>
                  <div className="flex items-center gap-2 flex-wrap">
                    <input
                      type="text"
                      aria-label="Stock baseline (ISO timestamp with offset)"
                      placeholder="2026-06-01T09:30:00Z"
                      value={baselineText}
                      onChange={(e) => setBaselineText(e.target.value)}
                      className="w-64 rounded border border-input px-2 py-1 text-sm font-mono"
                    />
                    <Button size="sm" variant="outline" disabled={isPending || baselineText.trim() === (init.wc_stock_baseline_at ?? '')} onClick={handleSaveBaseline}>Save baseline</Button>
                  </div>
                  <p className="text-xs text-muted-foreground">When you counted or opened IMS stock for this store, as a UTC time ending in Z (or with an explicit offset such as +01:00). Completed WooCommerce orders IMS never imported that were completed before this moment stop holding back stock pushes. Saved on its own (not by Save Settings), needs a recent sign-in, and changing it makes IMS re-read all completed orders. Leave empty if unsure.</p>
                </div>
                {isStockPushUnsaved && (
                  <p className="text-xs text-amber-600">
                    Stock push is not enabled on the server yet — click Save Settings below before pushing.
                  </p>
                )}
                <div className="flex items-center gap-2 flex-wrap">
                  <Button size="sm" variant="outline" onClick={confirmStockPush} disabled={isPending || stockSyncBusy || isStockPushUnsaved}>
                    {stockSyncBusy ? <Loader2 className="h-3 w-3 mr-1 animate-spin" /> : <ArrowUpFromLine className="h-3 w-3 mr-1" />}
                    Push Stock Now
                  </Button>
                  <Button
                    data-testid="reset-wc-id-cache"
                    size="sm"
                    variant="outline"
                    onClick={confirmResetWcIdCache}
                    disabled={isPending}
                    title="Clear every cached WooCommerce product ID. Use after restoring a DB or manually editing WC settings. IDs come back only as a stock push or a product change reaches each product."
                  >
                    <Trash2 className="h-3 w-3 mr-1" />
                    Reset cached IDs
                  </Button>
                </div>
                <LoadingProgress
                  active={stockSyncBusy}
                  label="Pushing stock to WooCommerce…"
                  value={stockSyncProgress?.total ? stockSyncProgress.processed : undefined}
                  max={stockSyncProgress?.total || undefined}
                  detail={stockSyncProgress ? formatWcStockSyncProgress(stockSyncProgress).detail : 'Preparing WooCommerce stock push…'}
                  className="max-w-sm"
                />
              </div>
            )}
          </Card>

          {/* Save */}
          <div className="flex items-center gap-2">
            <Button onClick={handleSaveSettings} disabled={isPending}>
              {isPending && <Loader2 className="h-4 w-4 mr-2 animate-spin" />}Save Settings
            </Button>
            {saved && <span className="text-sm text-green-600 flex items-center gap-1"><Check className="h-3 w-3" />Saved</span>}
            {syncResult && (
              <span
                data-testid="sync-result"
                data-sync-status={syncResult.isError ? 'error' : 'ok'}
                className={`text-xs ml-2 ${syncResult.isError ? 'text-red-600 font-medium' : 'text-muted-foreground'}`}
              >
                {syncResult.text}
              </span>
            )}
          </div>
        </div>
      )}

      {/* Tax Rates tab — audit-wrwr: unified WC/accounting/IMS mapper */}
      {tab === 'tax' && (
        <div id="shop-tax-rates" className="space-y-4 scroll-mt-4">
          <ShopTaxMatchConfirmCard canConfirm={canManageConnection} />
          <StoreTaxRateMappingCard />
          <UnifiedTaxRateMapper context="settings" wcConnected={wcConfigured} accountingConnected={accountingConnected} />
        </div>
      )}

      {/* Status Mapping tab */}
      {tab === 'status' && wcConfigured && (
        <Card className="p-6 space-y-4">
          <h2 className="text-base font-semibold">Status Mapping</h2>
          <p className="text-xs text-muted-foreground">Map WooCommerce order statuses to IMS statuses. Changes are saved automatically.</p>

          <Table className="rounded-md border">
            <TableHeader className="bg-muted/50">
              <TableRow>
                <TableHead className="text-xs">WC Status</TableHead>
                <TableHead className="text-xs">IMS Status</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {statusMappings.map((m) => (
                <TableRow key={m.id}>
                  <TableCell className="font-mono text-xs">{m.externalStatus}</TableCell>
                  <TableCell>
                    <select value={m.imsStatus} onChange={(e) => handleStatusMappingChange(m.externalStatus, e.target.value)} className="h-7 rounded-md border border-input bg-background px-2 text-xs" disabled={isPending}>
                      {IMS_STATUSES.map((st) => (<option key={st} value={st}>{st}</option>))}
                    </select>
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </Card>
      )}

      {/* Sync Log tab */}
      {tab === 'log' && wcConfigured && (
        <Card className="p-6 space-y-4">
          <h2 className="text-base font-semibold">Sync Log</h2>
          {logs.length === 0 ? (
            <p className="text-sm text-muted-foreground">No sync activity yet.</p>
          ) : (
            <div className="rounded-md border max-h-[32rem] overflow-y-auto">
              <Table className="min-w-[600px]">
                <TableHeader className="bg-muted/50 sticky top-0">
                  <TableRow>
                    <TableHead className="text-xs">Time</TableHead>
                    <TableHead className="text-xs">Direction</TableHead>
                    <TableHead className="text-xs">Type</TableHead>
                    <TableHead className="text-xs">External ID</TableHead>
                    <TableHead className="text-xs">Status</TableHead>
                    <TableHead className="text-xs">Error</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {logs.map((l) => (
                    <TableRow key={l.id}>
                      <TableCell className="py-1.5 text-xs text-muted-foreground">{formatDateTime(l.createdAt, { day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit' })}</TableCell>
                      <TableCell className="py-1.5 text-xs">
                        {l.direction === 'FROM_CONNECTOR' ? <span className="text-blue-600">↓ From Store</span> : <span className="text-green-600">↑ To Store</span>}
                      </TableCell>
                      <TableCell className="py-1.5 text-xs">{l.entityType}</TableCell>
                      <TableCell className="py-1.5 text-xs font-mono">{l.externalId ?? '—'}</TableCell>
                      <TableCell className="py-1.5 text-xs">
                        <StatusBadge domain="shoppingSync" status={l.status} size="sm" />
                      </TableCell>
                      <TableCell className="py-1.5 text-xs text-destructive max-w-60 whitespace-normal align-top">
                        {l.errorMessage ? <SyncLogError message={l.errorMessage} /> : null}
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </div>
          )}
        </Card>
      )}
    </div>
  )
}
