'use client'

import { DailyBatchPreviewRefusals, DailyBatchPreviewWarnings } from './daily-batch-preview-warnings'
import { ACCOUNTING_CONNECTORS, getAccountingConnectorDefinition } from '@/lib/connectors/accounting-registry'
import { useState, useTransition, useEffect } from 'react'
import { useRouter, useSearchParams } from 'next/navigation'
import { RefreshCw, Loader2, Link2, Link2Off, ArrowUpFromLine, CheckCircle2, Plus, Trash2, AlertTriangle, Receipt, RotateCcw, ChevronLeft, ChevronRight, ChevronDown, Undo2 } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { useStepUpReauth, isFreshAuthFailure, type MaybeFreshAuthFailure } from '@/components/auth/use-step-up-reauth'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Card } from '@/components/ui/card'
import { Badge } from '@/components/ui/badge'
import { Table, TableHeader, TableBody, TableRow, TableHead, TableCell } from '@/components/ui/table'
import {
  autoLinkAccountingTaxRates,
  connectAccountingConnector,
  disconnectAccountingConnector,
  fetchAccountingTaxRates,
  reconcileSettledAccountingSyncRow,
  releaseRetiredAccountingSyncRowForLiveSale,
  retryFailedAccountingSync,
  saveAccountingConnectionSettings,
  saveAccountingSettings,
  syncAccountingAccountBalanceSnapshots,
  syncAccountingAccounts,
  testAccountingConnection,
  triggerAccountingSync,
  type AccountingConnectorId,
  type AccountingConnectorSettings,
  type AccountingSyncLogRow,
  type AccountingSyncReadiness,
} from '@/app/actions/accounting-sync'
import { accountingRetryDuplicateCaution } from '@/lib/domain/accounting/idempotency-retention'
import { RetryAllFailedDialog } from './retry-all-failed-dialog'
import { SYNC_SECTIONS } from '@/lib/domain/needs-attention/sync-sections'
import {
  refreshAccountingBatchPreview,
  type AccountingBatchPreview,
  type AccountingBatchHistoryDay,
} from '@/app/actions/accounting-batch'
import { savePaymentAccountMap } from '@/app/actions/accounting'
import { confirmXeroAccountMappingOwnership } from '@/app/actions/xero-sync'
import {
  ACCOUNT_FIELDS,
  GRIR_POSTING_SETTING_KEY,
  REVERSE_CHARGE_PURCHASE_SETTING_KEY,
  REVERSE_CHARGE_SALES_FIELD_LABEL,
  REVERSE_CHARGE_SALES_SETTING_KEY,
  SYNC_TYPE_TOGGLES,
  buildAccountingSettingsPayload,
  isFieldAvailableForConnector,
  settingKeyFor,
} from './accounting-settings-fields'
import { updateTaxRate, type TaxRateRow } from '@/app/actions/settings'
import type { IntegrationConnectionTestState } from '@/lib/integration-connection-test-gate'
import { useFormatDateTime } from '@/components/providers/timezone-provider'
import { describeSyncRowSettleability, isOperatorAssertedSettlement } from '@/lib/domain/accounting/sync-row-settlement'
import { describeDocumentIdClaim, describeLedgerStanding, documentIdText } from '@/lib/domain/accounting/ledger-standing-display'
import { SettleSyncRowControl } from './settle-sync-row-control'
import { BuildInvoiceAgainControl } from './build-invoice-again-control'
import { LedgerCheckControl } from './ledger-check-control'
import { ConfirmAssertedJournalControl } from './confirm-asserted-journal-control'
import { ResolveReliefControl } from './resolve-relief-control'
import { isJournalPayloadSyncType } from '@/lib/domain/accounting/journal-account-nets'
import { offersOperatorLedgerCheck } from '@/lib/domain/accounting/operator-ledger-check-offer'

type AccountingAccount = { id: string; externalAccountId: string; code: string | null; name: string; type: string }

type PaymentMapRow = { method: string; currency: string; accountCode: string }

export type AccountingConnectorClientProps = {
  settings: AccountingConnectorSettings & { secretMasked: boolean }
  connected: boolean
  tenantName?: string
  /** Why a stored connection is refused, when it is — see isConnected() in lib/connectors/xero/auth.ts. */
  blockedReason?: string
  /** A token row exists even though `connected` is false: Disconnect must stay on screen (o3d-9tbz). */
  hasStoredToken?: boolean
  connectionTest: IntegrationConnectionTestState
  accounts: AccountingAccount[]
  logs: AccountingSyncLogRow[]
  paymentMethodCombos: Array<{ paymentMethod: string; currency: string }>
  paymentAccountMap: string
  currencies: Array<{ code: string; name: string }>
  shoppingPaymentMethods: Array<{ id: string; title: string }>
  imsTaxRates: TaxRateRow[]
  xeroTaxRates: Array<{ taxType: string; name: string; rate: number }>
  readiness: AccountingSyncReadiness
  dailyBatchPreview: AccountingBatchPreview
  dailyBatchHistory: AccountingBatchHistoryDay[]
}


const STATUS_BADGE: Record<string, { variant: 'default' | 'secondary' | 'outline' | 'destructive'; label: string }> = {
  PENDING: { variant: 'outline', label: 'Pending' },
  PROCESSING: { variant: 'secondary', label: 'Processing' },
  SYNCED: { variant: 'default', label: 'Synced' },
  FAILED: { variant: 'destructive', label: 'Failed' },
  // o3d-psvi: CANCELLED used to fall through to the raw enum name, which is the only status on this
  // table that also carries a real posted document. A row an operator has to act on must not be the
  // one rendered least like the others.
  CANCELLED: { variant: 'secondary', label: 'Retired' },
}

// ---------------------------------------------------------------------------
// Tabs
// ---------------------------------------------------------------------------

const XERO_TABS = [
  { id: 'connection', label: 'Connection' },
  { id: 'accounts', label: 'Accounts' },
  { id: 'tax', label: 'Tax' },
  { id: 'sync', label: 'Sync' },
  { id: 'daily-batch', label: 'Daily Batch' },
] as const

type XeroTabId = (typeof XERO_TABS)[number]['id']

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function parsePaymentMap(json: string): PaymentMapRow[] {
  try {
    const map = JSON.parse(json) as Record<string, string>
    return Object.entries(map).map(([key, accountCode]) => {
      const [method, currency] = key.split(':')
      return { method, currency, accountCode }
    })
  } catch { return [] }
}

/**
 * The books lock date as read from Xero, read-only (Xero is the source of truth; it is refreshed by the daily
 * batch and by Sync Chart of Accounts). Exported for the test.
 */
export function describeBooksLockDate(
  lockDate: string | undefined,
  readAt: string | undefined,
  formatDateTime: (value: Date | string) => string,
): string {
  if (!readAt) return 'Books lock date: not read from Xero yet. It is read at the start of each daily batch and when the chart of accounts is synced.'
  const when = formatDateTime(readAt)
  return lockDate
    ? `Books locked up to ${lockDate} (read from Xero ${when}).`
    : `No books lock date set in Xero (read from Xero ${when}).`
}

function serializePaymentMap(rows: PaymentMapRow[]): string {
  const map: Record<string, string> = {}
  for (const r of rows) {
    if (r.method && r.accountCode) map[`${r.method}:${r.currency || '*'}`] = r.accountCode
  }
  return JSON.stringify(map)
}

/**
 * The types the reconcile action accepts (o3d-0m56). Kept in step with isMoneyMovingSyncType by a
 * test — a type shown here that the server refuses would be a button that only ever errors, and a
 * type missing here would hide the only exit a wedged payment row has.
 */
const MONEY_SYNC_TYPES = new Set(['INVOICE_PAYMENT', 'BILL_PAYMENT', 'PURCHASE_CREDIT_NOTE_ALLOCATION', 'CREDIT_NOTE_ALLOCATION'])

