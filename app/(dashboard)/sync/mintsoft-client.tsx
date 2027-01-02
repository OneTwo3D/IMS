'use client'

import { HelpLink } from '@/components/help/help-link'
import { MINTSOFT_HELP } from '@/lib/connectors/mintsoft/help-topics'
import { useEffect, useRef, useState, useTransition } from 'react'
import { SYNC_SECTIONS } from '@/lib/domain/needs-attention/sync-sections'
import { useResyncedState } from '@/lib/react/use-render-sync'
import { useRouter } from 'next/navigation'
import Link from 'next/link'
import { AlertTriangle, Check, Loader2, Plus, RefreshCw, RotateCcw, Settings2, Trash2 } from 'lucide-react'
import {
  confirmMintsoftAlignmentMode,
  deleteMintsoftBinding,
  ignoreMintsoftSkuRenameHoldAction,
  resetMintsoftContentRefusalAction,
  listMintsoftKeptBundleClaims,
  resolveMintsoftKeptBundleClaim,
  restockMintsoftReturnInboxItem,
  runMintsoftBundleVerifyNow,
  runMintsoftProductVerifyNow,
  runMintsoftReturnsSyncNow,
  runMintsoftStockSyncNow,
  saveMintsoftBinding,
  saveMintsoftConnectionSettings,
  testMintsoftConnection,
  updateMintsoftReturnInboxStatus,
  type MintsoftBindingRow,
  type MintsoftDashboardData,
} from '@/app/actions/mintsoft-sync'
import { bundleAbsentConfirmationText, BUNDLE_CLAIM_RESOLUTION_PLACE } from '@/lib/connectors/mintsoft/sync/bundle-create-outcome'
import { ProductLink } from '@/components/inventory/product-link'
import { useFormatDateTime } from '@/components/providers/timezone-provider'
import { Button } from '@/components/ui/button'
import { useStepUpReauth, isFreshAuthFailure, type MaybeFreshAuthFailure } from '@/components/auth/use-step-up-reauth'
import { Card } from '@/components/ui/card'
import { ConfirmDialog } from '@/components/ui/confirm-dialog'
import { useConfirmAction } from '@/components/ui/use-confirm-action'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Select } from '@/components/ui/select'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table'
import { MintsoftCourierMapSection, MintsoftOrderDispatchSection, MintsoftSendIossNumberSection } from './mintsoft-courier-map'
import { Textarea } from '@/components/ui/textarea'
import { MergeCandidatesSection } from './merge-candidates-section'
import { isQuarantineWarehouseType } from '@/lib/domain/inventory/quarantine-warehouse-type'
import { initialRestockWarehouseId, restockWarehouseOptions, resolveRestockWarehouseId } from '@/lib/domain/inventory/restock-warehouse-options'
import { wmsUnsellableWriteOffAdvice } from '@/lib/domain/inventory/wms-unsellable-advice'
import { ProductIdentity } from '@/components/inventory/product-identity'
import { StatusBadge, ToneBadge } from '@/components/ui/status-badge'

type Props = {
  data: MintsoftDashboardData
  /**
   * WHETHER THE MINTSOFT CONNECTION IS SET UP — a PROP, not a field of `data`
   * (PR #680 (WMS connector removal) round 14, Codex HIGH 2).
   *
   * It used to be `data.status.configured`, recomputed by the DTO builder from the raw stored base
   * URL. A malformed base URL is non-blank, so that copy said "Configured" and left Run Product
   * Verify / Run Bundle Verify / Poll Returns ENABLED for a connection that could not make one call
   * — while the registry envelope right beside it said the opposite. The field is gone; this is the
   * envelope's own verdict (`WmsSyncDashboardData.configured` → `isWmsConnectorConfigured` →
   * `MintsoftConnector.isConfigured()`), handed in by app/(dashboard)/sync/wms-sync-panel.tsx.
   */
  configured: boolean
}

/** The stock sync mode names the Add Binding dialog and the help page use. */
const STOCK_SYNC_MODE_LABELS: Record<string, string> = { DISABLED: 'Disabled', NOTIFICATION_ONLY: 'Notification Only', ALIGN_TO_WMS: 'Align To WMS' }

const RECEIPT_REVIEW_WARNING_LABELS: Record<string, string> = {
  cost_layer_snapshot_missing: 'Cost-layer snapshot missing',
  missing_local_line: 'IMS line missing',
  // o3d-btiw: the ASN line exists in IMS but the warehouse returned no item for it.
  missing_remote_line: 'Mintsoft line missing',
  // o3d-papk: the purchase order was cancelled or closed; nothing may be received against it.
  parent_not_receivable: 'Purchase order cancelled or closed',
  received_over_expected: 'Over-received',
  remote_regression: 'Mintsoft quantity decreased',
  // o3d-btiw: Mintsoft served no usable QuantityBooked, so how much was booked in is UNKNOWN. It is
  // not zero, and it cannot be approved away — the warehouse has to answer.
  remote_quantity_unreadable: 'Mintsoft quantity unreadable',
  unsupported_source_type: 'Unsupported source line',
}

const RECEIPT_REVIEW_BLOCKING_WARNINGS = new Set([
  'cost_layer_snapshot_missing',
  'missing_local_line',
  'missing_remote_line',
  'parent_not_receivable',
  'remote_quantity_unreadable',
  'remote_regression',
  'unsupported_source_type',
])