export function XeroClient({ settings: init, connected: initConnected, tenantName: initTenant, blockedReason, hasStoredToken: initHasStoredToken, connectionTest, accounts, logs, paymentMethodCombos, paymentAccountMap, currencies, shoppingPaymentMethods, imsTaxRates, xeroTaxRates: initXeroTaxRates, readiness, dailyBatchPreview: initPreview, dailyBatchHistory }: AccountingConnectorClientProps) {
  const router = useRouter()
  const formatDateTime = useFormatDateTime()
  const { promptReauth, stepUpDialog } = useStepUpReauth()

  // audit-ohou: step-up re-auth + retry once on the fresh_auth_required failure.
  async function withStepUp<T extends MaybeFreshAuthFailure>(run: () => Promise<T>): Promise<T> {
    const result = await run()
    if (isFreshAuthFailure(result) && (await promptReauth())) {
      return run()
    }
    return result
  }
  const [isPending, startTransition] = useTransition()
  const [s, setS] = useState(init)
  const [connected, setConnected] = useState(initConnected)
  // Tracks whether a token ROW exists, which is not the same question as whether the connection is
  // usable. A blocked connection is unusable but very much still stored, and the refusal tells the
  // operator to disconnect it — so the button has to stay on screen (o3d-9tbz).
  const [hasStoredToken, setHasStoredToken] = useState(initHasStoredToken ?? initConnected)
  const [tenantName, setTenantName] = useState(initTenant)
  const [clientId, setClientId] = useState(init.client_id ?? init.xero_client_id ?? '')
  const [clientSecret, setClientSecret] = useState(init.client_secret ?? init.xero_client_secret ?? '')
  const [msg, setMsg] = useState<string | null>(null)
  const [connectMsg, setConnectMsg] = useState<string | null>(null)
  const [connectMsgTone, setConnectMsgTone] = useState<'info' | 'error'>('info')
  const [syncMsg, setSyncMsg] = useState<string | null>(null)
  const [accountsMsg, setAccountsMsg] = useState<string | null>(null)
  const [accountsMsgLevel, setAccountsMsgLevel] = useState<'info' | 'warning' | 'error'>('info')
  const [connecting, setConnecting] = useState(false)
  const [savingConnection, setSavingConnection] = useState(false)
  const [testingConnection, setTestingConnection] = useState(false)
  const [syncingAccounts, setSyncingAccounts] = useState(false)
  const [syncingBalances, setSyncingBalances] = useState(false)
  const [paymentMapRows, setPaymentMapRows] = useState<PaymentMapRow[]>(() => parsePaymentMap(paymentAccountMap))
  const [xeroTaxRates, setXeroTaxRates] = useState(initXeroTaxRates)
  const [taxMappings, setTaxMappings] = useState<Record<string, string | null>>(() =>
    Object.fromEntries(imsTaxRates.map(r => [r.id, r.accountingTaxType])),
  )
  const [taxMapMsg, setTaxMapMsg] = useState<string | null>(null)
  const [savingTaxId, setSavingTaxId] = useState<string | null>(null)
  const [refreshingTaxRates, setRefreshingTaxRates] = useState(false)
  const [autoLinking, setAutoLinking] = useState(false)
  const searchParams = useSearchParams()
  // A link from the count of failed rows (`?show=`) opens the tab holding them, showing only those.
  const shownSection = searchParams.get('show')
  const wantsFailed = shownSection === SYNC_SECTIONS.failedAccounting
  const [tab, setTab] = useState<XeroTabId>(wantsFailed ? 'sync' : 'connection')
  const [logPage, setLogPage] = useState(0)
  const [failedOnly, setFailedOnly] = useState(wantsFailed)
  const [seenSection, setSeenSection] = useState(shownSection)
  if (shownSection !== seenSection) {
    setSeenSection(shownSection)
    if (wantsFailed) {
      setTab('sync')
      setFailedOnly(true)
      setLogPage(0)
    }
  }
  const [retryingId, setRetryingId] = useState<string | null>(null)
  const [retryAllOpen, setRetryAllOpen] = useState(false)
  const [reconcilingId, setReconcilingId] = useState<string | null>(null)
  /** o3d-psvi: the row whose sale is being re-checked. */
  const [releasingId, setReleasingId] = useState<string | null>(null)
  const [retryMsg, setRetryMsg] = useState<string | null>(null)
  // The panel's connector resolves through the registry, so an unknown `?connector=` falls back to
  // the first registered connector explicitly and the LABEL comes from that connector's definition.
  const requestedConnector = searchParams.get('connector')
  const connectorId: AccountingConnectorId =
    ACCOUNTING_CONNECTORS.find((connector) => connector.id === requestedConnector)?.id
    ?? ACCOUNTING_CONNECTORS[0].id
  const connectorLabel = getAccountingConnectorDefinition(connectorId).label
  // iwrm: resolve a connector-agnostic setting suffix to the active connector's
  // prefixed key (`<connector>_*`). `settings`/`s` are already keyed for
  // the active connector by the registry, so the form must read/write the same.
  const settingKey = (suffix: string) => settingKeyFor(connectorId, suffix)
  const accountFields = ACCOUNT_FIELDS.filter(f => isFieldAvailableForConnector(f, connectorId))
  const syncTypeToggles = SYNC_TYPE_TOGGLES.filter(t => isFieldAvailableForConnector(t, connectorId))
  const syncEnabledKey = settingKey('sync_enabled')
  const attachPdfKey = settingKey('sync_attach_pdf')
  const dailyBatchKey = settingKey('daily_batch_enabled')
  const paymentPollingKey = settingKey('payment_polling_enabled')
  const documentDeleteKey = settingKey('document_delete_enabled')

  // Handle OAuth redirect query params
  useEffect(() => {
    const success = searchParams.get('accounting_success')
    const error = searchParams.get('accounting_error')
    // eslint-disable-next-line react-hooks/set-state-in-effect -- syncs UI to the OAuth callback query params (external URL state) and then rewrites the URL, so it must run as an effect
    setConnecting(false)
    setSavingConnection(false)
    if (success) {
      setConnected(true)
      setHasStoredToken(true)
      setTenantName(success)
      setConnectMsgTone('info')
      setConnectMsg(`Connected to ${success}`)
      window.history.replaceState({}, '', `/sync?connector=${connectorId}`)
    } else if (error) {
      setConnectMsgTone('error')
      setConnectMsg(`${connectorLabel} error: ${error}`)
      window.history.replaceState({}, '', `/sync?connector=${connectorId}`)
    }
  }, [connectorId, connectorLabel, searchParams])

  useEffect(() => {
    function resetTransientBusyState() {
      setConnecting(false)
      setSavingConnection(false)
    }

    window.addEventListener('pageshow', resetTransientBusyState)
    return () => window.removeEventListener('pageshow', resetTransientBusyState)
  }, [])

  function handleField(key: keyof AccountingConnectorSettings, value: string) {
    setS(prev => ({ ...prev, [key]: value }))
  }

  function handleSave() {
    setMsg(null)
    // iwrm: build the payload with the active connector's prefix so account
    // mappings save under that connector's own keys. secretMasked is never a
    // suffix/account key, so the cast to a plain string map is safe.
    const payload = buildAccountingSettingsPayload(connectorId, s as unknown as Record<string, string>)
    startTransition(async () => {
      const [xeroResult, mapResult] = await Promise.all([
        // o3d-6thk1: both saves carry the organisation this page was rendered against, so a tab left open
        // across a rebind cannot put the previous organisation's mapping back.
        saveAccountingSettings(payload, readiness.mappingOwnership.boundTenantId),
        savePaymentAccountMap(serializePaymentMap(paymentMapRows), readiness.mappingOwnership.boundTenantId),
      ])
      if (!xeroResult.success) {
        setMsg(`Error: ${xeroResult.error}`)
      } else if (!mapResult.success) {
        setMsg(`Error saving payment map: ${mapResult.error}`)
      } else {
        setMsg('Settings saved.')
      }
      router.refresh()
    })
  }

  async function handleSaveConnection() {
    setConnectMsgTone('info')
    setConnectMsg(null)
    setSavingConnection(true)
    const result = await withStepUp(() => saveAccountingConnectionSettings(clientId, clientSecret))
    setSavingConnection(false)
    if (result.success) {
      setConnectMsg(result.message ?? 'Connection settings saved.')
      router.refresh()
    } else {
      setConnectMsgTone('error')
      setConnectMsg(`Failed: ${result.error}`)
    }
  }

  async function handleConnect() {
    if (!clientId || !clientSecret) { setConnectMsgTone('error'); setConnectMsg('Enter Client ID and Client Secret.'); return }
    setConnectMsgTone('info')
    setConnectMsg(null)
    setConnecting(true)
    const result = await withStepUp(() => connectAccountingConnector(clientId, clientSecret, window.location.origin))
    setConnecting(false)
    if (result.success && result.redirectUrl) {
      setConnectMsg(`Redirecting to ${connectorLabel}…`)
      window.location.href = result.redirectUrl
    } else {
      setConnectMsgTone('error')
      setConnectMsg(`Failed: ${result.error}`)
    }
  }

  async function handleTestConnection() {
    setConnectMsgTone('info')
    setConnectMsg(null)
    setTestingConnection(true)
    try {
      const result = await testAccountingConnection()
      if (result.success) {
        setConnectMsg(result.message ?? `${connectorLabel} connection test passed.`)
        router.refresh()
      } else {
        setConnectMsgTone('error')
        setConnectMsg(`Failed: ${result.error ?? `${connectorLabel} connection test failed.`}`)
      }
    } finally {
      setTestingConnection(false)
    }
  }

  async function handleDisconnect() {
    if (!confirm(`Disconnect from ${connectorLabel}? Pending sync entries will not be processed until reconnected.`)) return
    setConnectMsgTone('info')
    setConnectMsg(null)
    setConnecting(true)
    const result = await disconnectAccountingConnector()
    setConnecting(false)
    if (result.success) {
      setConnected(false)
      setHasStoredToken(false)
      setTenantName(undefined)
      setConnectMsg(`Disconnected from ${connectorLabel}.`)
      router.refresh()
    } else {
      setConnectMsgTone('error')
      setConnectMsg(`Error: ${result.error}`)
    }
  }

  async function handleRefreshXeroTaxRates() {
    setTaxMapMsg(null)
    setRefreshingTaxRates(true)
    try {
      const rates = await fetchAccountingTaxRates()
      setXeroTaxRates(rates)
      setTaxMapMsg(`Loaded ${rates.length} Xero tax rate(s).`)
    } catch (e) {
      setTaxMapMsg(`Failed to fetch Xero tax rates: ${String(e)}`)
    } finally {
      setRefreshingTaxRates(false)
    }
  }

  async function handleAutoLinkTaxes() {
    setTaxMapMsg(null)
    setAutoLinking(true)
    try {
      const result = await autoLinkAccountingTaxRates()
      if (!result.success) {
        setTaxMapMsg(`Auto-link failed: ${result.error ?? 'unknown error'}`)
        return
      }
      const xeroByName = new Map(xeroTaxRates.map(x => [x.name.trim().toLowerCase(), x.taxType]))
      setTaxMappings(prev => {
        const next = { ...prev }
        for (const r of imsTaxRates) {
          if (next[r.id]) continue
          const match = xeroByName.get(r.name.trim().toLowerCase())
          if (match) next[r.id] = match
        }
        return next
      })
      const parts: string[] = []
      if (result.linked > 0) parts.push(`${result.linked} rate(s) auto-linked`)
      if (result.alreadyLinked > 0) parts.push(`${result.alreadyLinked} already linked`)
      if (result.unmatched.length > 0) parts.push(`${result.unmatched.length} unmatched — pick a Xero rate below`)
      if (parts.length === 0) parts.push(`No IMS rates found (${result.externalRatesCount} accounting rates available)`)
      setTaxMapMsg(parts.join(' · '))
      router.refresh()
    } finally {
      setAutoLinking(false)
    }
  }

  async function handleTaxMappingChange(rateId: string, taxType: string) {
    setTaxMapMsg(null)
    setSavingTaxId(rateId)
    const previous = taxMappings[rateId] ?? null
    setTaxMappings(prev => ({ ...prev, [rateId]: taxType || null }))
    const result = await updateTaxRate(rateId, { accountingTaxType: taxType })
    setSavingTaxId(null)
    if (!result.success) {
      setTaxMappings(prev => ({ ...prev, [rateId]: previous }))
      setTaxMapMsg(`Save failed: ${result.error ?? 'unknown error'}`)
    }
  }

  async function handleSyncAccounts() {
    setAccountsMsg(null)
    setAccountsMsgLevel('info')
    setSyncingAccounts(true)
    const result = await syncAccountingAccounts()
    setSyncingAccounts(false)
    setAccountsMsg(`Synced ${result.synced} accounts.${result.errors.length > 0 ? ` Errors: ${result.errors.join(', ')}` : ''}`)
    setAccountsMsgLevel(result.errors.length > 0 ? 'error' : 'info')
    router.refresh()
  }

  async function handleSyncAccountBalances() {
    setAccountsMsg(null)
    setAccountsMsgLevel('info')
    setSyncingBalances(true)
    const result = await syncAccountingAccountBalanceSnapshots()
    setSyncingBalances(false)
    if (result.errors.length > 0) {
      setAccountsMsg(`Balance sync warning: synced ${result.persisted} snapshot(s); ${result.errors.join(' ')}`)
      setAccountsMsgLevel(result.persisted > 0 ? 'warning' : 'error')
    } else {
      setAccountsMsg(`Synced ${result.persisted} balance snapshot(s).`)
      setAccountsMsgLevel(result.skipped > 0 ? 'warning' : 'info')
    }
    router.refresh()
  }

  function handleConfirmMappingOwnership() {
    const tenantId = readiness.mappingOwnership.boundTenantId
    if (!tenantId) return
    setMsg(null)
    startTransition(async () => {
      const result = await withStepUp(() => confirmXeroAccountMappingOwnership(tenantId))
      setMsg(result.success ? 'Account mapping confirmed for the connected organisation.' : `Error: ${result.error}`)
      router.refresh()
    })
  }

  function handleManualSync() {
    setSyncMsg(null)
    startTransition(async () => {
      const result = await triggerAccountingSync()
      if (result.success) {
        const r = result.result as { succeeded?: number; failed?: number } | undefined
        setSyncMsg(`Sync complete: ${r?.succeeded ?? 0} synced, ${r?.failed ?? 0} failed.`)
      } else {
        setSyncMsg(`Error: ${result.error}`)
      }
      router.refresh()
    })
  }

  /**
   * o3d-0m56. The refusals this issue adds are correct and, on their own, produce a state with no
   * exit: a payment that reached the ledger but whose response was lost can never be retried, never
   * posts, and goes on blocking the next receipt for that order. This closes it — but only when the
   * server can see the settlement in the ledger, so it can never be used to wave through a payment
   * that is not actually there.
   */
  async function handleReconcile(entryId: string) {
    setRetryMsg(null)
    setReconcilingId(entryId)
    const result = await reconcileSettledAccountingSyncRow(entryId)
    setReconcilingId(null)
    if (result.success) {
      setRetryMsg(
        `Closed: the accounting system already holds that payment`
        + `${result.externalTransactionId ? ` (${result.externalTransactionId})` : ''}. Nothing was posted.`,
      )
      router.refresh()
    } else {
      setRetryMsg(result.error ?? 'Could not reconcile that entry.')
    }
  }

  /**
   * o3d-psvi. The sweep retires a row to CANCELLED when the sale behind it is not live, keeping the
   * id of a document that really did post. Every other control on this page is FAILED-only, so once
   * that happens there is nothing to press — and the sale CAN come back, because a reinstated
   * storefront order is pushed into IMS through the full status-transition bypass.
   *
   * The server re-reads the sale under its own row lock and refuses unless it is live; this only
   * carries the answer back. Nothing is sent to the accounting system either way.
   */
  async function handleReleaseRetired(entryId: string, attemptRevision: number | undefined) {
    setRetryMsg(null)
    setReleasingId(entryId)
    const result = await releaseRetiredAccountingSyncRowForLiveSale(entryId, attemptRevision ?? 0)
    setReleasingId(null)
    if (result.success) {
      setRetryMsg(
        'Released: the sales order is live, so the document it already posted is back in front of the repair '
        + 'sweep. The link and the outstanding follow-ups run on the next sweep; nothing was posted.',
      )
      router.refresh()
    } else {
      setRetryMsg(result.error ?? 'Could not release that entry.')
    }
  }

  // o3d-e2mz: a per-row retry carries the attempt the operator is looking at, so the server can refuse
  // it if the row has moved on to a different attempt since this list was rendered.
  async function handleRetryOne(entryId: string, attemptRevision: number | undefined) {
    setRetryMsg(null)
    setRetryingId(entryId)
    const result = await retryFailedAccountingSync(entryId, attemptRevision)
    setRetryingId(null)
    if (result.success) {
      setRetryMsg(`Reset ${result.reset} entry for retry.`)
      router.refresh()
    } else {
      setRetryMsg(`Retry failed: ${result.error}`)
    }
  }

  const LOG_PAGE_SIZE = 10
  const listedLogs = failedOnly ? logs.filter((l) => l.status === 'FAILED') : logs
  const logTotalPages = Math.max(1, Math.ceil(listedLogs.length / LOG_PAGE_SIZE))
  const pagedLogs = listedLogs.slice(logPage * LOG_PAGE_SIZE, (logPage + 1) * LOG_PAGE_SIZE)
  const hasFailedEntries = logs.some(l => l.status === 'FAILED')

  // Show save bar on tabs with editable content
  const showSaveBar = tab === 'accounts' || tab === 'sync'

  return (
    <div className={`space-y-4 ${showSaveBar ? 'pb-20' : ''}`}>
      {stepUpDialog}
      {/* Tab bar */}
      <div className="flex gap-1 border-b border-border">
        {XERO_TABS.map((t) => (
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
      </div>

      {/* Connection tab */}
      {tab === 'connection' && (
        <Card className="p-6 space-y-4">
          <div className="flex items-center justify-between">
            <h3 className="text-base font-semibold">Connection</h3>
            {connected && (
              <span className="inline-flex items-center gap-1.5 rounded-full px-2.5 py-0.5 text-xs font-medium bg-green-100 text-green-800 dark:bg-green-900 dark:text-green-200">
                <CheckCircle2 className="h-3 w-3" />
                {tenantName || 'Connected'}
              </span>
            )}
          </div>

          {blockedReason && hasStoredToken && (
            // A stored token the allow-list forbids used to render as a green "connected" badge while
            // every sync failed (o3d-9tbz). It is now reported as NOT connected, and the reason is put
            // where the operator is already looking rather than only in a notification they have to
            // go and find. Disconnect stays available below, because this text tells them to use it.
            // Gated on hasStoredToken as well so that pressing Disconnect clears it immediately rather
            // than leaving "sync is halted" on screen until the server round-trip lands.
            <p className="text-xs text-destructive break-words whitespace-pre-line max-w-3xl" role="alert">
              {blockedReason}
            </p>
          )}

          <div className="grid grid-cols-2 gap-4">
            <div className="space-y-1.5">
              <Label htmlFor="xero_client_id">Client ID</Label>
              <Input
                id="xero_client_id"
                value={clientId}
                onChange={e => setClientId(e.target.value)}
                placeholder={`Your ${connectorLabel} app Client ID`}
              />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="xero_client_secret">Client Secret</Label>
              <Input
                id="xero_client_secret"
                type="password"
                value={clientSecret}
                onChange={e => setClientSecret(e.target.value)}
                placeholder={`Your ${connectorLabel} app Client Secret`}
              />
            </div>
          </div>

          <div className="flex items-center gap-3">
            <Button variant="outline" size="sm" onClick={handleSaveConnection} disabled={connecting || savingConnection}>
              {savingConnection ? <Loader2 className="h-3 w-3 mr-1 animate-spin" /> : <ArrowUpFromLine className="h-3 w-3 mr-1" />}
              Save Connection
            </Button>
            <Button variant="outline" size="sm" onClick={handleTestConnection} disabled={connecting || savingConnection || testingConnection || !connected}>
              {testingConnection ? <Loader2 className="h-3 w-3 mr-1 animate-spin" /> : <RefreshCw className="h-3 w-3 mr-1" />}
              Test Connection
            </Button>
            {hasStoredToken ? (
              <Button variant="outline" size="sm" onClick={handleDisconnect} disabled={connecting || savingConnection}>
                {connecting ? <Loader2 className="h-3 w-3 mr-1 animate-spin" /> : <Link2Off className="h-3 w-3 mr-1" />}
                Disconnect
              </Button>
            ) : (
              <Button size="sm" onClick={handleConnect} disabled={connecting || savingConnection}>
                {connecting ? <Loader2 className="h-3 w-3 mr-1 animate-spin" /> : <Link2 className="h-3 w-3 mr-1" />}
                {`Connect to ${connectorLabel}`}
              </Button>
            )}
          </div>
          {connectMsg && (
            // A refusal from the callback (o3d-9tbz) is a paragraph, not a word: it names every
            // organisation the consent offered, with ids, and what to do next. Rendered on its own line
            // and allowed to wrap — squeezed into the button row it was unreadable, and an operator who
            // cannot read the remedy has not been given one.
            <p className={`text-xs break-words whitespace-pre-line max-w-3xl ${connectMsgTone === 'error' ? 'text-destructive' : 'text-muted-foreground'}`}>
              {connectMsg}
            </p>
          )}
          {connectionTest.status !== 'never' && (
            <p className={`text-xs ${connectionTest.status === 'success' ? 'text-green-600' : 'text-destructive'}`}>
              Last connection test: {connectionTest.status === 'success' ? 'passed' : 'failed'}
              {connectionTest.testedAt ? ` at ${formatDateTime(connectionTest.testedAt)}` : ''}
              {connectionTest.message ? ` — ${connectionTest.message}` : ''}
            </p>
          )}
        </Card>
      )}

      {/* Accounts tab */}
      {tab === 'accounts' && (
        <div className="space-y-6">
          {/* Account Mapping */}
          <Card className="p-6 space-y-4">
            <div className="flex items-center justify-between">
              <div>
                <h3 className="text-base font-semibold">Account Mapping</h3>
                <p className="text-xs text-muted-foreground mt-0.5">Map IMS transactions to your Xero chart of accounts.</p>
              </div>
              <div className="flex items-center gap-2">
                <Button variant="outline" size="sm" onClick={handleSyncAccountBalances} disabled={syncingBalances || !connected}>
                  {syncingBalances ? <Loader2 className="h-3 w-3 mr-1 animate-spin" /> : <Receipt className="h-3 w-3 mr-1" />}
                  Sync GL Balances
                </Button>
                <Button variant="outline" size="sm" onClick={handleSyncAccounts} disabled={syncingAccounts || !connected}>
                  {syncingAccounts ? <Loader2 className="h-3 w-3 mr-1 animate-spin" /> : <RefreshCw className="h-3 w-3 mr-1" />}
                  Sync Chart of Accounts
                </Button>
              </div>
            </div>
            <p className="text-xs text-muted-foreground" data-testid="xero-books-lock-date">
              {describeBooksLockDate(s.xero_books_lock_date, s.xero_books_lock_date_read_at, formatDateTime)}
            </p>
            {accountsMsg && (
              <p className={`text-xs ${accountsMsgLevel === 'error' ? 'text-destructive' : accountsMsgLevel === 'warning' ? 'text-amber-700 dark:text-amber-300' : 'text-muted-foreground'}`}>
                {accountsMsg}
              </p>
            )}

            {accounts.length === 0 ? (
              <p className="text-sm text-muted-foreground">No accounts synced yet. Click &quot;Sync Chart of Accounts&quot; to pull your Xero accounts.</p>
            ) : (
              <div className="grid grid-cols-2 gap-4">
                {accountFields.map(f => {
                  const key = settingKey(f.suffix)
                  return (
                  <div key={key} className="space-y-1.5">
                    <Label htmlFor={key}>{f.label}</Label>
                    <select
                      id={key}
                      className="flex h-9 w-full rounded-md border border-input bg-transparent px-3 py-1 text-sm shadow-sm transition-colors focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
                      value={s[key] ?? ''}
                      onChange={e => handleField(key, e.target.value)}
                    >
                      <option value="">— Select —</option>
                      {accounts.map(a => (
                        <option key={a.id} value={a.code ?? ''}>
                          {a.code} — {a.name}
                        </option>
                      ))}
                    </select>
                    <p className="text-[11px] text-muted-foreground">{f.description}</p>
                  </div>
                  )
                })}
              </div>
            )}
          </Card>

          {/* Payment Account Mapping */}
          <Card className="p-6 space-y-4">
            <div>
              <h3 className="text-base font-semibold">Payment Account Mapping</h3>
              <p className="text-xs text-muted-foreground mt-0.5">
                Map payment method + currency combinations to Xero bank accounts for automatic payment registration.
                Methods suggest active WooCommerce gateways but free-text is allowed.
              </p>
            </div>
            <datalist id="payment-method-suggestions">
              {Array.from(
                new Map([
                  ...shoppingPaymentMethods.map(g => [g.id, g.title] as const),
                  ...paymentMethodCombos.map(c => [c.paymentMethod, c.paymentMethod] as const),
                ]).entries(),
              ).map(([id, title]) => (
                <option key={id} value={id}>{title}</option>
              ))}
            </datalist>
            <Table className="rounded-md border">
              <TableHeader className="bg-muted/50">
                <TableRow>
                  <TableHead className="text-xs">Payment Method</TableHead>
                  <TableHead className="text-xs">Currency</TableHead>
                  <TableHead className="text-xs">Xero Bank Account</TableHead>
                  <TableHead className="w-10" />
                </TableRow>
              </TableHeader>
              <TableBody>
                {paymentMapRows.map((row, i) => (
                  <TableRow key={i}>
                    <TableCell className="py-1.5">
                      <Input
                        value={row.method}
                        list="payment-method-suggestions"
                        onChange={e => {
                          const updated = [...paymentMapRows]
                          updated[i] = { ...row, method: e.target.value }
                          setPaymentMapRows(updated)
                        }}
                        placeholder="e.g. stripe"
                        className="h-8 text-xs"
                      />
                    </TableCell>
                    <TableCell className="py-1.5">
                      <select
                        className="flex h-8 w-28 rounded-md border border-input bg-transparent px-2 py-1 text-xs shadow-sm transition-colors focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
                        value={row.currency}
                        onChange={e => {
                          const updated = [...paymentMapRows]
                          updated[i] = { ...row, currency: e.target.value }
                          setPaymentMapRows(updated)
                        }}
                      >
                        <option value="">— Select —</option>
                        <option value="*">Any (*)</option>
                        {currencies.map(c => (
                          <option key={c.code} value={c.code}>{c.code}</option>
                        ))}
                        {row.currency && row.currency !== '*' && !currencies.some(c => c.code === row.currency) && (
                          <option value={row.currency}>{row.currency} (inactive)</option>
                        )}
                      </select>
                    </TableCell>
                    <TableCell className="py-1.5">
                      {accounts.length > 0 ? (
                        (() => {
                          const bankAccounts = accounts.filter(a => a.type === 'BANK')
                          const options = bankAccounts.length > 0 ? bankAccounts : accounts
                          const storedKnown = options.some(a => a.externalAccountId === row.accountCode || a.code === row.accountCode)
                          return (
                            <select
                              className="flex h-8 w-full rounded-md border border-input bg-transparent px-2 py-1 text-xs shadow-sm transition-colors focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
                              value={row.accountCode}
                              onChange={e => {
                                const updated = [...paymentMapRows]
                                updated[i] = { ...row, accountCode: e.target.value }
                                setPaymentMapRows(updated)
                              }}
                            >
                              <option value="">— Select —</option>
                              {options.map(a => (
                                <option key={a.id} value={a.externalAccountId}>
                                  {a.code ? `${a.code} — ${a.name}` : a.name}
                                </option>
                              ))}
                              {row.accountCode && !storedKnown && (
                                <option value={row.accountCode}>{row.accountCode} (unknown)</option>
                              )}
                            </select>
                          )
                        })()
                      ) : (
                        <Input
                          value={row.accountCode}
                          onChange={e => {
                            const updated = [...paymentMapRows]
                            updated[i] = { ...row, accountCode: e.target.value }
                            setPaymentMapRows(updated)
                          }}
                          placeholder="Account code"
                          className="h-8 text-xs"
                        />
                      )}
                    </TableCell>
                    <TableCell className="py-1.5">
                      <Button
                        variant="ghost"
                        size="sm"
                        className="h-8 w-8 p-0"
                        onClick={() => setPaymentMapRows(paymentMapRows.filter((_, j) => j !== i))}
                      >
                        <Trash2 className="h-3.5 w-3.5 text-muted-foreground" />
                      </Button>
                    </TableCell>
                  </TableRow>
                ))}
                {paymentMapRows.length === 0 && (
                  <TableRow>
                    <TableCell colSpan={4} className="py-4 text-center text-xs text-muted-foreground">No mappings configured. Add a row or use the pre-populate button below.</TableCell>
                  </TableRow>
                )}
              </TableBody>
            </Table>
            <div className="flex items-center gap-3">
              <Button
                variant="outline"
                size="sm"
                onClick={() => setPaymentMapRows([...paymentMapRows, { method: '', currency: '', accountCode: '' }])}
              >
                <Plus className="h-3 w-3 mr-1" />
                Add Row
              </Button>
              {paymentMethodCombos.length > 0 && (
                <Button
                  variant="outline"
                  size="sm"
                  onClick={() => {
                    const existing = new Set(paymentMapRows.map(r => `${r.method}:${r.currency}`))
                    const newRows = paymentMethodCombos
                      .filter(c => !existing.has(`${c.paymentMethod}:${c.currency}`))
                      .map(c => ({ method: c.paymentMethod, currency: c.currency, accountCode: '' }))
                    if (newRows.length > 0) setPaymentMapRows([...paymentMapRows, ...newRows])
                  }}
                >
                  Pre-populate from Orders
                </Button>
              )}
            </div>
          </Card>

          {/* Reverse-charge tax types: the codes a reverse-charge line posts on instead of its rate's own code. */}
          {connectorId === 'xero' && (
            <Card className="p-6 space-y-4" data-testid="reverse-charge-tax-types">
              <div>
                <h3 className="text-base font-semibold flex items-center gap-2">
                  <Receipt className="h-4 w-4 text-muted-foreground" />
                  Reverse-charge tax types
                </h3>
                <p className="text-xs text-muted-foreground mt-0.5">
                  The Xero tax codes IMS posts a line on when its IMS VAT rate is marked reverse charge, instead of the rate&apos;s own code. Changes are saved with Save Settings.
                </p>
              </div>
              {([
                { key: REVERSE_CHARGE_SALES_SETTING_KEY, label: REVERSE_CHARGE_SALES_FIELD_LABEL, hint: 'Typical Xero code: ECOUTPUTSERVICES. Leave empty only if no sales line is reverse charge: while it is empty, a WooCommerce order with a reverse-charge line is held (nothing is sent, no payment registered) until you set it here and re-import the order, and a native sales invoice with a reverse-charge line is refused.' },
                { key: REVERSE_CHARGE_PURCHASE_SETTING_KEY, label: 'Reverse-charge purchase tax type', hint: 'Typical Xero code: REVERSECHARGES. Empty: a bill line keeps its rate\'s own code.' },
              ] as const).map(f => {
                const stored = s[f.key] ?? ''
                const storedKnown = !stored || xeroTaxRates.some(x => x.taxType === stored)
                return (
                  <div key={f.key} className="space-y-1">
                    <Label htmlFor={f.key} className="text-xs">{f.label}</Label>
                    <select
                      id={f.key}
                      className="flex h-8 w-full rounded-md border border-input bg-transparent px-2 py-1 text-xs shadow-sm transition-colors focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
                      value={stored}
                      onChange={e => handleField(f.key, e.target.value)}
                    >
                      <option value="">— Not set —</option>
                      {/* The sales swap must be a 0% code (a taxable one would add VAT the reconciliation models at 0%): only zero-rated codes are offered, and the server refuses any other. */}
                      {xeroTaxRates.filter(x => f.key !== REVERSE_CHARGE_SALES_SETTING_KEY || x.rate === 0 || x.taxType === stored).map(x => (
                        <option key={x.taxType} value={x.taxType}>
                          {x.name} ({x.rate.toFixed(2)}%) — {x.taxType}
                        </option>
                      ))}
                      {!storedKnown && stored && <option value={stored}>{stored} (unknown)</option>}
                    </select>
                    <p className="text-[11px] text-muted-foreground">{f.hint}</p>
                  </div>
                )
              })}
              {xeroTaxRates.length === 0 && (
                <p className="text-xs text-muted-foreground">No Xero tax codes loaded yet: connect to Xero and use Refresh from Xero on the Tax tab, then choose the codes here.</p>
              )}
            </Card>
          )}

          {/* Numbering settings pointer */}
          <Card className="p-4">
            <p className="text-xs text-muted-foreground">
              Invoice and order numbering prefixes (including WC order and WC invoice prefixes) are configured in{' '}
              <a href="/settings/company" className="underline hover:text-foreground">Settings → Company → Numbering</a>.
            </p>
          </Card>
        </div>
      )}

      {/* Tax tab */}
      {tab === 'tax' && (
        <Card className="p-6 space-y-4">
          <div className="flex items-start justify-between gap-3">
            <div>
              <h3 className="text-base font-semibold flex items-center gap-2">
                <Receipt className="h-4 w-4 text-muted-foreground" />
                VAT Tax Code Mapping
              </h3>
              <p className="text-xs text-muted-foreground mt-0.5">
                Link each IMS VAT rate to a Xero tax code so invoices sync with the correct tax line.
                Auto-link matches by name; unmatched rates can be assigned manually from the dropdown.
                VAT rates themselves are managed in <a href="/settings/accounting" className="underline hover:text-foreground">Settings → Accounting</a>.
              </p>
            </div>
            <div className="flex items-center gap-2 shrink-0">
              <Button variant="outline" size="sm" onClick={handleRefreshXeroTaxRates} disabled={refreshingTaxRates || !connected}>
                {refreshingTaxRates ? <Loader2 className="h-3 w-3 mr-1 animate-spin" /> : <RefreshCw className="h-3 w-3 mr-1" />}
                Refresh from Xero
              </Button>
              <Button variant="outline" size="sm" onClick={handleAutoLinkTaxes} disabled={autoLinking || !connected}>
                {autoLinking ? <Loader2 className="h-3 w-3 mr-1 animate-spin" /> : <Link2 className="h-3 w-3 mr-1" />}
                Auto-link
              </Button>
            </div>
          </div>
          {taxMapMsg && <p className="text-xs text-muted-foreground">{taxMapMsg}</p>}

          {!connected ? (
            <p className="text-sm text-muted-foreground">Connect to Xero to load tax rates.</p>
          ) : imsTaxRates.length === 0 ? (
            <p className="text-sm text-muted-foreground">
              No IMS VAT rates defined.{' '}
              <a href="/settings/accounting" className="underline hover:text-foreground">Add one in Settings → Accounting</a>.
            </p>
          ) : (
            <Table className="rounded-md border">
              <TableHeader className="bg-muted/50">
                <TableRow>
                  <TableHead className="text-xs">IMS VAT Rate</TableHead>
                  <TableHead className="text-xs text-right">Rate</TableHead>
                  <TableHead className="text-xs">Xero Tax Code</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {imsTaxRates.map(r => {
                  const stored = taxMappings[r.id] ?? ''
                  const storedKnown = !stored || xeroTaxRates.some(x => x.taxType === stored)
                  return (
                    <TableRow key={r.id}>
                      <TableCell className="font-medium">
                        {r.name}
                        {!r.active && <span className="ml-1.5 text-[10px] text-muted-foreground">(inactive)</span>}
                      </TableCell>
                      <TableCell className="text-right font-mono text-xs text-muted-foreground">
                        {(r.rate * 100).toFixed(2)}%
                      </TableCell>
                      <TableCell>
                        <div className="flex items-center gap-2">
                          <select
                            className="flex h-8 w-full rounded-md border border-input bg-transparent px-2 py-1 text-xs shadow-sm transition-colors focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
                            value={stored}
                            onChange={e => handleTaxMappingChange(r.id, e.target.value)}
                            disabled={savingTaxId === r.id}
                          >
                            <option value="">— Not mapped —</option>
                            {xeroTaxRates.map(x => (
                              <option key={x.taxType} value={x.taxType}>
                                {x.name} ({x.rate.toFixed(2)}%) — {x.taxType}
                              </option>
                            ))}
                            {!storedKnown && stored && (
                              <option value={stored}>{stored} (unknown)</option>
                            )}
                          </select>
                          {savingTaxId === r.id && <Loader2 className="h-3 w-3 animate-spin text-muted-foreground" />}
                        </div>
                      </TableCell>
                    </TableRow>
                  )
                })}
              </TableBody>
            </Table>
          )}
        </Card>
      )}

      {/* Sync tab */}
      {tab === 'sync' && (
        <div className="space-y-6">
          {/* Enable Xero Sync */}
          {readiness.mappingOwnership.state !== 'owned' && (
            <div className="rounded-md border border-amber-200 bg-amber-50 dark:border-amber-900/50 dark:bg-amber-950/30 p-3 space-y-2" data-testid="mapping-ownership-confirm">
              <div className="flex items-center gap-2 text-sm font-medium text-amber-900 dark:text-amber-200">
                <AlertTriangle className="h-4 w-4" />
                Confirm the account mapping belongs to {readiness.mappingOwnership.boundTenantName ?? 'the connected organisation'}
              </div>
              <p className="text-xs text-amber-800 dark:text-amber-300">
                {readiness.mappingOwnership.state === 'unconfirmed'
                  ? 'IMS has no record of which Xero organisation the stored account mapping (accounts, payment map and tax types) was set up for, so it cannot enable sync against this one on its own.'
                  : 'The stored account mapping is recorded as belonging to a different Xero organisation than the one connected.'}
                {' '}Review the Accounts, Payment and Tax tabs. Correct anything that belongs to another organisation, then confirm below (recorded with your name and the time). Saving the form alone does not clear this.
              </p>
              <button
                type="button"
                onClick={handleConfirmMappingOwnership}
                disabled={isPending || !readiness.mappingOwnership.boundTenantId}
                className="rounded-md border border-amber-300 px-3 py-1 text-xs font-medium text-amber-900 dark:text-amber-200 disabled:opacity-60"
              >
                This mapping belongs to {readiness.mappingOwnership.boundTenantName ?? 'the connected organisation'}
              </button>
            </div>
          )}

          {!readiness.ready && s[syncEnabledKey] !== 'true' && (
            <div className="rounded-md border border-amber-200 bg-amber-50 dark:border-amber-900/50 dark:bg-amber-950/30 p-3 space-y-2">
              <div className="flex items-center gap-2 text-sm font-medium text-amber-900 dark:text-amber-200">
                <AlertTriangle className="h-4 w-4" />
                Xero sync cannot be enabled yet
              </div>
              <ul className="text-xs text-amber-800 dark:text-amber-300 space-y-1 ml-6 list-disc">
                {readiness.notConnected && (
                  <li>Not connected to Xero — use the Connect button on the Connection tab.</li>
                )}
                {readiness.missingAccounts.length > 0 && (
                  <li>
                    Missing account mapping: {readiness.missingAccounts.map(a => a.label).join(', ')}
                  </li>
                )}
                {readiness.missingTaxTypes.length > 0 && (
                  <li>
                    IMS VAT rates without a Xero tax code:{' '}
                    {readiness.missingTaxTypes.map(t => t.name).join(', ')}
                    {' '}— map them on the Tax tab.
                  </li>
                )}
              </ul>
            </div>
          )}

          {/*
            o3d-n2ci4: accounts only the IMS FX gain/loss report reads. Listed so the report's gap is visible; they never stop sync.
          */}
          {(readiness.reportOnlyMissingAccounts?.length ?? 0) > 0 && (
            <p className="text-xs text-muted-foreground">
              Not mapped (report only, does not block sync): {readiness.reportOnlyMissingAccounts!.map(a => a.label).join(', ')}. IMS posts no
              FX journal to the control and FX accounts; they label the FX Gain/Loss report. The gift card account is needed only to sell gift cards.
            </p>
          )}

          {(readiness.warnings?.length ?? 0) > 0 && (
            <ul className="text-xs text-amber-700 dark:text-amber-400 list-disc pl-4">
              {readiness.warnings!.map(w => <li key={w}>{w}</li>)}
            </ul>
          )}

          {/*
            A missing SCOPE is separate from readiness on purpose: it does not stop the connector, it
            stops the particular syncs that need it (payments, journals, attachments) — and those fail
            one at a time with a 401 that names no cause. Reconnecting is the only fix, because a
            refreshed token keeps the grant its original consent carried (o3d-g2i).
          */}
          {readiness.missingScopes.length > 0 && (
            <div className="rounded-md border border-amber-200 bg-amber-50 dark:border-amber-900/50 dark:bg-amber-950/30 p-3 space-y-2">
              <div className="flex items-center gap-2 text-sm font-medium text-amber-900 dark:text-amber-200">
                <AlertTriangle className="h-4 w-4" />
                Reconnect required — this connection is missing {readiness.missingScopes.length === 1 ? 'a permission' : 'permissions'}
              </div>
              <p className="text-xs text-amber-800 dark:text-amber-300 ml-6">
                Not granted: <span className="font-mono">{readiness.missingScopes.join(', ')}</span>.
                {' '}Syncs that need {readiness.missingScopes.length === 1 ? 'it' : 'them'} — payments,
                {' '}manual journals, attachments or the trial-balance snapshot, depending on the permission — will fail until you
                {' '}<strong>Reconnect</strong> on the Connection tab and approve the new consent screen.
                {' '}Refreshing the token does not help: it keeps the permissions the original connection
                {' '}was granted. Rows that failed for this reason can be retried afterwards from the Logs tab.
              </p>
            </div>
          )}

          <label className={`flex items-center gap-3 ${readiness.ready || s[syncEnabledKey] === 'true' ? 'cursor-pointer' : 'cursor-not-allowed opacity-60'}`}>
            <input
              type="checkbox"
              checked={s[syncEnabledKey] === 'true'}
              disabled={!readiness.ready && s[syncEnabledKey] !== 'true'}
              onChange={e => handleField(syncEnabledKey, e.target.checked ? 'true' : 'false')}
              className="h-4 w-4 accent-primary"
            />
            <div>
              <span className="text-sm font-medium">Enable Xero Sync</span>
              <p className="text-xs text-muted-foreground">When enabled, transactions are queued and synced to Xero automatically via cron.</p>
            </div>
          </label>

          {/* Transaction Types */}
          <Card className="p-6 space-y-4">
            <div>
              <h3 className="text-base font-semibold">Transaction Types</h3>
              <p className="text-xs text-muted-foreground mt-0.5">Choose which documents and transactions are synced to Xero.</p>
            </div>
            <div className="grid grid-cols-2 gap-4">
              {syncTypeToggles.map(t => {
                const key = settingKey(t.suffix)
                return (
                <div key={key} className="space-y-1.5">
                  <Label htmlFor={key}>{t.label}</Label>
                  <select
                    id={key}
                    className="flex h-9 w-full rounded-md border border-input bg-transparent px-3 py-1 text-sm shadow-sm transition-colors focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
                    value={s[key] ?? 'off'}
                    onChange={e => handleField(key, e.target.value)}
                  >
                    <option value="off">Off</option>
                    <option value="draft">Draft</option>
                    <option value="submitted">Submitted</option>
                  </select>
                  <p className="text-[11px] text-muted-foreground">{t.description}</p>
                </div>
                )
              })}
            </div>
            <div className="border-t pt-3">
              <label className="flex items-start gap-3 cursor-pointer p-2 rounded-md hover:bg-muted/50">
                <input
                  type="checkbox"
                  checked={s[attachPdfKey] === 'true'}
                  onChange={e => handleField(attachPdfKey, e.target.checked ? 'true' : 'false')}
                  className="h-4 w-4 accent-primary mt-0.5"
                />
                <div>
                  <span className="text-sm font-medium">Attach supplier invoice PDFs</span>
                  <p className="text-[11px] text-muted-foreground">When a supplier invoice PDF is uploaded to a PO, attach it to the Xero bill.</p>
                </div>
              </label>
            </div>
          </Card>

          {/* Sub-Ledger */}
          <Card className="p-6 space-y-4">
            <div>
              <h3 className="text-base font-semibold">Sub-Ledger</h3>
              <p className="text-xs text-muted-foreground mt-0.5">Daily batch journals for revenue deferral, inventory reclassification, and COGS recognition on shipment.</p>
            </div>
            <label className="flex items-start gap-3 cursor-pointer p-2 rounded-md hover:bg-muted/50">
              <input
                type="checkbox"
                checked={s[dailyBatchKey] === 'true'}
                onChange={e => handleField(dailyBatchKey, e.target.checked ? 'true' : 'false')}
                className="h-4 w-4 accent-primary mt-0.5"
              />
              <div>
                <span className="text-sm font-medium">Daily Batch Sync</span>
                <p className="text-[11px] text-muted-foreground">Run nightly batch: Group A1 (revenue deferral), A2 (inventory reclassification), B (shipment COGS + revenue recognition).</p>
              </div>
            </label>
            <label className="flex items-start gap-3 cursor-pointer p-2 rounded-md hover:bg-muted/50">
              <input
                type="checkbox"
                checked={s[paymentPollingKey] === 'true'}
                onChange={e => handleField(paymentPollingKey, e.target.checked ? 'true' : 'false')}
                className="h-4 w-4 accent-primary mt-0.5"
              />
              <div>
                <span className="text-sm font-medium">Payment Polling</span>
                <p className="text-[11px] text-muted-foreground">Poll Xero every 15 minutes for paid invoices (manual orders) and paid bills (purchase orders).</p>
              </div>
            </label>
            {connectorId === 'xero' && (
              <label className="flex items-start gap-3 cursor-pointer p-2 rounded-md hover:bg-muted/50">
                <input
                  type="checkbox"
                  checked={s[GRIR_POSTING_SETTING_KEY] === 'true'}
                  onChange={e => handleField(GRIR_POSTING_SETTING_KEY, e.target.checked ? 'true' : 'false')}
                  className="h-4 w-4 accent-primary mt-0.5"
                />
                <div>
                  <span className="text-sm font-medium">GR/IR accrual posting</span>
                  <p className="text-[11px] text-muted-foreground">Post the daily GR/IR reclass journal (goods received, not yet billed: Stock in Transit to the GR/IR account). Needs the GR/IR account mapped and the Daily Batch on. Off by default: nothing is posted and the GR/IR sub-ledger and report keep accruing.</p>
                </div>
              </label>
            )}
          </Card>

          {/* Deleting synced documents (o3d-ngmt.21) */}
          <Card className="p-6 space-y-4">
            <div>
              <h3 className="text-base font-semibold">Deleting synced documents</h3>
              <p className="text-xs text-muted-foreground mt-0.5">Lets an operator delete an invoice or bill that IMS itself created in {connectorLabel}, from the document&apos;s page.</p>
            </div>
            <label className="flex items-start gap-3 cursor-pointer p-2 rounded-md hover:bg-muted/50">
              <input
                type="checkbox"
                checked={s[documentDeleteKey] === 'true'}
                onChange={e => handleField(documentDeleteKey, e.target.checked ? 'true' : 'false')}
                className="h-4 w-4 accent-primary mt-0.5"
              />
              <div>
                <span className="text-sm font-medium">Allow deleting synced invoices and bills</span>
                <p className="text-[11px] text-muted-foreground">Off by default. The original number is freed first by adding a random suffix, then the document is deleted (draft or submitted) or voided (authorised, no payments). Refused when the document has payments or credit notes, is dated in a locked period, or was not created by IMS. Every write to {connectorLabel} goes through the normal outbound queue and its hold.</p>
              </div>
            </label>
          </Card>

          {/* Sync Log */}
          <Card id={SYNC_SECTIONS.failedAccounting} className="p-6 space-y-4 scroll-mt-4">
            <div className="flex items-center justify-between">
              <h3 className="text-base font-semibold">Sync Log</h3>
              <div className="flex items-center gap-2">
                {(hasFailedEntries || failedOnly) && (
                  <Button variant="outline" size="sm" onClick={() => { setFailedOnly(!failedOnly); setLogPage(0) }}>
                    {failedOnly ? 'Show all entries' : 'Show failed only'}
                  </Button>
                )}
                {hasFailedEntries && (
                  <Button variant="outline" size="sm" onClick={() => { setRetryMsg(null); setRetryAllOpen(true) }}>
                    <RotateCcw className="h-3 w-3 mr-1" />
                    Retry All Failed…
                  </Button>
                )}
                <Button size="sm" variant="outline" onClick={handleManualSync} disabled={isPending || !connected || s[syncEnabledKey] !== 'true'}>
                  {isPending ? <Loader2 className="h-3 w-3 mr-1 animate-spin" /> : <ArrowUpFromLine className="h-3 w-3 mr-1" />}
                  Process Pending Now
                </Button>
              </div>
            </div>
            {syncMsg && <p className="text-xs text-muted-foreground">{syncMsg}</p>}
            {/* o3d-wahn: what "Retry All Failed" actually costs if the first attempt landed. */}
            {hasFailedEntries && (
              <p className="text-xs text-muted-foreground">{accountingRetryDuplicateCaution('xero')}</p>
            )}
            {retryMsg && <p className="text-xs text-muted-foreground">{retryMsg}</p>}
            <RetryAllFailedDialog
              open={retryAllOpen}
              onOpenChange={setRetryAllOpen}
              connector="xero"
              onDone={(text) => { setRetryMsg(text); router.refresh() }}
            />
            {listedLogs.length === 0 ? (
              <p className="text-sm text-muted-foreground">{failedOnly ? 'No failed entries.' : 'No sync entries yet.'}</p>
            ) : (
              <>
                <Table className="rounded-md border min-w-[600px]">
                  <TableHeader className="bg-muted/50">
                    <TableRow>
                      <TableHead className="text-xs">Type</TableHead>
                      <TableHead className="text-xs">Status</TableHead>
                      <TableHead className="text-xs">Reference</TableHead>
                      <TableHead className="text-xs">External ID</TableHead>
                      <TableHead className="text-xs">Date</TableHead>
                      <TableHead className="text-xs">Error</TableHead>
                      <TableHead className="w-10" />
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {pagedLogs.map(log => {
                      const badge = STATUS_BADGE[log.status] ?? { variant: 'outline' as const, label: log.status }
                      // Computed ONCE per row, from the same shared helper the stranded-row list uses.
                      const settlement = describeSyncRowSettleability({
                        status: log.status,
                        type: log.type,
                        attemptRevision: log.attemptRevision,
                      })
                      // Only the two statuses a settlement could ever apply to get a control (or a
                      // reason). Rendering "not settleable" against every SYNCED row would be noise
                      // that buries the rows an operator actually has to act on.
                      const settlementApplies = log.status === 'FAILED' || log.status === 'PROCESSING'
                      // o3d-anu8 — SAY WHOSE CLAIM THIS ROW IS.
                      //
                      // A settled row renders identically to one Xero confirmed: the same SYNCED (or
                      // CANCELLED) badge, and an external id in the same column. The operator reading
                      // this page is the last reader in the chain, and they were the only one with no
                      // way at all to tell that the id in front of them is one somebody typed in.
                      // Read from the COLUMN — the note the settlement writes into errorMessage shows
                      // two cells over, but it is free text and both connectors overwrite that field.
                      const assertedBasis = isOperatorAssertedSettlement(log.settlementBasis)
                      // o3d-1e7sl (D2): THE ROW'S STANDING, not only whose id it is. A CANCELLED badge reads as
                      // "nothing was sent" whether the orphan sweep PROVED it or an operator merely said so (C1: a
                      // person's NOT_POSTED is a claim), and an id reads as "the ledger holds it" whether the connector
                      // wrote it or somebody typed it. One function says which (`describeLedgerStanding`), so this
                      // page and every other cannot describe one row two ways.
                      const standingRow = {
                        status: log.status,
                        externalTransactionId: log.externalTransactionId,
                        settlementBasis: log.settlementBasis,
                        abandonedBeforeRemoteCall: log.abandonedBeforeRemoteCall,
                      }
                      const standing = describeLedgerStanding(standingRow)
                      const idClaim = describeDocumentIdClaim(standingRow)
                      return (
                        <TableRow key={log.id}>
                          <TableCell className="font-mono text-xs">{log.type.replace(/_/g, ' ')}</TableCell>
                          <TableCell>
                            <Badge variant={badge.variant} className="text-xs">{badge.label}</Badge>
                            {log.retryCount > 0 && <span className="ml-1 text-[10px] text-muted-foreground">({log.retryCount})</span>}
                            {standing.label !== null && (
                              <Badge
                                variant="outline"
                                data-standing={standing.standing}
                                className={`ml-1 text-[10px] ${
                                  standing.tone === 'proven'
                                    ? 'border-muted-foreground text-muted-foreground'
                                    : 'border-amber-500 text-amber-600 dark:text-amber-400'
                                }`}
                                title={standing.detail}
                              >
                                {standing.label}
                              </Badge>
                            )}
                          </TableCell>
                          <TableCell className="text-xs text-muted-foreground">{log.referenceType}:{log.referenceId.slice(0, 8)}</TableCell>
                          <TableCell
                            className={`font-mono text-xs ${assertedBasis ? 'text-amber-600 dark:text-amber-400' : 'text-muted-foreground'}`}
                            title={idClaim === null
                              ? undefined
                              : assertedBasis
                                ? `${idClaim} - asserted by an operator, not confirmed by Xero.`
                                : idClaim}
                          >
                            {idClaim === null ? '—' : documentIdText(standingRow).slice(0, 12)}
                          </TableCell>
                          <TableCell className="text-xs text-muted-foreground">{formatDateTime(log.createdAt)}</TableCell>
                          <TableCell className="text-xs text-destructive max-w-48 truncate" title={log.errorMessage ?? undefined}>
                            {log.errorMessage ?? '—'}
                          </TableCell>
                          <TableCell>
                            <div className="flex items-center gap-0.5">
                              {log.status === 'FAILED' && (
                                <>
                                <Button
                                  variant="ghost"
                                  size="sm"
                                  className="h-7 w-7 p-0"
                                  title="Retry this entry"
                                  onClick={() => handleRetryOne(log.id, log.attemptRevision)}
                                  disabled={retryingId === log.id || reconcilingId === log.id}
                                >
                                  {retryingId === log.id ? <Loader2 className="h-3 w-3 animate-spin" /> : <RotateCcw className="h-3 w-3" />}
                                </Button>
                                {log.canBuildAgain && (
                                  <BuildInvoiceAgainControl syncLogId={log.id} attemptRevision={log.attemptRevision ?? 0} disabled={retryingId === log.id || reconcilingId === log.id} onDone={(message) => { setRetryMsg(message); router.refresh() }} />
                                )}
                                {/*
                                  o3d-0m56: the way out of a payment that reached the ledger but lost
                                  its response. Retrying it is refused for ever (the ledger holds it),
                                  and until it is resolved it blocks the next receipt for that order.
                                  Only shown for the payment types, because it only means anything
                                  there — and it refuses unless IMS can SEE the settlement itself.
                                */}
                                {MONEY_SYNC_TYPES.has(log.type) && (
                                  <Button
                                    variant="ghost"
                                    size="sm"
                                    className="h-7 w-7 p-0"
                                    title="Already paid in the accounting system? Check and close this entry"
                                    onClick={() => handleReconcile(log.id)}
                                    disabled={retryingId === log.id || reconcilingId === log.id}
                                  >
                                    {reconcilingId === log.id
                                      ? <Loader2 className="h-3 w-3 animate-spin" />
                                      : <CheckCircle2 className="h-3 w-3" />}
                                  </Button>
                                )}
                                </>
                              )}
                              {/*
                                o3d-psvi — THE EXIT FROM A RETIRED ROW. Shown only where one could
                                exist: a CANCELLED sales-order row that still names a document. The
                                server re-reads the sale under its lock and refuses unless it is live,
                                so this button asks a question rather than asserting an answer — which
                                is why it is offered on rows whose sale is still cancelled too, and
                                answers with the reason (void or credit-note the document) instead of
                                being hidden and leaving the operator with nothing at all.
                              */}
                              {log.status === 'CANCELLED'
                                && log.referenceType === 'SalesOrder'
                                && idClaim !== null
                                && !assertedBasis && (
                                <Button
                                  variant="ghost"
                                  size="sm"
                                  className="h-7 w-7 p-0"
                                  title="Sales order live again? Re-check the sale and release this document for linking"
                                  onClick={() => handleReleaseRetired(log.id, log.attemptRevision)}
                                  disabled={releasingId === log.id}
                                >
                                  {releasingId === log.id ? <Loader2 className="h-3 w-3 animate-spin" /> : <Undo2 className="h-3 w-3" />}
                                </Button>
                              )}
                              {/*
                                o3d-nf9i — the settlement control, beside Retry rather than instead of it.
                                The two are opposites and the operator has to be able to choose: Retry
                                re-attempts work the system already decided to do, and o3d-0m56 REFUSES it
                                when several rows for one reference posted under different idempotency
                                tokens. Until now that refusal was a dead end — "resolve these rows
                                manually" with no manual path in the app. This is that path.
                                Rendered only where a settlement could actually land: the helper returns
                                `settleable: false` for PENDING/terminal rows and rows at attempt revision
                                0, and the component then shows the reason instead. A DAILY_BATCH row is
                                settleable POSTED only — see settleableSettlementOutcomes.
                              */}
                              {/*
                                o3d-llyw (owner decision C4) — "Checked the ledger". Offered on a receipt
                                attempt that can hold later receipts back (FAILED or CANCELLED). The server
                                re-reads the ledger and refuses unless the hold is one a check can lift.
                              */}
                              {offersOperatorLedgerCheck(log) && (
                                <LedgerCheckControl syncLogId={log.id} onRecorded={() => router.refresh()} />
                              )}
                              {/* Owner decision C: an operator-asserted unearned revenue reversal is confirmed in the ledger here, which releases what was parked on it. */}
                              {isJournalPayloadSyncType(log.type) && standing.standing === 'ASSERTED_POSTED' && (
                                <ConfirmAssertedJournalControl
                                  syncLogId={log.id}
                                  observed={{ status: log.status, attemptRevision: log.attemptRevision ?? 0, externalTransactionId: log.externalTransactionId, settlementBasis: log.settlementBasis }}
                                  onConfirmed={() => router.refresh()}
                                />
                              )}
                              {/* A cancelled Group B relief journal that cannot say whether it posted keeps a fully refunded order's Allocated Inventory credit withheld: an administrator decides it here. */}
                              {log.type === 'DAILY_BATCH_GROUP_B' && log.status !== 'FAILED' && log.status !== 'PENDING' && log.status !== 'PROCESSING' && (standing.standing === 'UNKNOWN' || standing.standing === 'SHADOW_NOT_SENT_BY_IMS' || standing.standing === 'ASSERTED_NOT_POSTED') && (
                                <ResolveReliefControl journals={[{ syncLogId: log.id, standing: standing.standing }]} onResolved={() => router.refresh()} />
                              )}
                              {settlementApplies && (
                                <SettleSyncRowControl
                                  syncLogId={log.id}
                                  status={log.status}
                                  attemptRevision={log.attemptRevision ?? 0}
                                  type={log.type}
                                  referenceType={log.referenceType}
                                  referenceId={log.referenceId}
                                  settleable={settlement.settleable}
                                  notSettleableReason={settlement.notSettleableReason}
                                  settleableOutcomes={settlement.settleableOutcomes}
                                  caveat={settlement.settlementCaveat}
                                  onSettled={() => router.refresh()}
                                />
                              )}
                            </div>
                          </TableCell>
                        </TableRow>
                      )
                    })}
                  </TableBody>
                </Table>
                {logTotalPages > 1 && (
                  <div className="flex items-center justify-between pt-1">
                    <p className="text-xs text-muted-foreground">
                      Showing {logPage * LOG_PAGE_SIZE + 1}–{Math.min((logPage + 1) * LOG_PAGE_SIZE, listedLogs.length)} of {listedLogs.length}
                    </p>
                    <div className="flex items-center gap-1">
                      <Button variant="outline" size="sm" className="h-7 w-7 p-0" disabled={logPage === 0} onClick={() => setLogPage(logPage - 1)}>
                        <ChevronLeft className="h-3.5 w-3.5" />
                      </Button>
                      <span className="text-xs text-muted-foreground px-2">{logPage + 1} / {logTotalPages}</span>
                      <Button variant="outline" size="sm" className="h-7 w-7 p-0" disabled={logPage >= logTotalPages - 1} onClick={() => setLogPage(logPage + 1)}>
                        <ChevronRight className="h-3.5 w-3.5" />
                      </Button>
                    </div>
                  </div>
                )}
              </>
            )}
          </Card>
        </div>
      )}

      {tab === 'daily-batch' && (
        <DailyBatchPanel initialPreview={initPreview} history={dailyBatchHistory} />
      )}

      {/* Sticky Save Bar — shown on tabs with editable content */}
      {showSaveBar && (
        <div className="fixed bottom-0 left-0 right-0 z-40 border-t bg-background/95 backdrop-blur supports-[backdrop-filter]:bg-background/80 shadow-lg">
          <div className="max-w-5xl mx-auto px-6 py-3 flex items-center justify-between gap-3">
            <div className="flex items-center gap-2 text-xs text-muted-foreground">
              {msg ? (
                <span className={msg.startsWith('Error') ? 'text-destructive' : 'text-green-600 dark:text-green-400'}>{msg}</span>
              ) : (
                <span>Changes are not saved until you click Save Settings.</span>
              )}
            </div>
            <Button onClick={handleSave} disabled={isPending}>
              {isPending ? <Loader2 className="h-4 w-4 mr-1.5 animate-spin" /> : null}
              Save Settings
            </Button>
          </div>
        </div>
      )}
    </div>
  )
}

// ---------------------------------------------------------------------------
// Daily Batch panel — preview & history of the accounting sub-ledger daily post
// ---------------------------------------------------------------------------

function formatBase(n: number): string {
  return n.toLocaleString('en-GB', { style: 'currency', currency: 'GBP' })
}

function DailyBatchPanel({
  initialPreview,
  history,
}: {
  initialPreview: AccountingBatchPreview
  history: AccountingBatchHistoryDay[]
}) {
  const [preview, setPreview] = useState(initialPreview)
  const [refreshing, setRefreshing] = useState(false)
  const [expandedDates, setExpandedDates] = useState<Set<string>>(new Set())

  async function handleRefresh() {
    setRefreshing(true)
    try {
      const next = await refreshAccountingBatchPreview()
      setPreview(next)
    } finally {
      setRefreshing(false)
    }
  }

  function toggleDate(date: string) {
    setExpandedDates((prev) => {
      const next = new Set(prev)
      if (next.has(date)) next.delete(date)
      else next.add(date)
      return next
    })
  }

  const previewTotal =
    preview.groupA1.totalRevenue +
    preview.groupA2.totalCost +
    preview.groupB.totalRevenue +
    preview.groupB.totalCogs

  return (
    <div className="space-y-6">
      <Card className="p-5">
        <div className="flex items-start justify-between gap-4 mb-4">
          <div>
            <h3 className="text-sm font-semibold">Pending — next batch run</h3>
            <p className="text-xs text-muted-foreground mt-0.5">
              Live view of what the daily batch will post to Xero when it next runs. Cached for 60s — click refresh for an immediate recompute.
            </p>
            <p className="text-xs text-amber-700 mt-1">
              Group B preview COGS remains indicative only. It does not reserve FIFO layers and may differ from the posted batch if stock moves before the cron runs.
            </p>
          </div>
          <div className="flex items-center gap-3">
            <span className="text-xs text-muted-foreground whitespace-nowrap">
              {preview.cachedFor > 0
                ? `Cached • refreshes in ${preview.cachedFor}s`
                : 'Fresh'}
            </span>
            <Button variant="outline" size="sm" onClick={handleRefresh} disabled={refreshing}>
              {refreshing ? <Loader2 className="h-3.5 w-3.5 mr-1.5 animate-spin" /> : <RefreshCw className="h-3.5 w-3.5 mr-1.5" />}
              Refresh
            </Button>
          </div>
        </div>

        <DailyBatchPreviewWarnings warnings={preview.warnings} />
        <DailyBatchPreviewRefusals refusals={preview.refusals} />
        {preview.groupA1.invoiceBasisError ? (
          <div role="alert" data-testid="daily-batch-preview-invoice-basis-error" className="mb-3 rounded-md border border-amber-300 bg-amber-50 p-3 text-xs text-amber-900">
            {preview.groupA1.invoiceBasisError}
          </div>
        ) : null}

        {previewTotal === 0 && preview.groupA1.orderCount === 0 && preview.groupA2.orderCount === 0 && preview.groupB.shipmentCount === 0 && preview.groupBPreviewed !== false && !preview.groupA1.invoiceBasisError ? (
          <div className="text-center py-8 text-sm text-muted-foreground">
            Nothing pending. The next batch run will post no journals.
          </div>
        ) : (
          <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
            <PreviewGroupCard
              title="A1 — Revenue Deferral"
              subtitle="DR Sales / CR Unearned Revenue"
              count={preview.groupA1.orderCount}
              unit="order"
              debit={preview.groupA1.totalRevenue}
            />
            <PreviewGroupCard
              title="A2 — Inventory Reclassification"
              subtitle="DR Allocated Inventory / CR Inventory"
              count={preview.groupA2.orderCount}
              unit="order"
              debit={preview.groupA2.totalCost}
            />
            {preview.groupBPreviewed === false ? (
              <div className="rounded-lg border border-dashed p-4 text-xs text-muted-foreground">
                <p className="font-medium text-foreground">B — Shipment Revenue + COGS</p>
                <p className="mt-1">
                  Not previewed for this connector yet. The daily batch still posts
                  shipment revenue and COGS journals when it next runs.
                </p>
              </div>
            ) : (
              <PreviewGroupCard
                title="B — Shipment Revenue + COGS"
                subtitle="DR Unearned / CR Sales + DR COGS / CR Allocated"
                count={preview.groupB.shipmentCount}
                unit="shipment"
                debit={preview.groupB.totalRevenue + preview.groupB.totalCogs}
                splits={[
                  { label: 'Revenue recognised', amount: preview.groupB.totalRevenue },
                  { label: 'COGS matched', amount: preview.groupB.totalCogs },
                ]}
              />
            )}
          </div>
        )}

        {preview.groupA1.orders.length > 0 && (
          <PreviewOrderList
            title="A1 contributing orders"
            rows={preview.groupA1.orders.map((o) => ({
              id: o.id, label: o.displayOrderNumber, amount: o.amount,
            }))}
          />
        )}
        {preview.groupA2.orders.length > 0 && (
          <PreviewOrderList
            title="A2 contributing orders"
            rows={preview.groupA2.orders.map((o) => ({
              id: o.id, label: o.displayOrderNumber, amount: o.amount,
            }))}
          />
        )}
        {preview.groupB.shipments.length > 0 && (
          <PreviewShipmentList shipments={preview.groupB.shipments} />
        )}
      </Card>

      <Card className="p-5">
        <div className="mb-4">
          <h3 className="text-sm font-semibold">History</h3>
          <p className="text-xs text-muted-foreground mt-0.5">
            Prior daily batch runs for the last 30 days. Click a day to see the posted journal lines.
          </p>
        </div>

        {history.length === 0 ? (
          <div className="text-center py-8 text-sm text-muted-foreground">
            No daily batch runs recorded in the last 30 days.
          </div>
        ) : (
          <div className="space-y-2">
            {history.map((day) => {
              const expanded = expandedDates.has(day.date)
              const entries = [day.a1, day.a2, day.b].filter(
                (e): e is NonNullable<typeof e> => e !== null,
              )
              const dayTotal = entries.reduce((s, e) => s + e.totalDebit, 0)
              return (
                <div key={day.date} className="border rounded-md">
                  <button
                    type="button"
                    className="w-full flex items-center justify-between gap-3 px-3 py-2 text-left hover:bg-muted/40"
                    onClick={() => toggleDate(day.date)}
                  >
                    <div className="flex items-center gap-3">
                      {expanded
                        ? <ChevronDown className="h-4 w-4 text-muted-foreground" />
                        : <ChevronRight className="h-4 w-4 text-muted-foreground" />}
                      <span className="text-sm font-medium">{day.date}</span>
                      <span className="text-xs text-muted-foreground">
                        {entries.length} journal{entries.length === 1 ? '' : 's'}
                      </span>
                    </div>
                    <div className="flex items-center gap-3">
                      <HistoryStatusBadge entries={entries} />
                      <span className="text-sm font-mono">{formatBase(dayTotal)}</span>
                    </div>
                  </button>
                  {expanded && (
                    <div className="border-t divide-y">
                      {day.a1 && <HistoryEntryRow label="A1 — Revenue Deferral" entry={day.a1} />}
                      {day.a2 && <HistoryEntryRow label="A2 — Inventory Reclassification" entry={day.a2} />}
                      {day.b && <HistoryEntryRow label="B — Shipment Revenue + COGS" entry={day.b} />}
                    </div>
                  )}
                </div>
              )
            })}
          </div>
        )}
      </Card>
    </div>
  )
}

function PreviewGroupCard({
  title, subtitle, count, unit, debit, splits,
}: {
  title: string
  subtitle: string
  count: number
  unit: string
  debit: number
  splits?: Array<{ label: string; amount: number }>
}) {
  return (
    <div className="rounded-md border p-4">
      <p className="text-xs font-semibold">{title}</p>
      <p className="text-[11px] text-muted-foreground font-mono mt-0.5">{subtitle}</p>
      <div className="mt-3 text-2xl font-semibold">{formatBase(debit)}</div>
      <p className="text-xs text-muted-foreground mt-0.5">
        {count} {unit}{count === 1 ? '' : 's'}
      </p>
      {splits && splits.length > 0 && (
        <div className="mt-3 pt-3 border-t space-y-1">
          {splits.map((s) => (
            <div key={s.label} className="flex items-center justify-between text-xs">
              <span className="text-muted-foreground">{s.label}</span>
              <span className="font-mono">{formatBase(s.amount)}</span>
            </div>
          ))}
        </div>
      )}
    </div>
  )
}

function PreviewOrderList({
  title, rows,
}: {
  title: string
  rows: Array<{ id: string; label: string; amount: number }>
}) {
  const [open, setOpen] = useState(false)
  return (
    <div className="mt-4 border-t pt-3">
      <button
        type="button"
        className="flex items-center gap-2 text-xs font-medium text-muted-foreground hover:text-foreground"
        onClick={() => setOpen((p) => !p)}
      >
        {open
          ? <ChevronDown className="h-3.5 w-3.5" />
          : <ChevronRight className="h-3.5 w-3.5" />}
        {title} ({rows.length})
      </button>
      {open && (
        <div className="mt-2 max-h-64 overflow-y-auto">
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>Order</TableHead>
                <TableHead className="text-right">Amount</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {rows.map((r) => (
                <TableRow key={r.id}>
                  <TableCell className="font-mono text-xs">{r.label}</TableCell>
                  <TableCell className="text-right font-mono text-xs">{formatBase(r.amount)}</TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </div>
      )}
    </div>
  )
}

function PreviewShipmentList({ shipments }: { shipments: AccountingBatchPreview['groupB']['shipments'] }) {
  const [open, setOpen] = useState(false)
  return (
    <div className="mt-4 border-t pt-3">
      <button
        type="button"
        className="flex items-center gap-2 text-xs font-medium text-muted-foreground hover:text-foreground"
        onClick={() => setOpen((p) => !p)}
      >
        {open
          ? <ChevronDown className="h-3.5 w-3.5" />
          : <ChevronRight className="h-3.5 w-3.5" />}
        B contributing shipments ({shipments.length})
      </button>
      {open && (
        <div className="mt-2 max-h-64 overflow-y-auto">
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>Order</TableHead>
                <TableHead className="text-right">Revenue</TableHead>
                <TableHead className="text-right">COGS</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {shipments.map((s) => (
                <TableRow key={s.id}>
                  <TableCell className="font-mono text-xs">{s.displayOrderNumber}</TableCell>
                  <TableCell className="text-right font-mono text-xs">{formatBase(s.revenue)}</TableCell>
                  <TableCell className="text-right font-mono text-xs">{formatBase(s.cogs)}</TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </div>
      )}
    </div>
  )
}

function HistoryStatusBadge({ entries }: { entries: Array<{ status: string }> }) {
  const anyFailed = entries.some((e) => e.status === 'FAILED')
  const anyPending = entries.some((e) => e.status === 'PENDING' || e.status === 'PROCESSING')
  if (anyFailed) return <Badge variant="destructive" className="text-[10px]">Failed</Badge>
  if (anyPending) return <Badge variant="outline" className="text-[10px]">Pending</Badge>
  return <Badge variant="default" className="text-[10px]">Synced</Badge>
}

function HistoryEntryRow({
  label, entry,
}: {
  label: string
  entry: NonNullable<AccountingBatchHistoryDay['a1']>
}) {
  const router = useRouter()
  const formatDateTime = useFormatDateTime()
  const formatRelative = (iso: string) => formatDateTime(iso, { dateStyle: 'medium', timeStyle: 'short' })
  const [retrying, setRetrying] = useState(false)
  const [retryMsg, setRetryMsg] = useState<string | null>(null)
  const canRetry = entry.status === 'FAILED' || (entry.status === 'PENDING' && entry.retryCount > 0)

  async function handleRetry() {
    setRetryMsg(null)
    setRetrying(true)
    try {
      const res = await retryFailedAccountingSync(entry.id, entry.attemptRevision)
      if (res.success) {
        setRetryMsg(`Reset ${res.reset} entry — will retry on next sync cycle`)
        router.refresh()
      } else {
        setRetryMsg(`Error: ${res.error}`)
      }
    } finally {
      setRetrying(false)
    }
  }

  return (
    <div className="px-3 py-3 space-y-2">
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <p className="text-xs font-semibold">{label}</p>
          <p className="text-[11px] text-muted-foreground truncate">{entry.narration}</p>
          <p className="text-[10px] text-muted-foreground mt-0.5">
            Created {formatRelative(entry.createdAt)}
            {entry.syncedAt ? ` · Synced ${formatRelative(entry.syncedAt)}` : ''}
          </p>
        </div>
        <div className="text-right shrink-0 flex items-start gap-2">
          <div>
            <div className="text-sm font-mono">{formatBase(entry.totalDebit)}</div>
            <div className="text-[10px] mt-0.5">
              {STATUS_BADGE[entry.status]?.label ?? entry.status}
            </div>
            {entry.standingLabel && (
              <div className="text-[10px] mt-0.5 text-amber-700 dark:text-amber-400" title={entry.standingDetail} data-testid="batch-history-standing">
                {entry.standingLabel}
              </div>
            )}
          </div>
          {canRetry && (
            <Button
              type="button"
              variant="outline"
              size="sm"
              className="h-7 w-7 p-0"
              title="Reset retries and re-queue"
              onClick={handleRetry}
              disabled={retrying}
            >
              {retrying ? <Loader2 className="h-3 w-3 animate-spin" /> : <RotateCcw className="h-3 w-3" />}
            </Button>
          )}
        </div>
      </div>
      {entry.errorMessage && (
        <div className="text-[11px] text-destructive">
          Error (attempt {entry.retryCount}): {entry.errorMessage}
        </div>
      )}
      {canRetry && (
        // o3d-wahn: the per-row half of the same caution — Xero's key is six minutes old at most.
        <div className="text-[11px] text-muted-foreground">{accountingRetryDuplicateCaution('xero')}</div>
      )}
      {retryMsg && (
        <div className={`text-[11px] ${retryMsg.startsWith('Error') ? 'text-destructive' : 'text-green-600 dark:text-green-400'}`}>
          {retryMsg}
        </div>
      )}
      {entry.lines.length > 0 && (
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead className="h-7 text-[10px]">Account</TableHead>
              <TableHead className="h-7 text-[10px]">Description</TableHead>
              <TableHead className="h-7 text-[10px] text-right">Debit</TableHead>
              <TableHead className="h-7 text-[10px] text-right">Credit</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {entry.lines.map((l, idx) => (
              <TableRow key={idx}>
                <TableCell className="font-mono text-[11px] py-1.5">{l.accountCode || '—'}</TableCell>
                <TableCell className="text-[11px] py-1.5">{l.description}</TableCell>
                <TableCell className="text-right font-mono text-[11px] py-1.5">{l.debit > 0 ? formatBase(l.debit) : ''}</TableCell>
                <TableCell className="text-right font-mono text-[11px] py-1.5">{l.credit > 0 ? formatBase(l.credit) : ''}</TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      )}
    </div>
  )
}