function formatThresholdSummary(
  thresholds: { absoluteDelta: number | null; percentDelta: number | null; alignDownMaxSkus?: number | null; alignDownMaxPercent?: number | null; alignDownMaxValue?: number | null; alignDownDailyCap?: number | null } | null,
): string {
  if (!thresholds) return 'Default'
  const parts: string[] = []
  if (thresholds.absoluteDelta != null) parts.push(`Abs ${thresholds.absoluteDelta}`)
  if (thresholds.percentDelta != null) parts.push(`${thresholds.percentDelta}%`)
  if (thresholds.alignDownMaxSkus != null) parts.push(`run ≤ ${thresholds.alignDownMaxSkus} SKUs`)
  if (thresholds.alignDownMaxPercent != null) parts.push(`run ≤ ${thresholds.alignDownMaxPercent}% of SKUs`)
  if (thresholds.alignDownMaxValue != null) parts.push(`run ≤ ${thresholds.alignDownMaxValue} value`)
  if (thresholds.alignDownDailyCap != null) parts.push(`24h ≤ ${thresholds.alignDownDailyCap} written off`)
  return parts.length > 0 ? parts.join(' / ') : 'Default'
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

function ReceiptReviewWarnings({ warnings }: { warnings: string[] }) {
  if (warnings.length === 0) return <span className="text-muted-foreground">Review required</span>

  return (
    <div className="flex flex-wrap gap-1">
      {warnings.map((warning) => {
        const blocking = RECEIPT_REVIEW_BLOCKING_WARNINGS.has(warning)
        return (
          <ToneBadge key={warning} tone={blocking ? 'danger' : 'warning'} size="sm" className="whitespace-normal">
            {RECEIPT_REVIEW_WARNING_LABELS[warning] ?? warning}
          </ToneBadge>
        )
      })}
    </div>
  )
}

export function MintsoftClient({ data, configured }: Props) {
  const formatDateTime = useFormatDateTime()
  const router = useRouter()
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
  const savedTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const defaultWarehouseId = data.warehouses.find((warehouse) => warehouse.active)?.id ?? ''
  const defaultExternalWarehouseId = data.externalWarehouses[0]?.externalId ?? ''
  const [isConnectionDialogOpen, setIsConnectionDialogOpen] = useState(false)
  const [isBindingDialogOpen, setIsBindingDialogOpen] = useState(false)
  // Confirmation for the two row actions that change what a warehouse does: going live with stock
  // corrections, and deactivating the binding.
  const [bindingDialog, setBindingDialog] = useState<{ kind: 'go-live' | 'deactivate' | 'reactivate'; binding: MintsoftBindingRow } | null>(null)
  const [bindingDialogError, setBindingDialogError] = useState<string | null>(null)
  // Recipients and thresholds of an EXISTING binding (the create dialog cannot save one).
  const [alertEdit, setAlertEdit] = useState<{ binding: MintsoftBindingRow; recipients: string; absoluteDelta: string; percentDelta: string } | null>(null)
  const [alertEditError, setAlertEditError] = useState<string | null>(null)
  const [isRestockDialogOpen, setIsRestockDialogOpen] = useState(false)
  const [label, setLabel] = useState(data.connection.label)
  const [baseUrl, setBaseUrl] = useState(data.connection.baseUrl)
  const [authMode, setAuthMode] = useState(data.connection.authMode)
  const [staticApiKey, setStaticApiKey] = useState('')
  const [username, setUsername] = useState(data.connection.username)
  const [password, setPassword] = useState('')
  const [webhookSecret, setWebhookSecret] = useState('')
  const [orderLookupConnector, setOrderLookupConnector] = useState(data.connection.orderLookupConnector)
  const [active, setActive] = useState(data.connection.active ? 'true' : 'false')
  const [bindingActive, setBindingActive] = useState('true')
  const [warehouseId, setWarehouseId] = useState(defaultWarehouseId)
  const [externalWarehouseId, setExternalWarehouseId] = useState(defaultExternalWarehouseId)
  const [stockSyncMode, setStockSyncMode] = useState<'DISABLED' | 'NOTIFICATION_ONLY' | 'ALIGN_TO_WMS'>('NOTIFICATION_ONLY')
  const [alignDownReasonId, setAlignDownReasonId] = useState('')
  const [bundleSyncDirection, setBundleSyncDirection] = useState<'DISABLED' | 'IMS_TO_WMS' | 'WMS_TO_IMS'>('DISABLED')
  const [returnsMode, setReturnsMode] = useState<'DISABLED' | 'POLL' | 'WEBHOOK'>('DISABLED')
  const [syncFrequencyMinutes, setSyncFrequencyMinutes] = useState('60')
  const [absoluteDelta, setAbsoluteDelta] = useState('')
  const [percentDelta, setPercentDelta] = useState('')
  const [alignDownMaxSkus, setAlignDownMaxSkus] = useState('')
  const [alignDownMaxPercent, setAlignDownMaxPercent] = useState('')
  const [alignDownMaxValue, setAlignDownMaxValue] = useState('')
  const [alignDownDailyCap, setAlignDownDailyCap] = useState('')
  const [reportRecipients, setReportRecipients] = useState('')
  const [restockItemId, setRestockItemId] = useState('')
  const [restockItemSku, setRestockItemSku] = useState('')
  // The warehouse the return arrived at (its binding decides how an unsellable unit is written off).
  const [restockItemWarehouseCode, setRestockItemWarehouseCode] = useState<string | null>(null)
  const [restockWarehouseId, setRestockWarehouseId] = useState(defaultWarehouseId)
  const [restockReasonId, setRestockReasonId] = useState('')
  // Switch return_condition_check_enabled: the operator states the returned items' condition; unsellable goes to a quarantine warehouse.
  const [restockCondition, setRestockCondition] = useState<'' | 'SELLABLE' | 'UNSELLABLE'>('')
  const [error, setError] = useState('')
  const [feedbackMessage, setFeedbackMessage] = useState('')
  const [saved, setSaved] = useState(false)
  const [testingConnection, setTestingConnection] = useState(false)
  const orderLookupConnectorRequired = data.orderLookupConnectorRequired

  useEffect(() => {
    return () => {
      if (savedTimeoutRef.current) clearTimeout(savedTimeoutRef.current)
    }
  }, [])

  function flashSaved(message: string) {
    setFeedbackMessage(message)
    setSaved(true)
    if (savedTimeoutRef.current) clearTimeout(savedTimeoutRef.current)
    savedTimeoutRef.current = setTimeout(() => setSaved(false), 3000)
  }

  function resetConnectionForm() {
    setLabel(data.connection.label)
    setBaseUrl(data.connection.baseUrl)
    setUsername(data.connection.username)
    setPassword('')
    setWebhookSecret('')
    setOrderLookupConnector(data.connection.orderLookupConnector)
    setActive(data.connection.active ? 'true' : 'false')
  }

  function resetBindingForm() {
    setBindingActive('true')
    setWarehouseId(defaultWarehouseId)
    setExternalWarehouseId(defaultExternalWarehouseId)
    setStockSyncMode('NOTIFICATION_ONLY')
    setAlignDownReasonId('')
    setBundleSyncDirection('DISABLED')
    setReturnsMode('DISABLED')
    setSyncFrequencyMinutes('60')
    setAbsoluteDelta('')
    setPercentDelta('')
    setAlignDownMaxSkus('')
    setAlignDownMaxPercent('')
    setAlignDownMaxValue('')
    setAlignDownDailyCap('')
    setReportRecipients('')
  }

  // This dialog only CREATES a binding (it sends no id), so a warehouse that already has one cannot be saved from here: the dialog says so and points at the
  // bindings table. Switching the warehouse starts the form afresh (keeping the chosen warehouse) so values typed for one warehouse never ride along to another.
  function selectBindingWarehouse(nextWarehouseId: string) {
    resetBindingForm()
    setWarehouseId(nextWarehouseId)
  }
  const boundWarehouseBinding = data.bindings.find((binding) => binding.warehouseId === warehouseId) ?? null

  function handleConnectionDialogOpenChange(open: boolean) {
    if (open) resetConnectionForm()
    setIsConnectionDialogOpen(open)
    if (!open) resetConnectionForm()
  }

  function handleBindingDialogOpenChange(open: boolean) {
    if (open) resetBindingForm()
    setIsBindingDialogOpen(open)
    if (!open) resetBindingForm()
  }

  function handleRestockDialogOpenChange(open: boolean) {
    setIsRestockDialogOpen(open)
    if (!open) {
      setRestockItemId('')
      setRestockItemSku('')
      setRestockWarehouseId(defaultWarehouseId)
      setRestockReasonId('')
      setRestockCondition('')
      setRestockItemWarehouseCode(null)
    }
  }

  function handleSaveConnection() {
    setError('')
    startTransition(async () => {
      const result = await withStepUp(() => saveMintsoftConnectionSettings({
        label,
        baseUrl,
        authMode,
        staticApiKey,
        username,
        password,
        webhookSecret,
        orderLookupConnector,
        active: active === 'true',
      }))

      if (!result.success) {
        setError(result.error ?? 'Failed to save Mintsoft connection')
        return
      }

      handleConnectionDialogOpenChange(false)
      flashSaved(result.message ?? 'Connection verified with Mintsoft.')
      router.refresh()
    })
  }

  async function handleTestConnection() {
    setError('')
    setFeedbackMessage('')
    setTestingConnection(true)
    try {
      const result = await testMintsoftConnection({
        label,
        baseUrl,
        authMode,
        staticApiKey,
        username,
        password,
        webhookSecret,
        orderLookupConnector,
        active: active === 'true',
      })

      if (!result.success) {
        setError(result.error ?? 'Mintsoft connection test failed.')
        return
      }

      flashSaved(result.message ?? 'Connection verified with Mintsoft.')
      router.refresh()
    } finally {
      setTestingConnection(false)
    }
  }

  function handleCreateBinding() {
    setError('')
    startTransition(async () => {
      const result = await saveMintsoftBinding({
        warehouseId,
        externalWarehouseId,
        active: bindingActive === 'true',
        stockSyncMode,
        alignDownReasonId: stockSyncMode === 'ALIGN_TO_WMS' && alignDownReasonId ? alignDownReasonId : null,
        bundleSyncDirection,
        returnsMode,
        syncFrequencyMinutes: Number.parseInt(syncFrequencyMinutes, 10) || 60,
        discrepancyThresholds: {
          absoluteDelta: absoluteDelta.trim() ? Number(absoluteDelta) : null,
          percentDelta: percentDelta.trim() ? Number(percentDelta) : null,
          alignDownMaxSkus: alignDownMaxSkus.trim() ? Number(alignDownMaxSkus) : null,
          alignDownMaxPercent: alignDownMaxPercent.trim() ? Number(alignDownMaxPercent) : null,
          alignDownMaxValue: alignDownMaxValue.trim() ? Number(alignDownMaxValue) : null,
          alignDownDailyCap: alignDownDailyCap.trim() ? Number(alignDownDailyCap) : null,
        },
        reportRecipients: reportRecipients
          .split(/[\n,]/)
          .map((recipient) => recipient.trim())
          .filter(Boolean),
      })

      if (!result.success) {
        setError(result.error ?? 'Failed to save Mintsoft binding')
        return
      }

      handleBindingDialogOpenChange(false)
      flashSaved('Mintsoft binding saved')
      router.refresh()
    })
  }

  // 6oyu.1: change the align-down write-off reason on an existing ALIGN binding.
  // saveMintsoftBinding replaces the whole binding, so send the row's current
  // values alongside the new reason.
  function handleChangeAlignDownReason(binding: MintsoftBindingRow, nextReasonId: string) {
    setError('')
    startTransition(async () => {
      const result = await saveMintsoftBinding({
        id: binding.id,
        warehouseId: binding.warehouseId,
        externalWarehouseId: binding.externalWarehouseId,
        active: binding.active,
        stockSyncMode: binding.stockSyncMode as 'DISABLED' | 'NOTIFICATION_ONLY' | 'ALIGN_TO_WMS',
        stockMasterSystem: binding.stockMasterSystem as 'IMS' | 'WMS',
        bundleSyncDirection: binding.bundleSyncDirection as 'DISABLED' | 'IMS_TO_WMS' | 'WMS_TO_IMS',
        returnsMode: binding.returnsMode as 'DISABLED' | 'POLL' | 'WEBHOOK',
        syncFrequencyMinutes: binding.syncFrequencyMinutes,
        discrepancyThresholds: binding.discrepancyThresholds ?? undefined,
        reportRecipients: binding.reportRecipients,
        alignDownReasonId: nextReasonId || null,
      })

      if (!result.success) {
        setError(result.error ?? 'Failed to update the align-down reason')
        return
      }

      flashSaved(nextReasonId ? 'Align-down reason saved — downward corrections enabled' : 'Align-down reason cleared — downward corrections manual')
      router.refresh()
    })
  }

  // saveMintsoftBinding replaces the whole binding, so send the row's current values alongside the new returns warehouse ('' = the binding's own).
  // The other whole-binding saves leave returnsWarehouseId out, which the server reads as "not part of this save".
  function handleChangeReturnsWarehouse(binding: MintsoftBindingRow, nextWarehouseId: string) {
    setError('')
    startTransition(async () => {
      const result = await saveMintsoftBinding({
        id: binding.id,
        warehouseId: binding.warehouseId,
        externalWarehouseId: binding.externalWarehouseId,
        active: binding.active,
        stockSyncMode: binding.stockSyncMode as 'DISABLED' | 'NOTIFICATION_ONLY' | 'ALIGN_TO_WMS',
        stockMasterSystem: binding.stockMasterSystem as 'IMS' | 'WMS',
        bundleSyncDirection: binding.bundleSyncDirection as 'DISABLED' | 'IMS_TO_WMS' | 'WMS_TO_IMS',
        returnsMode: binding.returnsMode as 'DISABLED' | 'POLL' | 'WEBHOOK',
        syncFrequencyMinutes: binding.syncFrequencyMinutes,
        discrepancyThresholds: binding.discrepancyThresholds ?? undefined,
        reportRecipients: binding.reportRecipients,
        // Only an Align To WMS binding keeps a write-off reason (the server validates a supplied one even on a disabled binding, so a stale inactive reason would block this save).
        alignDownReasonId: binding.stockSyncMode === 'ALIGN_TO_WMS' ? binding.alignDownReasonId : null,
        returnsWarehouseId: nextWarehouseId || null,
      })
      if (!result.success) {
        setError(result.error ?? 'Failed to update the returns warehouse')
        return
      }
      flashSaved(nextWarehouseId ? 'Returns warehouse saved' : 'Returns now go to the binding warehouse')
      router.refresh()
    })
  }

  // Re-activate an existing deactivated binding through the same whole-binding save (so the returns-warehouse and main-warehouse checks run).
  // It comes back in the stock sync mode it was left in: Deactivate forces DISABLED (IMS stock master), and no screen here changes an existing binding's mode,
  // so a re-activated binding stays Disabled. returnsWarehouseId is left out (the stored value is re-checked).
  function handleReactivateBinding(binding: MintsoftBindingRow) {
    setError('')
    startTransition(async () => {
      const result = await saveMintsoftBinding({
        id: binding.id,
        warehouseId: binding.warehouseId,
        externalWarehouseId: binding.externalWarehouseId,
        active: true,
        stockSyncMode: binding.stockSyncMode as 'DISABLED' | 'NOTIFICATION_ONLY' | 'ALIGN_TO_WMS',
        stockMasterSystem: binding.stockMasterSystem as 'IMS' | 'WMS',
        bundleSyncDirection: binding.bundleSyncDirection as 'DISABLED' | 'IMS_TO_WMS' | 'WMS_TO_IMS',
        returnsMode: binding.returnsMode as 'DISABLED' | 'POLL' | 'WEBHOOK',
        syncFrequencyMinutes: binding.syncFrequencyMinutes,
        discrepancyThresholds: binding.discrepancyThresholds ?? undefined,
        reportRecipients: binding.reportRecipients,
        alignDownReasonId: binding.stockSyncMode === 'ALIGN_TO_WMS' ? binding.alignDownReasonId : null,
      })
      if (!result.success) {
        setError(result.error ?? 'Failed to re-activate the Mintsoft binding')
        return
      }
      flashSaved('Mintsoft binding re-activated (stock sync mode unchanged)')
      router.refresh()
    })
  }

  function openAlertEdit(binding: MintsoftBindingRow) {
    setAlertEditError(null)
    setAlertEdit({
      binding,
      recipients: binding.reportRecipients.join('\n'),
      absoluteDelta: binding.discrepancyThresholds?.absoluteDelta?.toString() ?? '',
      percentDelta: binding.discrepancyThresholds?.percentDelta?.toString() ?? '',
    })
  }

  // saveMintsoftBinding replaces the whole binding: every other value is the row's own, including the align-down limits stored beside the thresholds.
  function handleSaveAlerts() {
    if (!alertEdit) return
    const { binding } = alertEdit
    setAlertEditError(null)
    startTransition(async () => {
      const result = await saveMintsoftBinding({
        id: binding.id,
        warehouseId: binding.warehouseId,
        externalWarehouseId: binding.externalWarehouseId,
        active: binding.active,
        stockSyncMode: binding.stockSyncMode as 'DISABLED' | 'NOTIFICATION_ONLY' | 'ALIGN_TO_WMS',
        stockMasterSystem: binding.stockMasterSystem as 'IMS' | 'WMS',
        bundleSyncDirection: binding.bundleSyncDirection as 'DISABLED' | 'IMS_TO_WMS' | 'WMS_TO_IMS',
        returnsMode: binding.returnsMode as 'DISABLED' | 'POLL' | 'WEBHOOK',
        syncFrequencyMinutes: binding.syncFrequencyMinutes,
        discrepancyThresholds: {
          ...(binding.discrepancyThresholds ?? {}),
          absoluteDelta: alertEdit.absoluteDelta.trim() ? Number(alertEdit.absoluteDelta) : null,
          percentDelta: alertEdit.percentDelta.trim() ? Number(alertEdit.percentDelta) : null,
        },
        reportRecipients: alertEdit.recipients.split(/[\n,]/).map((recipient) => recipient.trim()).filter(Boolean),
        alignDownReasonId: binding.stockSyncMode === 'ALIGN_TO_WMS' ? binding.alignDownReasonId : null,
      })
      if (!result.success) {
        setAlertEditError(result.error ?? 'Failed to save the alert settings')
        return
      }
      setAlertEdit(null)
      flashSaved('Stock alert settings saved')
      router.refresh()
    })
  }

  function openBindingDialog(kind: 'go-live' | 'deactivate' | 'reactivate', binding: MintsoftBindingRow) {
    setBindingDialogError(null)
    setBindingDialog({ kind, binding })
  }

  function handleDeleteBinding(id: string) {
    setError('')
    startTransition(async () => {
      const result = await deleteMintsoftBinding(id)
      if (!result.success) {
        setBindingDialogError(result.error ?? 'Failed to deactivate Mintsoft binding')
        return
      }

      setBindingDialog(null)
      flashSaved('Mintsoft binding deactivated')
      router.refresh()
    })
  }

  function handleConfirmAlignment(bindingId: string, typedWarehouseCode: string) {
    setError('')
    startTransition(async () => {
      const result = await confirmMintsoftAlignmentMode(bindingId, { confirmed: true, typedName: typedWarehouseCode })
      if (!result.success) {
        setBindingDialogError(result.error ?? 'Failed to confirm alignment mode')
        return
      }

      setBindingDialog(null)
      router.refresh()
      flashSaved('Mintsoft alignment mode confirmed')
    })
  }

  function handleRunSyncNow(id: string) {
    setError('')
    startTransition(async () => {
      const result = await runMintsoftStockSyncNow(id)
      if (!result.success) {
        setError(result.error ?? 'Failed to run Mintsoft stock sync')
        return
      }

      flashSaved(result.message ?? 'Mintsoft stock sync started')
      router.refresh()
    })
  }

  const { ask, dialog } = useConfirmAction()

  function confirmProductVerify() {
    ask({
      title: 'Run product verify now?',
      description: <p>IMS checks every eligible product against Mintsoft and sends differences to Mintsoft, as the scheduled product verify does. Depending on the settings this can create, change or delete Mintsoft products.</p>,
      confirmLabel: 'Run product verify',
      run: handleRunProductVerify,
    })
  }

  function confirmBundleVerify() {
    ask({
      title: 'Run bundle verify now?',
      description: <p>IMS checks kits against Mintsoft bundles. For warehouses set to send bundles from IMS to Mintsoft, it can create bundles in Mintsoft.</p>,
      confirmLabel: 'Run bundle verify',
      run: handleRunBundleVerify,
    })
  }

  // Only a binding that has gone live changes stock on a run; a dry run or notification-only run just compares.
  function handleSyncNowClick(binding: MintsoftBindingRow) {
    if (binding.stockSyncMode !== 'ALIGN_TO_WMS' || !binding.alignmentConfirmedAt) {
      handleRunSyncNow(binding.id)
      return
    }
    ask({
      title: `Sync stock now for ${binding.warehouseCode}?`,
      description: <p>This warehouse is live: IMS stock for <strong>{binding.warehouseCode}</strong> is corrected to Mintsoft&apos;s figures where this binding allows it, and stock adjustments are booked.</p>,
      confirmLabel: 'Sync now',
      run: () => handleRunSyncNow(binding.id),
    })
  }

  function confirmReturnStatus(item: { id: string; externalReturnId: string }, status: 'QUARANTINED' | 'DISMISSED') {
    const dismiss = status === 'DISMISSED'
    ask({
      title: `${dismiss ? 'Dismiss' : 'Quarantine'} return ${item.externalReturnId}?`,
      description: dismiss
        ? <p>The return is marked as dismissed. No stock is booked. You can still review, quarantine or restock it later.</p>
        : <p>The return is marked as quarantined. This is a label only: no stock is moved or booked.</p>,
      confirmLabel: dismiss ? 'Dismiss return' : 'Mark quarantined',
      destructive: dismiss,
      run: () => handleUpdateReturnStatus(item.id, status),
    })
  }

  function handleRunProductVerify() {
    setError('')
    startTransition(async () => {
      const result = await runMintsoftProductVerifyNow()
      if (!result.success) {
        setError(result.error ?? 'Failed to run Mintsoft product verify')
        return
      }

      flashSaved(result.message ?? 'Mintsoft product verify completed')
      router.refresh()
    })
  }

  function handleRunBundleVerify() {
    setError('')
    startTransition(async () => {
      const result = await runMintsoftBundleVerifyNow()
      if (!result.success) {
        setError(result.error ?? 'Failed to run Mintsoft bundle verify')
        return
      }

      flashSaved(result.message ?? 'Mintsoft bundle verify completed')
      router.refresh()
    })
  }

  function handleResolveKeptClaim(
    claim: { id: string; claimValue: string; sku: string; releaseWindowMinutes: number },
    resolution: { kind: 'link'; externalBundleId: string } | { kind: 'absent' },
  ) {
    if (resolution.kind === 'absent' && !window.confirm(bundleAbsentConfirmationText(claim.sku, claim.releaseWindowMinutes))) return
    setError('')
    startTransition(async () => {
      const result = await resolveMintsoftKeptBundleClaim({ claimId: claim.id, claimValue: claim.claimValue, resolution })
      if (!result.success) {
        setError(result.error ?? 'Failed to resolve the bundle claim')
        return
      }
      flashSaved(result.message ?? 'Bundle claim resolved')
      router.refresh()
    })
  }

  function handleIgnoreSkuRenameHold(discrepancyId: string) {
    const note = window.prompt('This ends the order-push hold: orders carrying the new SKU will be pushed with it. Only do this if the warehouse already has that SKU, or the product no longer syncs. Why can the hold end?')
    if (!note || note.trim() === '') return
    setError('')
    startTransition(async () => {
      let result: MaybeFreshAuthFailure & { success?: boolean; error?: string } = await ignoreMintsoftSkuRenameHoldAction(discrepancyId, note)
      if (isFreshAuthFailure(result) && (await promptReauth())) result = await ignoreMintsoftSkuRenameHoldAction(discrepancyId, note)
      if (isFreshAuthFailure(result)) return setError('A fresh sign-in is needed to end the hold.')
      if (result.success !== true) return setError(result.error ?? 'The hold was not ended.')
      router.refresh()
    })
  }

  function handleResetContentRefusal(productId: string) {
    if (!window.confirm('Offer this content to Mintsoft again on the next product sync? Do this when the cause was on the Mintsoft side (for example the image host was down). If Mintsoft refuses it again IMS starts counting from one.')) return
    setError('')
    startTransition(async () => {
      let result: MaybeFreshAuthFailure & { success?: boolean; error?: string; message?: string } = await resetMintsoftContentRefusalAction(productId)
      if (isFreshAuthFailure(result) && (await promptReauth())) result = await resetMintsoftContentRefusalAction(productId)
      if (isFreshAuthFailure(result)) return setError('A fresh sign-in is needed to reset the refusal.')
      if (result.success !== true) return setError(result.error ?? 'The refusal was not reset.')
      router.refresh()
    })
  }

  function handleRunReturnsSync() {
    setError('')
    startTransition(async () => {
      const result = await runMintsoftReturnsSyncNow()
      if (!result.success) {
        setError(result.error ?? 'Failed to run Mintsoft returns sync')
        return
      }

      flashSaved(result.message ?? 'Mintsoft returns sync completed')
      router.refresh()
    })
  }

  function handleUpdateReturnStatus(id: string, status: 'UNDER_REVIEW' | 'QUARANTINED' | 'DISMISSED') {
    setError('')
    startTransition(async () => {
      const result = await updateMintsoftReturnInboxStatus(id, status)
      if (!result.success) {
        setError(result.error ?? 'Failed to update Mintsoft return inbox item')
        return
      }

      flashSaved(`Return marked ${status.toLowerCase().replace(/_/g, ' ')}`)
      router.refresh()
    })
  }

  function handleOpenRestockDialog(item: { id: string; sku: string | null; warehouseCode: string | null }) {
    setRestockItemId(item.id)
    setRestockItemSku(item.sku ?? '')
    setRestockItemWarehouseCode(item.warehouseCode)
    // Never preselect a warehouse the server would refuse for an ordinary return (a quarantine warehouse while the condition check is on).
    setRestockWarehouseId(initialRestockWarehouseId(data.warehouses, { conditionCheck: data.returnConditionCheckEnabled, itemWarehouseCode: item.warehouseCode }))
    setRestockCondition('')
    setIsRestockDialogOpen(true)
  }

  const restockItemIsReturnsOnly = restockItemWarehouseCode != null && data.returnsOnlyWarehouseCodes.includes(restockItemWarehouseCode)
  const restockWarehouseChoices = restockWarehouseOptions(data.warehouses, { conditionCheck: data.returnConditionCheckEnabled, condition: restockCondition, returnsOnly: restockItemIsReturnsOnly })

  // The warehouse choice depends on the condition for a returns-only return (Unsellable goes to quarantine, Sellable back into stock): reset it.
  function handleRestockConditionChange(next: '' | 'SELLABLE' | 'UNSELLABLE') {
    setRestockCondition(next)
    if (!restockItemIsReturnsOnly) return
    const options = restockWarehouseOptions(data.warehouses, { conditionCheck: data.returnConditionCheckEnabled, condition: next, returnsOnly: restockItemIsReturnsOnly })
    setRestockWarehouseId(resolveRestockWarehouseId(options, restockWarehouseId, restockItemWarehouseCode))
  }

  function handleRestockReturn() {
    setError('')
    startTransition(async () => {
      const result = await restockMintsoftReturnInboxItem({
        id: restockItemId,
        warehouseId: restockWarehouseId,
        adjustmentReasonId: restockReasonId || null,
        ...(data.returnConditionCheckEnabled ? { condition: restockCondition || null } : {}),
      })
      if (!result.success) {
        setError(result.error ?? 'Failed to restock Mintsoft return')
        return
      }

      handleRestockDialogOpenChange(false)
      flashSaved(result.message ?? 'Mintsoft return restocked')
      router.refresh()
    })
  }

  return (
    <div className="space-y-6">
      {stepUpDialog}
      {dialog}
      <Card className="p-6 space-y-4">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div>
            <h3 className="text-base font-semibold">Connection</h3>
            <p className="text-sm text-muted-foreground">
              Configure Mintsoft credentials, resolve callback order lookup, and run Mintsoft warehouse and product verification from one place.
            </p>
          </div>
          <HelpLink target={MINTSOFT_HELP.panel} className="ml-auto" />
          <Button type="button" variant="outline" onClick={() => handleConnectionDialogOpenChange(true)} disabled={isPending}>
            <Settings2 className="mr-2 h-4 w-4" />
            Edit Connection
          </Button>
        </div>

        <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-4">
          <div className="rounded-lg border bg-muted/20 p-3">
            <div className="text-xs text-muted-foreground">Status</div>
            <div className="mt-1 text-sm font-medium">
              {configured ? 'Configured' : 'Not configured'}
            </div>
          </div>
          <div className="rounded-lg border bg-muted/20 p-3">
            <div className="text-xs text-muted-foreground">Connection State</div>
            <div className="mt-1 text-sm font-medium">{data.connection.active ? 'Active' : 'Disabled'}</div>
          </div>
          <div className="rounded-lg border bg-muted/20 p-3">
            <div className="text-xs text-muted-foreground">Order Lookup</div>
            <div className="mt-1 text-sm font-medium">{data.connection.orderLookupConnector || 'Unset'}</div>
          </div>
          <div className="rounded-lg border bg-muted/20 p-3">
            <div className="text-xs text-muted-foreground">Warehouse Bindings</div>
            <div className="mt-1 text-sm font-medium">
              {data.status.bindingCount} binding{data.status.bindingCount === 1 ? '' : 's'}
            </div>
          </div>
        </div>

        <div className="rounded-lg border bg-muted/30 p-3 text-xs text-muted-foreground">
          Webhook endpoint: <code>/api/webhooks/mintsoft/asn-booked-in</code>
        </div>

        <div className="flex flex-wrap gap-2">
          <Button type="button" variant="outline" onClick={confirmProductVerify} disabled={isPending || !configured}>
            <RefreshCw className="mr-2 h-4 w-4" />
            Run Product Verify
          </Button>
          <Button type="button" variant="outline" onClick={confirmBundleVerify} disabled={isPending || !configured}>
            <RefreshCw className="mr-2 h-4 w-4" />
            Run Bundle Verify
          </Button>
          <Button type="button" variant="outline" onClick={handleRunReturnsSync} disabled={isPending || !configured}>
            <RefreshCw className="mr-2 h-4 w-4" />
            Poll Returns
          </Button>
        </div>

        {data.warehouseLookupError ? (
          <div className="rounded-lg border border-amber-200 bg-amber-50 p-3 text-xs text-amber-800">
            Mintsoft warehouse lookup failed: {data.warehouseLookupError}
          </div>
        ) : null}
      </Card>

      <p className="text-sm">
        <Link href="/sync/mintsoft-suppliers" className="underline">Mintsoft suppliers</Link>: map each IMS supplier to its Mintsoft supplier (needed before ASNs can be created).
      </p>
      <MintsoftCourierMapSection />

      <MintsoftOrderDispatchSection />
      <MintsoftSendIossNumberSection />

      <MergeCandidatesSection />

      <Card className="p-6 space-y-4">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div>
            <h3 className="text-base font-semibold">Warehouse Bindings</h3>
            <p className="text-sm text-muted-foreground">
              Notification-only keeps IMS as stock master. Align To WMS is align-up only and requires a completed dry run before live corrections are allowed.
            </p>
          </div>
          <Button type="button" onClick={() => handleBindingDialogOpenChange(true)} disabled={isPending}>
            <Plus className="mr-2 h-4 w-4" />
            Add Binding
          </Button>
        </div>
        {saved || error ? (
          <p role="status" className={`text-sm ${error ? 'text-destructive' : 'text-green-600'}`}>
            {error || feedbackMessage}
          </p>
        ) : null}

        <Table containerClassName="rounded-lg border max-h-[40vh]" className="min-w-[900px]">
          <TableHeader className="bg-muted/40">
            <TableRow>
              <TableHead>Warehouse</TableHead>
              <TableHead>Mintsoft Warehouse</TableHead>
              <TableHead>Returns go to</TableHead>
              <TableHead>Mode</TableHead>
              <TableHead>Thresholds</TableHead>
              <TableHead>Recipients</TableHead>
              <TableHead>Last Sync</TableHead>
              <TableHead>Status</TableHead>
              <TableHead className="text-right">Action</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {data.bindings.length === 0 ? (
              <TableRow>
                <TableCell colSpan={9} className="py-6 text-center text-muted-foreground">
                  No Mintsoft warehouse bindings yet.
                </TableCell>
              </TableRow>
            ) : (
              data.bindings.map((binding) => (
                <TableRow key={binding.id} className={!binding.active ? 'opacity-60' : ''}>
                  <TableCell>
                    <div className="font-medium">{binding.warehouseCode}</div>
                    <div className="text-xs text-muted-foreground">{binding.warehouseName}</div>
                  </TableCell>
                  <TableCell className="font-mono text-xs">{binding.externalWarehouseId}</TableCell>
                  <TableCell>
                    <Select
                      className="h-7 w-44 text-xs"
                      aria-label={`Returns go to, for ${binding.warehouseCode}`}
                      value={binding.returnsWarehouseId ?? ''}
                      disabled={isPending}
                      onChange={(event) => handleChangeReturnsWarehouse(binding, event.target.value)}
                    >
                      <option value="">Same as binding warehouse</option>
                      {data.warehouses
                        .filter((warehouse) => warehouse.active || warehouse.id === binding.returnsWarehouseId)
                        .filter((warehouse) => !data.returnConditionCheckEnabled || !isQuarantineWarehouseType(warehouse.type))
                        .filter((warehouse) => warehouse.id === binding.warehouseId || !data.bindings.some((other) => other.active && other.id !== binding.id && other.warehouseId === warehouse.id))
                        // A warehouse that is for sale or synced to the store would offer the returned unit for sale: only the binding's own warehouse (the default) or a not-for-sale, not-synced one.
                        .filter((warehouse) => warehouse.id === binding.warehouseId || warehouse.id === binding.returnsWarehouseId || (!warehouse.availableForSale && !warehouse.syncToStore))
                        .map((warehouse) => (
                          <option key={warehouse.id} value={warehouse.id}>
                            {warehouse.code} · {warehouse.name}
                          </option>
                        ))}
                    </Select>
                    <p className="mt-1 max-w-44 text-[11px] text-muted-foreground">Where polled Mintsoft returns are staged and restocked. Must match where Mintsoft really books returns: a separate warehouse here lets unsellable returns go to quarantine, which is counted twice if Mintsoft actually receives them into the main warehouse.</p>
                  </TableCell>
                  <TableCell>
                    <div className="text-sm">{STOCK_SYNC_MODE_LABELS[binding.stockSyncMode] ?? binding.stockSyncMode}</div>
                    <div className="text-xs text-muted-foreground">
                      {binding.stockMasterSystem}
                      {binding.stockSyncMode === 'ALIGN_TO_WMS' && !binding.alignmentConfirmedAt ? ' · Dry run only' : ''}
                      {binding.stockSyncMode === 'ALIGN_TO_WMS' ? (binding.alignDownReasonId ? ' · Align up + down' : ' · Align up only') : ''}
                    </div>
                    {binding.stockSyncMode === 'ALIGN_TO_WMS' && binding.alignDownReasonId && (binding.discrepancyThresholds?.absoluteDelta == null || binding.discrepancyThresholds?.percentDelta == null) ? (
                      <div className="mt-1 text-xs font-medium text-destructive" role="alert">
                        Align-down is NOT running: it needs both the Absolute and the Percent Delta Threshold, and this binding has only one. Set both.
                      </div>
                    ) : null}
                    {binding.stockSyncMode === 'ALIGN_TO_WMS' ? (
                      <Select
                        className="mt-1 h-7 w-44 text-xs"
                        value={binding.alignDownReasonId ?? ''}
                        disabled={isPending || !binding.active}
                        onChange={(event) => handleChangeAlignDownReason(binding, event.target.value)}
                      >
                        <option value="">Align-down: manual</option>
                        {data.adjustmentReasons.map((reason) => (
                          <option key={reason.id} value={reason.id} disabled={!reason.hasAccountCode}>
                            {reason.name}{reason.hasAccountCode ? '' : ' (needs GL account)'}
                          </option>
                        ))}
                      </Select>
                    ) : null}
                  </TableCell>
                  <TableCell className="text-xs text-muted-foreground">
                    {formatThresholdSummary(binding.discrepancyThresholds)}
                  </TableCell>
                  <TableCell className="text-xs text-muted-foreground">
                    {binding.reportRecipients.length > 0 ? binding.reportRecipients.join(', ') : (
                      <span className="font-medium text-destructive" role="alert">None: nobody is told about stock differences.</span>
                    )}
                    <div className="mt-1">
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        onClick={() => openAlertEdit(binding)}
                        disabled={isPending}
                        aria-label={`Edit stock alerts for ${binding.warehouseCode}`}
                      >
                        Edit alerts
                      </Button>
                    </div>
                  </TableCell>
                  <TableCell className="text-xs text-muted-foreground">{binding.lastStockSyncAt ? formatDateTime(binding.lastStockSyncAt) : 'Never'}</TableCell>
                  <TableCell className="text-xs">
                    {binding.lastStockSyncStatus
                      ? <StatusBadge domain="wmsSyncJob" status={binding.lastStockSyncStatus} size="sm" />
                      : <span className="font-medium">{binding.active ? 'Idle' : 'Inactive'}</span>}
                  </TableCell>
                  <TableCell className="text-right">
                    <div className="flex justify-end gap-1">
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        onClick={() => openBindingDialog('go-live', binding)}
                        disabled={isPending || !binding.active || binding.stockSyncMode !== 'ALIGN_TO_WMS' || !!binding.alignmentConfirmedAt || !binding.alignmentDryRunReady}
                        aria-label={`Go live with stock corrections for ${binding.warehouseCode}`}
                      >
                        <Check className="h-4 w-4" aria-hidden="true" />
                        Go live…
                      </Button>
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        onClick={() => handleSyncNowClick(binding)}
                        disabled={isPending || !binding.active || binding.stockSyncMode === 'DISABLED'}
                        aria-label={`Sync stock now for ${binding.warehouseCode}`}
                      >
                        <RefreshCw className="h-4 w-4" aria-hidden="true" />
                        Sync now
                      </Button>
                      {!binding.active ? (
                        <Button
                          type="button"
                          variant="outline"
                          size="sm"
                          onClick={() => openBindingDialog('reactivate', binding)}
                          disabled={isPending}
                          aria-label={`Re-activate binding for ${binding.warehouseCode}`}
                        >
                          <RotateCcw className="h-4 w-4" aria-hidden="true" />
                          Re-activate
                        </Button>
                      ) : null}
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        className="text-destructive"
                        onClick={() => openBindingDialog('deactivate', binding)}
                        disabled={isPending || !binding.active}
                        aria-label={`Deactivate binding for ${binding.warehouseCode}`}
                      >
                        <Trash2 className="h-4 w-4" aria-hidden="true" />
                        Deactivate…
                      </Button>
                    </div>
                  </TableCell>
                </TableRow>
              ))
            )}
          </TableBody>
        </Table>
      </Card>

      <Card className="p-6 space-y-4">
        <div>
          <h3 className="text-base font-semibold">Recent Stock Sync Runs</h3>
          <p className="text-sm text-muted-foreground">
            Latest notification-only sync jobs recorded for Mintsoft warehouse bindings.
          </p>
        </div>

        <Table containerClassName="rounded-lg border max-h-[40vh]">
          <TableHeader className="bg-muted/40">
            <TableRow>
              <TableHead>Started</TableHead>
              <TableHead>Warehouse</TableHead>
              <TableHead>Status</TableHead>
              <TableHead>Checked</TableHead>
              <TableHead>Discrepancies</TableHead>
              <TableHead>Errors</TableHead>
              <TableHead>Triggered By</TableHead>
              <TableHead className="text-right">Export</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {data.recentStockSyncJobs.length === 0 ? (
              <TableRow>
                <TableCell colSpan={8} className="py-6 text-center text-muted-foreground">
                  No Mintsoft stock sync jobs yet.
                </TableCell>
              </TableRow>
            ) : (
              data.recentStockSyncJobs.map((job) => (
                <TableRow key={job.id}>
                  <TableCell className="text-xs text-muted-foreground">{formatDateTime(job.startedAt)}</TableCell>
                  <TableCell>{job.warehouseCode ?? 'N/A'}</TableCell>
                  <TableCell><StatusBadge domain="wmsSyncJob" status={job.status} size="sm" /></TableCell>
                  <TableCell>{job.totalChecked}</TableCell>
                  <TableCell>{job.mismatched}</TableCell>
                  <TableCell>{job.errors}</TableCell>
                  <TableCell className="text-xs text-muted-foreground">{job.triggeredBy ?? 'system'}</TableCell>
                  <TableCell className="text-right">
                    <a
                      href={`/api/export/mintsoft-sync/${job.id}`}
                      target="_blank"
                      rel="noreferrer"
                      className="text-xs text-primary hover:underline"
                    >
                      CSV
                    </a>
                  </TableCell>
                </TableRow>
              ))
            )}
          </TableBody>
        </Table>
      </Card>

      <Card id={SYNC_SECTIONS.stockDiscrepancies} className="p-6 space-y-4 scroll-mt-4">
        <div>
          <h3 className="text-base font-semibold">Open Discrepancies</h3>
          {data.openDiscrepancyCount > data.openDiscrepancies.length && (
            <p className="text-sm font-medium">
              {data.openDiscrepancyCount} open in all; showing the newest {data.openDiscrepancies.length}.
            </p>
          )}
          <p className="text-sm text-muted-foreground">
            The current notification backlog surfaced by Mintsoft stock snapshots.
          </p>
        </div>

        <Table containerClassName="rounded-lg border max-h-[40vh]">
          <TableHeader className="bg-muted/40">
            <TableRow>
              <TableHead>Warehouse</TableHead>
              <TableHead>Product</TableHead>
              <TableHead>Category</TableHead>
              <TableHead>IMS</TableHead>
              <TableHead>WMS</TableHead>
              <TableHead>Delta</TableHead>
              <TableHead>Seen</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {data.openDiscrepancies.length === 0 ? (
              <TableRow>
                <TableCell colSpan={7} className="py-6 text-center text-muted-foreground">
                  No open Mintsoft discrepancies.
                </TableCell>
              </TableRow>
            ) : (
              data.openDiscrepancies.map((discrepancy) => (
                <TableRow key={discrepancy.id}>
                  <TableCell>{discrepancy.warehouseCode}</TableCell>
                  <TableCell>
                    {discrepancy.productId ? (
                      <ProductLink productId={discrepancy.productId} sku={discrepancy.sku} name={discrepancy.productName ?? ''} />
                    ) : (
                      <div>
                        <ProductIdentity name={discrepancy.productName} sku={discrepancy.sku} />
                        {discrepancy.productName ? null : <div className="text-xs text-muted-foreground">Unmapped SKU</div>}
                      </div>
                    )}
                  </TableCell>
                  <TableCell>
                    <div className="text-sm">{discrepancy.category}</div>
                    {discrepancy.message ? (
                      <div className="text-xs text-muted-foreground">{discrepancy.message}</div>
                    ) : null}
                    {discrepancy.category === 'PRODUCT_SKU_RENAMED' ? (
                      <Button size="sm" variant="outline" className="mt-1" disabled={isPending} onClick={() => handleIgnoreSkuRenameHold(discrepancy.id)}>Ignore: end the order hold</Button>
                    ) : null}
                    {discrepancy.category === 'PRODUCT_CONTENT_REFUSED' && discrepancy.productId ? (
                      <Button size="sm" variant="outline" className="mt-1" disabled={isPending} onClick={() => handleResetContentRefusal(discrepancy.productId!)}>Reset: offer the content again</Button>
                    ) : null}
                  </TableCell>
                  <TableCell>{discrepancy.imsValue ?? '—'}</TableCell>
                  <TableCell>{discrepancy.wmsValue ?? '—'}</TableCell>
                  <TableCell>{discrepancy.delta ?? '—'}</TableCell>
                  <TableCell className="text-xs text-muted-foreground">{formatDateTime(discrepancy.lastSeenAt)}</TableCell>
                </TableRow>
              ))
            )}
          </TableBody>
        </Table>
      </Card>

      <Card className="p-6 space-y-4">
        <div>
          <h3 className="text-base font-semibold">Bundles</h3>
          <p className="text-sm text-muted-foreground">
            Linked Mintsoft bundles for IMS KIT products. Composition drift is surfaced in Open Discrepancies as{' '}
            <code className="rounded bg-muted px-1">BUNDLE_DERIVATION_CONFLICT</code> — Mintsoft has no bundle update API, so changes after the first push must be resolved manually.
          </p>
        </div>

        {(data.keptBundleClaims.total > 0 || data.keptBundleClaims.query) && (
          <KeptBundleClaimsPanel initial={data.keptBundleClaims} disabled={isPending} onResolve={handleResolveKeptClaim} formatDateTime={formatDateTime} />
        )}

        <Table containerClassName="rounded-lg border max-h-[40vh]" className="min-w-[720px]">
          <TableHeader className="bg-muted/40">
            <TableRow>
              <TableHead>Product</TableHead>
              <TableHead>Mintsoft Bundle ID</TableHead>
              <TableHead>Checksum</TableHead>
              <TableHead>Last Synced</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {data.bundleLinks.length === 0 ? (
              <TableRow>
                <TableCell colSpan={4} className="py-6 text-center text-muted-foreground">
                  No Mintsoft bundles have been pushed yet.
                </TableCell>
              </TableRow>
            ) : (
              data.bundleLinks.map((link) => (
                <TableRow key={link.id}>
                  <TableCell>
                    <ProductLink productId={link.productId} sku={link.sku} name={link.name} />
                  </TableCell>
                  <TableCell className="font-mono text-xs">{link.externalBundleId}</TableCell>
                  <TableCell className="font-mono text-xs text-muted-foreground">
                    {link.checksum ? `${link.checksum.slice(0, 12)}…` : '—'}
                  </TableCell>
                  <TableCell className="text-xs text-muted-foreground">
                    {link.lastSyncedAt ? formatDateTime(link.lastSyncedAt) : '—'}
                  </TableCell>
                </TableRow>
              ))
            )}
          </TableBody>
        </Table>
      </Card>

      <Card id={SYNC_SECTIONS.receiptReviews} className="p-6 space-y-4 scroll-mt-4">
        <div>
          <h3 className="text-base font-semibold">Receipt Reviews</h3>
          <p className="text-sm text-muted-foreground">
            {data.receiptReviewEventCount === data.receiptReviewEvents.length
              ? `${data.receiptReviewEventCount} Mintsoft booked-in callback${data.receiptReviewEventCount === 1 ? '' : 's'} paused before stock updates.`
              : `${data.receiptReviewEventCount} Mintsoft booked-in callbacks paused before stock updates; showing newest ${data.receiptReviewEvents.length}.`}
          </p>
        </div>

        <Table containerClassName="rounded-lg border max-h-[40vh]" className="min-w-[860px]">
          <TableHeader className="bg-muted/40">
            <TableRow>
              <TableHead>Received</TableHead>
              <TableHead>ASN</TableHead>
              <TableHead>Warnings</TableHead>
              <TableHead>Lines</TableHead>
              <TableHead>Error</TableHead>
              <TableHead className="text-right">Details</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {data.receiptReviewEvents.length === 0 ? (
              <TableRow>
                <TableCell colSpan={6} className="py-6 text-center text-muted-foreground">
                  No Mintsoft receipt callbacks require review.
                </TableCell>
              </TableRow>
            ) : (
              data.receiptReviewEvents.map((event) => (
                <TableRow key={event.id}>
                  <TableCell className="text-xs text-muted-foreground">
                    {formatDateTime(event.receivedAt)}
                  </TableCell>
                  <TableCell>
                    <div className="font-mono text-xs font-medium">{event.externalAsnId ?? 'Unmapped'}</div>
                    <div className="text-xs text-muted-foreground">{event.externalEventId}</div>
                  </TableCell>
                  <TableCell className="text-xs">
                    <ReceiptReviewWarnings warnings={event.warnings} />
                  </TableCell>
                  <TableCell>{event.lineCount}</TableCell>
                  <TableCell className="max-w-[260px] truncate text-xs text-muted-foreground">
                    {event.lastError ?? '—'}
                  </TableCell>
                  <TableCell className="text-right">
                    <a
                      href={`/api/admin/wms/receipt-events/${event.id}/review`}
                      target="_blank"
                      rel="noreferrer"
                      className="text-xs text-primary hover:underline"
                    >
                      JSON
                    </a>
                  </TableCell>
                </TableRow>
              ))
            )}
          </TableBody>
        </Table>
      </Card>

      <Card className="p-6 space-y-4">
        <div>
          <h3 className="text-base font-semibold">Returns Inbox</h3>
          <p className="text-sm text-muted-foreground">
            Mintsoft return events are staged here for operator review. This phase records and classifies the work item; it does not auto-restock inventory.
          </p>
        </div>

        <Table containerClassName="rounded-lg border max-h-[40vh]" className="min-w-[980px]">
          <TableHeader className="bg-muted/40">
            <TableRow>
              <TableHead>Return</TableHead>
              <TableHead>Order</TableHead>
              <TableHead>Product</TableHead>
              <TableHead>Qty</TableHead>
              <TableHead>Reason</TableHead>
              <TableHead>Warehouse</TableHead>
              <TableHead>Status</TableHead>
              <TableHead className="text-right">Actions</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {data.returnsInbox.length === 0 ? (
              <TableRow>
                <TableCell colSpan={8} className="py-6 text-center text-muted-foreground">
                  No Mintsoft returns staged yet.
                </TableCell>
              </TableRow>
            ) : (
              data.returnsInbox.map((item) => (
                <TableRow key={item.id}>
                  <TableCell>
                    <div className="font-mono text-xs font-medium">{item.externalReturnId}</div>
                    <div className="text-xs text-muted-foreground">{item.reference ?? 'No order reference'}</div>
                  </TableCell>
                  <TableCell className="text-xs text-muted-foreground">
                    {item.orderId
                      ? <Link className="underline underline-offset-2" href={`/sales/${item.orderId}`}>{item.orderNumber ?? item.externalOrderNumber ?? 'Open order'}</Link>
                      : item.orderNumber ?? item.externalOrderNumber ?? 'Unmatched'}
                  </TableCell>
                  <TableCell>
                    {item.productId && item.sku ? (
                      <ProductLink productId={item.productId} sku={item.sku} name="" />
                    ) : (
                      <span className="font-mono text-xs">{item.sku ?? 'Unmatched SKU'}</span>
                    )}
                  </TableCell>
                  <TableCell>{item.qty ?? '—'}</TableCell>
                  <TableCell className="text-xs text-muted-foreground">{item.reason ?? '—'}</TableCell>
                  <TableCell className="text-xs text-muted-foreground">{item.warehouseCode ?? 'Unmatched'}</TableCell>
                  <TableCell className="text-xs">
                    <StatusBadge domain="warehouseReturn" status={item.status} size="sm" />
                    <div className="text-muted-foreground">{formatDateTime(item.receivedAt ?? item.updatedAt)}</div>
                  </TableCell>
                  <TableCell className="text-right">
                    <div className="flex justify-end gap-1">
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        onClick={() => handleUpdateReturnStatus(item.id, 'UNDER_REVIEW')}
                        disabled={isPending || item.status === 'UNDER_REVIEW' || item.status === 'RESTOCKED'}
                      >
                        Review
                      </Button>
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        onClick={() => handleOpenRestockDialog(item)}
                        disabled={isPending || item.status === 'RESTOCKED' || !item.productId || !item.qty}
                      >
                        Restock
                      </Button>
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        onClick={() => confirmReturnStatus(item, 'QUARANTINED')}
                        disabled={isPending || item.status === 'QUARANTINED' || item.status === 'RESTOCKED'}
                      >
                        Quarantine
                      </Button>
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        onClick={() => confirmReturnStatus(item, 'DISMISSED')}
                        disabled={isPending || item.status === 'DISMISSED' || item.status === 'RESTOCKED'}
                      >
                        Dismiss
                      </Button>
                    </div>
                  </TableCell>
                </TableRow>
              ))
            )}
          </TableBody>
        </Table>
      </Card>

      {saved ? (
        <span className="inline-flex items-center gap-1 text-sm text-green-600">
          <Check className="h-4 w-4" />
          {feedbackMessage}
        </span>
      ) : null}
      {error ? <p className="text-sm text-destructive">{error}</p> : null}

      <Dialog open={alertEdit != null} onOpenChange={(open) => { if (!open) setAlertEdit(null) }}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Stock alerts for {alertEdit?.binding.warehouseCode}</DialogTitle>
            <DialogDescription>
              An alert is sent when a stock difference is new or has grown. With both thresholds blank, every difference counts.
              {alertEdit?.binding.stockSyncMode === 'ALIGN_TO_WMS' ? ' These thresholds also limit automatic corrections: changing them switches live corrections back to a dry run.' : ''}
            </DialogDescription>
          </DialogHeader>
          {alertEdit ? (
            <div className="space-y-3">
              <div className="space-y-1.5">
                <Label className="text-xs" htmlFor="alert-recipients">Report Recipients</Label>
                <Textarea
                  id="alert-recipients"
                  rows={4}
                  placeholder="Comma or newline separated email addresses"
                  value={alertEdit.recipients}
                  onChange={(event) => setAlertEdit({ ...alertEdit, recipients: event.target.value })}
                />
              </div>
              <div className="space-y-1.5">
                <Label className="text-xs" htmlFor="alert-absolute">Absolute Delta Threshold</Label>
                <Input id="alert-absolute" inputMode="decimal" value={alertEdit.absoluteDelta} onChange={(event) => setAlertEdit({ ...alertEdit, absoluteDelta: event.target.value })} />
              </div>
              <div className="space-y-1.5">
                <Label className="text-xs" htmlFor="alert-percent">Percent Delta Threshold</Label>
                <Input id="alert-percent" inputMode="decimal" value={alertEdit.percentDelta} onChange={(event) => setAlertEdit({ ...alertEdit, percentDelta: event.target.value })} />
              </div>
              {alertEditError ? <p className="text-sm text-destructive" role="alert">{alertEditError}</p> : null}
            </div>
          ) : null}
          <DialogFooter showCloseButton>
            <Button type="button" onClick={handleSaveAlerts} disabled={isPending}>Save</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <ConfirmDialog
        open={bindingDialog?.kind === 'go-live'}
        onOpenChange={(open) => { if (!open) setBindingDialog(null) }}
        title={`Go live with stock corrections for ${bindingDialog?.binding.warehouseCode ?? ''}`}
        destructive
        confirmLabel="Go live"
        typedConfirmation={bindingDialog ? { expected: bindingDialog.binding.warehouseCode, prompt: 'Type the warehouse code' } : undefined}
        pending={isPending}
        error={bindingDialogError}
        onConfirm={(typed) => { if (bindingDialog) handleConfirmAlignment(bindingDialog.binding.id, typed) }}
        description={bindingDialog ? (
          <>
            <p>
              Warehouse <strong>{bindingDialog.binding.warehouseCode}</strong> ({bindingDialog.binding.warehouseName}) is
              currently in a dry run: IMS compares its stock with Mintsoft and only reports the differences.
            </p>
            <p>
              Going live turns on <strong>live stock corrections</strong>: on each sync, where Mintsoft holds more of a
              product than IMS, IMS stock is raised to match and a stock adjustment is booked.
              {bindingDialog.binding.alignDownReasonId
                ? ' Where Mintsoft holds less, IMS stock is lowered the same way, using the align-down reason set on this binding.'
                : ' Where Mintsoft holds less, nothing is changed automatically; the difference is left for manual review.'}
            </p>
            <p>These corrections change your recorded inventory quantities.</p>
          </>
        ) : null}
      />

      <ConfirmDialog
        open={bindingDialog?.kind === 'deactivate'}
        onOpenChange={(open) => { if (!open) setBindingDialog(null) }}
        title={`Deactivate binding for ${bindingDialog?.binding.warehouseCode ?? ''}`}
        destructive
        confirmLabel="Deactivate binding"
        pending={isPending}
        error={bindingDialogError}
        onConfirm={() => { if (bindingDialog) handleDeleteBinding(bindingDialog.binding.id) }}
        description={bindingDialog ? (
          <p>
            Stock sync for warehouse <strong>{bindingDialog.binding.warehouseCode}</strong> ({bindingDialog.binding.warehouseName})
            will stop: the binding is switched to disabled with IMS as stock master. Re-activate on its row restores the link, but not stock sync: the stock sync mode stays Disabled and cannot be changed from this screen.
          </p>
        ) : null}
      />

      <ConfirmDialog
        open={bindingDialog?.kind === 'reactivate'}
        onOpenChange={(open) => { if (!open) setBindingDialog(null) }}
        title={`Re-activate binding for ${bindingDialog?.binding.warehouseCode ?? ''}`}
        confirmLabel="Re-activate binding"
        pending={isPending}
        error={bindingDialogError}
        onConfirm={() => { if (bindingDialog) { const { binding } = bindingDialog; setBindingDialog(null); handleReactivateBinding(binding) } }}
        description={bindingDialog ? (
          <p>
            Warehouse <strong>{bindingDialog.binding.warehouseCode}</strong> ({bindingDialog.binding.warehouseName}) is linked to Mintsoft again, with its
            Returns go to setting checked first. Stock sync mode stays <strong>{STOCK_SYNC_MODE_LABELS[bindingDialog.binding.stockSyncMode] ?? bindingDialog.binding.stockSyncMode}</strong>{bindingDialog.binding.stockSyncMode === 'DISABLED' ? ', so no stock is synced; this screen cannot change the mode of an existing binding' : ''}.
          </p>
        ) : null}
      />

      <Dialog open={isConnectionDialogOpen} onOpenChange={handleConnectionDialogOpenChange}>
        <DialogContent className="sm:max-w-2xl">
          <DialogHeader>
            <DialogTitle>Edit Mintsoft Connection</DialogTitle>
            <DialogDescription>
              Choose how we authenticate to Mintsoft, and which shopping connector should resolve callback order numbers.
            </DialogDescription>
          </DialogHeader>
          <EnvOverrideNotice overrides={data.connection.envOverrides} />

          <div className="grid gap-3 md:grid-cols-2">
            <div className="space-y-1.5">
              <Label className="text-xs">Label</Label>
              <Input value={label} onChange={(event) => setLabel(event.target.value)} placeholder="Mintsoft WMS" />
            </div>
            <div className="space-y-1.5">
              <Label className="text-xs">Base URL</Label>
              <Input value={baseUrl} onChange={(event) => setBaseUrl(event.target.value)} placeholder="https://api.mintsoft.co.uk/" />
            </div>
            <div className="space-y-1.5 md:col-span-2">
              <Label className="text-xs">Authentication</Label>
              <Select value={authMode} onChange={(event) => setAuthMode(event.target.value as 'credentials' | 'api_key')}>
                <option value="credentials">Username &amp; password — auto-renew the 24-hour key</option>
                <option value="api_key">Fixed API key — never log in</option>
              </Select>
              <p className="text-xs text-muted-foreground">
                {authMode === 'api_key'
                  ? 'Uses the key below verbatim and never calls Mintsoft\u2019s auth endpoint, so the tenant API key is never regenerated. Use this when the WooCommerce sync or the shipping-label service share this Mintsoft tenant \u2014 they all use the same key, and any login invalidates it for the others.'
                  : 'Logs in to renew the 24-hour key automatically. Note that each renewal REGENERATES the tenant API key and invalidates it for every other Mintsoft integration sharing this tenant.'}
              </p>
            </div>
            {authMode === 'api_key' ? (
              <div className="space-y-1.5 md:col-span-2">
                <Label className="text-xs">Mintsoft API key</Label>
                <Input
                  type="password"
                  value={staticApiKey}
                  onChange={(event) => setStaticApiKey(event.target.value)}
                  placeholder={data.connection.staticApiKeyMasked ? '••••••••' : 'Fixed Mintsoft API key'}
                />
                <p className="text-xs text-muted-foreground">
                  {data.connection.staticApiKeyMasked
                    ? 'Leave blank to keep the stored key.'
                    : 'Required. Ask Mintsoft support for a fixed key.'}
                </p>
              </div>
            ) : (
              <>
                <div className="space-y-1.5">
                  <Label className="text-xs">Username</Label>
                  <Input
                    value={username}
                    onChange={(event) => setUsername(event.target.value)}
                    placeholder="Mintsoft username"
                  />
                </div>
                <div className="space-y-1.5">
                  <Label className="text-xs">Password</Label>
                  <Input
                    type="password"
                    value={password}
                    onChange={(event) => setPassword(event.target.value)}
                    placeholder={data.connection.passwordMasked ? '••••••••' : 'Mintsoft password'}
                  />
                  <p className="text-xs text-muted-foreground">
                    Mintsoft uses these credentials to renew the 24-hour API key automatically.
                  </p>
                </div>
              </>
            )}
            <div className="space-y-1.5">
              <Label className="text-xs">Webhook Secret</Label>
              <Input
                type="password"
                value={webhookSecret}
                onChange={(event) => setWebhookSecret(event.target.value)}
                placeholder={data.connection.webhookSecretMasked ? '••••••••' : 'Shared secret'}
              />
            </div>
            <div className="space-y-1.5">
              <Label className="text-xs">Order Lookup Connector</Label>
              <Select value={orderLookupConnector} onChange={(event) => setOrderLookupConnector(event.target.value as '' | 'woocommerce')}>
                <option value="">None</option>
                {data.availableOrderLookupConnectors.includes('woocommerce') ? (
                  <option value="woocommerce">WooCommerce</option>
                ) : null}
              </Select>
              <p className="text-xs text-muted-foreground">
                {orderLookupConnectorRequired
                  ? 'Required because more than one shopping connector is enabled.'
                  : 'Used to resolve storefront order numbers on Mintsoft callbacks.'}
              </p>
            </div>
            <div className="space-y-1.5">
              <Label className="text-xs">Connection State</Label>
              <Select value={active} onChange={(event) => setActive(event.target.value)}>
                <option value="true">Active</option>
                <option value="false">Disabled</option>
              </Select>
            </div>
            {data.connection.connectionTest.status !== 'never' && (
              <p className="md:col-span-2 text-xs text-muted-foreground">
                Last connection test: <StatusBadge domain="connectionTest" status={data.connection.connectionTest.status} size="sm" />
                {data.connection.connectionTest.testedAt ? ` at ${formatDateTime(data.connection.connectionTest.testedAt)}` : ''}
                {data.connection.connectionTest.message ? ` — ${data.connection.connectionTest.message}` : ''}
              </p>
            )}
          </div>

          <DialogFooter showCloseButton>
            <Button
              type="button"
              variant="outline"
              onClick={handleTestConnection}
              disabled={isPending || testingConnection || (orderLookupConnectorRequired && !orderLookupConnector)}
            >
              {testingConnection ? <Loader2 className="mr-2 h-4 w-4 animate-spin" /> : null}
              Test Connection
            </Button>
            <Button
              type="button"
              onClick={handleSaveConnection}
              disabled={isPending || testingConnection || (orderLookupConnectorRequired && !orderLookupConnector)}
            >
              {isPending ? <Loader2 className="mr-2 h-4 w-4 animate-spin" /> : null}
              Save Connection
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog open={isBindingDialogOpen} onOpenChange={handleBindingDialogOpenChange}>
        <DialogContent className="sm:max-w-2xl">
          <DialogHeader>
            <DialogTitle>Add Mintsoft Warehouse Binding</DialogTitle>
            <DialogDescription>
              Create a notification-only Mintsoft warehouse binding with discrepancy thresholds and alert recipients.
            </DialogDescription>
          </DialogHeader>

          <div className="grid gap-3 md:grid-cols-2">
            <div className="space-y-1.5">
              <Label className="text-xs">IMS Warehouse</Label>
              <Select value={warehouseId} onChange={(event) => selectBindingWarehouse(event.target.value)}>
                <option value="">Select a warehouse</option>
                {data.warehouses.map((warehouse) => (
                  <option key={warehouse.id} value={warehouse.id}>
                    {warehouse.code} · {warehouse.name}
                  </option>
                ))}
              </Select>
              {boundWarehouseBinding ? (
                <p className="text-xs font-medium text-destructive" role="alert">
                  {boundWarehouseBinding.warehouseCode} already has a Mintsoft binding. This dialog only adds new bindings; change an existing one in the bindings table (its write-off reason, thresholds and sync buttons are there).
                </p>
              ) : null}
            </div>
            <div className="space-y-1.5">
              <Label className="text-xs">Connection State</Label>
              <Select value={bindingActive} onChange={(event) => setBindingActive(event.target.value)}>
                <option value="true">Active</option>
                <option value="false">Disabled</option>
              </Select>
            </div>
            <div className="space-y-1.5 md:col-span-2">
              <Label className="text-xs">Mintsoft Warehouse</Label>
              {data.externalWarehouses.length > 0 ? (
                <Select value={externalWarehouseId} onChange={(event) => setExternalWarehouseId(event.target.value)}>
                  <option value="">Select a Mintsoft warehouse</option>
                  {data.externalWarehouses.map((warehouse) => (
                    <option key={warehouse.externalId} value={warehouse.externalId}>
                      {warehouse.name} · {warehouse.externalId}
                    </option>
                  ))}
                </Select>
              ) : (
                <Input
                  value={externalWarehouseId}
                  onChange={(event) => setExternalWarehouseId(event.target.value)}
                  placeholder="External warehouse ID"
                />
              )}
            </div>
            <div className="space-y-1.5">
              <Label className="text-xs">Stock Sync Mode</Label>
              <Select value={stockSyncMode} onChange={(event) => setStockSyncMode(event.target.value as 'DISABLED' | 'NOTIFICATION_ONLY' | 'ALIGN_TO_WMS')}>
                <option value="DISABLED">Disabled</option>
                <option value="NOTIFICATION_ONLY">Notification Only</option>
                <option value="ALIGN_TO_WMS">Align To WMS</option>
              </Select>
              <p className="text-xs text-muted-foreground">
                Stock master: {stockSyncMode === 'ALIGN_TO_WMS' ? 'WMS (first sync is a dry run until confirmed; downward corrections need a write-off reason)' : 'IMS'}
              </p>
            </div>
            {stockSyncMode === 'ALIGN_TO_WMS' ? (
              <div className="space-y-1.5">
                <Label className="text-xs">Align-Down Write-Off Reason</Label>
                <Select value={alignDownReasonId} onChange={(event) => setAlignDownReasonId(event.target.value)}>
                  <option value="">None — downward corrections stay manual</option>
                  {data.adjustmentReasons.map((reason) => (
                    <option key={reason.id} value={reason.id} disabled={!reason.hasAccountCode}>
                      {reason.name}{reason.hasAccountCode ? '' : ' (needs GL account)'}
                    </option>
                  ))}
                </Select>
                <p className="text-xs text-muted-foreground">
                  When set, a persistent lower Mintsoft balance within the thresholds is written off against this reason&apos;s GL account.
                </p>
              </div>
            ) : null}
            <div className="space-y-1.5">
              <Label className="text-xs">Bundle Sync</Label>
              <Select
                value={bundleSyncDirection}
                onChange={(event) =>
                  setBundleSyncDirection(event.target.value as 'DISABLED' | 'IMS_TO_WMS' | 'WMS_TO_IMS')
                }
              >
                <option value="DISABLED">Disabled</option>
                <option value="IMS_TO_WMS">IMS → Mintsoft (push new KIT bundles)</option>
                <option value="WMS_TO_IMS">Mintsoft → IMS (verify only)</option>
              </Select>
              <p className="text-xs text-muted-foreground">
                Mintsoft bundles are create-only — composition changes after the first push raise a discrepancy.
              </p>
            </div>
            <div className="space-y-1.5">
              <Label className="text-xs">Returns Mode</Label>
              <Select value={returnsMode} onChange={(event) => setReturnsMode(event.target.value as 'DISABLED' | 'POLL' | 'WEBHOOK')}>
                <option value="DISABLED">Disabled</option>
                <option value="POLL">Poll</option>
                <option value="WEBHOOK" disabled>
                  Webhook (Coming Later)
                </option>
              </Select>
            </div>
            <div className="space-y-1.5">
              <Label className="text-xs">Sync Frequency Minutes</Label>
              <Input
                type="number"
                min="1"
                value={syncFrequencyMinutes}
                onChange={(event) => setSyncFrequencyMinutes(event.target.value)}
              />
              {stockSyncMode === 'ALIGN_TO_WMS' ? (
                <p className="text-xs text-muted-foreground">
                  Under Align To WMS, a binding that syncs less often than about every 47 hours (2,820 minutes) never writes off stock: the previous run is always older than the 48-hour evidence window, so every run only re-arms.
                </p>
              ) : null}
            </div>
            <div className="space-y-1.5">
              <Label className="text-xs">Absolute Delta Threshold</Label>
              <Input
                type="number"
                min="0"
                step="0.0001"
                value={absoluteDelta}
                onChange={(event) => setAbsoluteDelta(event.target.value)}
                placeholder="e.g. 5"
              />
            </div>
            <div className="space-y-1.5">
              <Label className="text-xs">Percent Delta Threshold</Label>
              <Input
                type="number"
                min="0"
                step="0.01"
                value={percentDelta}
                onChange={(event) => setPercentDelta(event.target.value)}
                placeholder="e.g. 10"
              />
              <p className="text-xs text-muted-foreground">
                Align To WMS write-offs need BOTH thresholds set; with a write-off reason chosen, saving is refused until they are.
              </p>
            </div>
            {stockSyncMode === 'ALIGN_TO_WMS' ? (
              <div className="space-y-1.5 md:col-span-2">
                <Label className="text-xs">Align-down circuit breaker (per sync run)</Label>
                <div className="grid grid-cols-3 gap-2">
                  <Input type="number" min="1" step="1" value={alignDownMaxSkus} onChange={(event) => setAlignDownMaxSkus(event.target.value)} placeholder="Max SKUs (10)" />
                  <Input type="number" min="0" max="100" step="0.1" value={alignDownMaxPercent} onChange={(event) => setAlignDownMaxPercent(event.target.value)} placeholder="Max % of SKUs (10)" />
                  <Input type="number" min="0" step="0.01" value={alignDownMaxValue} onChange={(event) => setAlignDownMaxValue(event.target.value)} placeholder="Max value (500)" />
                </div>
                <Label className="text-xs">Daily write-off cap (rolling 24 hours, this warehouse)</Label>
                <Input type="number" min="0" step="0.01" value={alignDownDailyCap} onChange={(event) => setAlignDownDailyCap(event.target.value)} placeholder="Daily cap in base currency (1000)" />
                <p className="text-xs text-muted-foreground">
                  If a run would take the value written off in this warehouse over the last 24 hours (live runs only) above the cap, the whole run is held for review and the report recipients are notified. Blank uses the default shown, and the value must be above zero.
                </p>
                <p className="text-xs text-muted-foreground">
                  If one run would write off more SKUs, a larger share of the SKUs checked, or more total value than these limits, every align-down in that run is held and the report recipients are notified. Blank uses the default shown. The 10% default holds every run that would write off one SKU in ten, so a warehouse with fewer than about 10 SKUs, or one where a larger share is genuinely corrected, needs a higher percent.
                </p>
              </div>
            ) : null}
            <div className="space-y-1.5 md:col-span-2">
              <Label className="text-xs">Report Recipients</Label>
              <Textarea
                value={reportRecipients}
                onChange={(event) => setReportRecipients(event.target.value)}
                placeholder="Comma or newline separated user emails"
                rows={4}
              />
              <p className="text-xs text-muted-foreground">
                These addresses are emailed, and matching IMS users are also warned in the app, when a stock difference is new or has grown. With none, nobody is told.
              </p>
            </div>
          </div>

          <DialogFooter showCloseButton>
            <Button
              type="button"
              onClick={handleCreateBinding}
              disabled={isPending || !warehouseId || !externalWarehouseId.trim() || boundWarehouseBinding != null}
            >
              {isPending ? <Loader2 className="mr-2 h-4 w-4 animate-spin" /> : null}
              Add Warehouse Binding
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog open={isRestockDialogOpen} onOpenChange={handleRestockDialogOpenChange}>
        <DialogContent className="sm:max-w-lg">
          <DialogHeader>
            <DialogTitle>Restock Mintsoft Return</DialogTitle>
            <DialogDescription>
              Choose which warehouse should receive the returned stock for {restockItemSku || 'this product'}.
            </DialogDescription>
          </DialogHeader>

          {data.returnConditionCheckEnabled && (
            <div className="space-y-1.5">
              <Label className="text-xs">Condition of the returned items</Label>
              <Select value={restockCondition} onChange={(event) => handleRestockConditionChange(event.target.value as '' | 'SELLABLE' | 'UNSELLABLE')}>
                <option value="">Select the condition</option>
                <option value="SELLABLE">Sellable: back into stock</option>
                <option value="UNSELLABLE">Unsellable</option>
              </Select>
              <p className="text-xs text-muted-foreground">
                {restockCondition === 'UNSELLABLE' && restockItemIsReturnsOnly
                  ? 'This return is staged in a returns-only warehouse, which Mintsoft keeps out of its stock count, so an unsellable unit can be booked straight into an IMS quarantine warehouse. Choose the quarantine warehouse below.'
                  : restockCondition === 'UNSELLABLE'
                  ? `An unsellable unit at the Mintsoft warehouse cannot be quarantined in IMS (quarantine is IMS-only, and Mintsoft would still count it). Restock it as Sellable into the warehouse this return is staged in (this clears a return in transit). ${wmsUnsellableWriteOffAdvice((restockItemWarehouseCode ? data.writeOffRouteByWarehouseCode[restockItemWarehouseCode] : undefined) ?? { mode: 'UNKNOWN' })}`
                  : 'Quarantine is kept in IMS only, so a return held at the Mintsoft warehouse is restocked here only when it is sellable.'}
              </p>
            </div>
          )}

          <div className="space-y-1.5">
            <Label className="text-xs">Restock Warehouse</Label>
            <Select value={restockWarehouseId} onChange={(event) => setRestockWarehouseId(event.target.value)}>
              <option value="">Select a warehouse</option>
              {restockWarehouseChoices.map((warehouse) => (
                  <option key={warehouse.id} value={warehouse.id}>
                    {warehouse.code} · {warehouse.name}
                  </option>
                ))}
            </Select>
          </div>

          <div className="space-y-1.5">
            <Label className="text-xs">Stock-gain reason (GL account)</Label>
            <Select value={restockReasonId} onChange={(event) => setRestockReasonId(event.target.value)}>
              <option value="">None (the journal must be posted by hand)</option>
              {data.adjustmentReasons.map((reason) => (
                <option key={reason.id} value={reason.id} disabled={!reason.hasAccountCode}>
                  {reason.name}{reason.hasAccountCode ? '' : ' (needs GL account)'}
                </option>
              ))}
            </Select>
            <p className="text-xs text-muted-foreground">
              Units the refund did not already restock are valued and journalled Dr Inventory / Cr this reason&apos;s account, as a manual stock addition is, not COGS.
            </p>
          </div>

          <DialogFooter showCloseButton>
            <Button
              type="button"
              onClick={handleRestockReturn}
              disabled={isPending || !restockItemId || !restockWarehouseId || (data.returnConditionCheckEnabled && restockCondition !== 'SELLABLE' && !(restockCondition === 'UNSELLABLE' && restockItemIsReturnsOnly))}
            >
              {isPending ? <Loader2 className="mr-2 h-4 w-4 animate-spin" /> : null}
              Confirm Restock
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  )
}

function KeptBundleClaimsPanel({
  initial,
  disabled,
  onResolve,
  formatDateTime,
}: {
  initial: MintsoftDashboardData['keptBundleClaims']
  disabled: boolean
  onResolve: (
    claim: { id: string; claimValue: string; sku: string; releaseWindowMinutes: number },
    resolution: { kind: 'link'; externalBundleId: string } | { kind: 'absent' },
  ) => void
  formatDateTime: (value: string) => string
}) {
  // A refresh of the page (after a resolution) hands in new data: show it.
  const [view, setView] = useResyncedState(initial)
  const [query, setQuery] = useState(initial.query)
  const [loading, startLoading] = useTransition()

  function load(page: number, nextQuery: string) {
    startLoading(async () => {
      setView(await listMintsoftKeptBundleClaims({ page, query: nextQuery }))
    })
  }
  const pages = Math.max(1, Math.ceil(view.total / view.pageSize))

  return (
    <div className="space-y-3 rounded-lg border border-amber-500/50 p-4" data-testid="kept-bundle-claims">
      <p className="text-sm font-medium">Bundle creates waiting for you ({BUNDLE_CLAIM_RESOLUTION_PLACE}): {view.total}</p>
      <p className="text-sm text-muted-foreground">
        A create for each product below may have reached Mintsoft and its outcome is unknown. IMS will not send another until you resolve it. Look for the bundle in Mintsoft first.
      </p>
      <div className="flex items-end gap-2">
        <div>
          <Label htmlFor="kept-claims-search" className="text-xs">Find by SKU</Label>
          <Input id="kept-claims-search" value={query} onChange={(event) => setQuery(event.target.value)} className="h-8 w-48" />
        </div>
        <Button size="sm" variant="outline" disabled={loading} onClick={() => load(0, query)}>Search</Button>
      </div>
      {view.claims.map((claim) => (
        <KeptBundleClaimRow key={claim.id} claim={claim} disabled={disabled || loading} onResolve={onResolve} formatDateTime={formatDateTime} />
      ))}
      {view.claims.length === 0 && <p className="text-sm text-muted-foreground">No waiting bundle creates match.</p>}
      {pages > 1 && (
        <div className="flex items-center gap-2 text-sm">
          <Button size="sm" variant="outline" disabled={loading || view.page === 0} onClick={() => load(view.page - 1, view.query)}>Previous</Button>
          <span>Page {view.page + 1} of {pages}</span>
          <Button size="sm" variant="outline" disabled={loading || view.page + 1 >= pages} onClick={() => load(view.page + 1, view.query)}>Next</Button>
        </div>
      )}
    </div>
  )
}

function KeptBundleClaimRow({
  claim,
  disabled,
  onResolve,
  formatDateTime,
}: {
  claim: MintsoftDashboardData['keptBundleClaims']['claims'][number]
  disabled: boolean
  onResolve: (
    claim: { id: string; claimValue: string; sku: string; releaseWindowMinutes: number },
    resolution: { kind: 'link'; externalBundleId: string } | { kind: 'absent' },
  ) => void
  formatDateTime: (value: string) => string
}) {
  const [bundleId, setBundleId] = useState('')
  return (
    <div className="flex flex-wrap items-end gap-3 text-sm">
      <div className="min-w-[14rem]">
        <ProductLink productId={claim.productId} sku={claim.sku} name={claim.name} />
        <div className="text-xs text-muted-foreground">Sent {formatDateTime(claim.claimedAt)}</div>
      </div>
      <div className="flex items-end gap-2">
        <div>
          <Label htmlFor={`bundle-id-${claim.id}`} className="text-xs">Mintsoft bundle ID (if it exists)</Label>
          <Input id={`bundle-id-${claim.id}`} value={bundleId} onChange={(event) => setBundleId(event.target.value)} className="h-8 w-40" inputMode="numeric" />
        </div>
        <Button size="sm" variant="outline" disabled={disabled || !bundleId.trim()} onClick={() => onResolve(claim, { kind: 'link', externalBundleId: bundleId })}>
          Link to this bundle
        </Button>
      </div>
      <div>
        <Button size="sm" variant="outline" disabled={disabled || claim.releaseBlockedReason !== null} onClick={() => onResolve(claim, { kind: 'absent' })}>
          I searched Mintsoft: no bundle
        </Button>
        {claim.releaseBlockedReason && <div className="max-w-sm text-xs text-muted-foreground">{claim.releaseBlockedReason}</div>}
      </div>
    </div>
  )
}
