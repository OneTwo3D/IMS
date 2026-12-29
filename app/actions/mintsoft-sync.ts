'use server'

import { isAnotherBindingsReturnsWarehouse, reactivationReturnsWarehouseRefusal, validateWmsReturnsWarehouse, WMS_BINDING_IS_RETURNS_WAREHOUSE_REFUSAL } from '@/lib/domain/inventory/wms-returns-warehouse'
import { goodsInWarehouseEditRefusal } from '@/lib/domain/inventory/goods-in-warehouse'
import { loadWmsWriteOffRoute, writeOffRoutesByWarehouseCode } from '@/lib/domain/inventory/wms-write-off-route'
import { enabledWmsConnectorIds } from '@/lib/connectors/wms/enabled-connector'
import type { WmsWriteOffRoute } from '@/lib/domain/inventory/wms-unsellable-advice'
import { isQuarantineWarehouseType, QUARANTINE_WMS_BINDING_REFUSAL, returnsOnlyWarehouseIds, readReturnConditionCheckEnabled, RETURN_CONDITIONS, wmsUnsellableReturnRefusal } from '@/lib/domain/inventory/quarantine-warehouse'
import { parseShopIossNumber, SHOP_IOSS_NUMBER_SETTING } from '@/lib/domain/accounting/shop-ioss-number'
import { randomUUID } from 'node:crypto'

import { revalidatePath } from 'next/cache'
import { Prisma, type WmsAsnStatus, type WmsStockMasterSystem, type WmsStockSyncMode } from '@/app/generated/prisma/client'
import { z } from 'zod'
import { readReceiptAccounting } from '@/lib/domain/sales/return-expectation-receipt'
import { ReturnExpectationError } from '@/lib/domain/sales/return-expectation'
import { restockWmsReturnInboxTx, UnsellableAtThreePlRefusal, type WmsReturnRestockActivityMetadata } from '@/lib/domain/inventory/wms-return-restock'
import { stampFirstClose } from '@/lib/domain/inventory/return-parcel-ledger'
import { db } from '@/lib/db'
import { logActivity } from '@/lib/activity-log'
import { recordWmsMutationEvent } from '@/lib/domain/wms/mutation-audit'
import { findSkipWmsGoodsInTransferIds, SKIP_WMS_GOODS_IN_ASN_REFUSAL } from '@/lib/domain/wms/transfer-skip-goods-in'
import { listForeignAsnMarks, markForeignAsn, readForeignAsnIds, unmarkForeignAsn, type ForeignAsnResult, type ForeignAsnSourceType } from '@/lib/domain/wms/foreign-asn-marks'
import { alignmentConfirmationSurvivesSave, alignmentDryRunEvidenceQuery } from '@/lib/domain/wms/alignment-dry-run'
import { lockMintsoftCourierServiceMap, lockMintsoftDispatchSettings } from '@/lib/connectors/mintsoft/settings/dispatch-settings-lock'
import { resetWmsDeltaCursors } from '@/lib/domain/wms/dispatch-sweep'
import { wmsDeltaCursorKeys } from '@/lib/domain/wms/delta-cursor-generation'
import {
  configChangeMetadata,
  describeConfigChange,
  diffConfigSnapshots,
  diffRoutingMap,
  parseRoutingMap,
  type ConfigSnapshot,
} from '@/lib/domain/wms/config-audit'
import type { FreshAuthFailureResult } from '@/lib/auth/session-gates'
import { freshAuthFailureResult, requireAdmin, requireFreshPermission, requirePermission } from '@/lib/auth/server'
import {
  DEFAULT_MINTSOFT_CONNECTION_LABEL,
  fetchMintsoftAsnsForDuplicateRecovery,
  findRecoverableMintsoftAsn,
  MintsoftAsnRecoveryLineIdentityUnreadableError,
  type MintsoftAsnMapKnowledge,
  MintsoftAsnCreateVerificationError,
  getMintsoftSettings,
  invalidateMintsoftAccessToken,
  MINTSOFT_AUTH_TOKEN_KEY,
  MINTSOFT_DEFAULT_ADMIN_ORDER_URL_TEMPLATE,
  mintsoftDeltaScopeChanged,
  MintsoftAuthModeError,
  parseMintsoftAuthMode,
  resolveMintsoftAuthMode,
  testMintsoftConnectionSettings,
  testMintsoftFixedApiKey,
  validateMintsoftBaseUrl,
  withMintsoftAuthModeTransition,
  type MintsoftAuthMode,
  type MintsoftSettings,
} from '@/lib/connectors/mintsoft'
import { inferShoppingOrderLookupConnector } from '@/lib/fulfillment/shopping-order-lookup'
import {
  clearMintsoftAlignmentCreditsForBinding,
  createMintsoftBindingHandover,
  findLiveStockSyncForWarehouse,
  runStockSyncForBinding,
  writeMintsoftBindingHandover,
} from '@/lib/connectors/mintsoft/sync/stock-sync'
import { mintsoftAsnCreateShadowNotice, mintsoftProducerSeam } from '@/lib/connectors/mintsoft/producer-seam'
import { resolveAsnSupplier } from '@/lib/connectors/mintsoft/suppliers/asn-supplier'
import { runMintsoftProductVerify } from '@/lib/connectors/mintsoft/sync/product-sync'
import { describeContentRun, resetContentRefusals } from '@/lib/connectors/mintsoft/sync/product-content-sync'
import { describeShadowedBundles, describeShadowedProducts } from '@/lib/connectors/mintsoft/operator-action-seam'
import { runMintsoftBundleVerify } from '@/lib/connectors/mintsoft/sync/bundle-sync'
import {
  listKeptBundleClaims,
  resolveKeptBundleClaim,
  type KeptBundleClaimPage,
} from '@/lib/connectors/mintsoft/sync/bundle-claim-resolution'
import { parseMintsoftThresholds, sanitizeMintsoftThresholds } from '@/lib/connectors/mintsoft/sync/stock-sync-helpers'
import { parseDefaultCourierId } from '@/lib/connectors/mintsoft/api/order-push'
import {
  mapMintsoftReturnsInboxRow,
  runMintsoftReturnsSync,
  type MintsoftReturnsInboxRow,
} from '@/lib/connectors/mintsoft/sync/returns-sync'
import { interpretMintsoftWireAsnStatus } from '@/lib/connectors/mintsoft/api/asn-status'
import { enqueueMintsoftBookedInRecheckForAsn, fetchMintsoftAsnStateForClose, replayMintsoftBookedInEventsForAsn } from '@/lib/jobs/wms/process-mintsoft-booked-in-event'
import { WMS_INBOUND_EVENT_PROCESSING_STATUS } from '@/lib/domain/wms/inbound-event-status'
import {
  hasOutstandingQty,
  loadTransferLineOutstandingQty,
  outstandingQtyEquals,
  requireOutstandingQty,
  type TransferLineOutstandingQty,
} from '@/lib/domain/inventory/transfer-landed-quantity'
import {
  disposePendingAsnReservation,
  disposePendingTransferAsnReservation,
  lockPendingAsnReservation,
  lockPendingTransferAsnReservation,
  pendingAsnReservationCarriesCredit,
  type LockedPendingAsnReservation,
} from '@/lib/domain/wms/pending-asn-retirement'
import {
  ASN_CREATE_IN_FLIGHT_GRACE_MS,
  hasActiveMintsoftBinding,
  activeBindingRefusal,
  isStuckAsnReservation,
  readStuckAsnParent,
  retireStuckAsnReservation,
} from '@/lib/connectors/mintsoft/stuck-asn-reservation'
import {
  hasPoOrdinaryOutstandingQty,
  loadPurchaseOrderLineOutstandingQty,
  poOrdinaryOutstandingQtyEquals,
  requirePoLineOutstandingQty,
  type PurchaseOrderLineOutstandingQty,
} from '@/lib/domain/inventory/po-line-landed-quantity'
import { lockPurchaseOrders, lockStockTransfers, lockWmsAsnMaps } from '@/lib/domain/wms/transfer-asn-lock-order'
import { closeAsnShort, type RemoteAsnForClose } from '@/lib/domain/wms/asn-close-short'
import { loadUnreconciledManualReceiptQty } from '@/lib/domain/wms/manual-receipt-pool'
import {
  assertPendingAsnReservationStillOurs,
  PendingAsnFinalizationConflictError,
} from '@/lib/domain/wms/pending-asn-finalization'
import { getWmsConnector, isWmsConnectorConfigured } from '@/lib/connectors/wms/registry'
import { getIntegrationPluginState, isIntegrationPluginEnabled } from '@/lib/integration-plugins'
import { hasPermission } from '@/lib/permissions'
import { getPublicAppUrl } from '@/lib/public-app-url'
import { getActiveSettingEnvOverrides, maskSettingSecret, serializeSettingValue } from '@/lib/settings-store'
import {
  buildIntegrationConnectionFingerprint,
  getIntegrationConnectionTestState,
  integrationConnectionFingerprintSecret,
  recordIntegrationConnectionTest,
  type IntegrationConnectionTestState,
} from '@/lib/integration-connection-test-gate'
import { CONFIRMATION_REQUIRED_CODE, isExplicitlyConfirmed, typedConfirmationMatches, type ActionConfirmation } from '@/lib/typed-confirmation'
import type { ShoppingConnectorId } from '@/lib/connectors/shopping-registry'
import type { WmsAsnPackagingType, WmsAsnRef } from '@/lib/connectors/wms/types'
import type {
  WmsAsnRow,
  WmsPurchaseOrderAsnStateCore,
  WmsTransferAsnStateCore,
  WmsCreateAsnInput,
} from '@/lib/connectors/wms/asn-types'

type MintsoftOrderLookupConnector = ShoppingConnectorId | ''

type MintsoftBindingSelect = {
  id: true
  warehouseId: true
  externalWarehouseId: true
  connectionId: true
  pairingChangedAt: true
  active: true
  stockSyncMode: true
  stockMasterSystem: true
  bundleSyncDirection: true
  returnsMode: true
  syncFrequencyMinutes: true
  discrepancyThresholds: true
  reportRecipients: true
  alignmentConfirmedAt: true
  alignDownReasonId: true
  returnsWarehouseId: true
  returnsWarehouse: {
    select: {
      code: true
      name: true
    }
  }
  alignDownReason: {
    select: {
      name: true
      active: true
      accountCode: true
    }
  }
  connector: true
  connection: { select: { active: true } }
  lastStockSyncAt: true
  lastStockSyncStatus: true
  warehouse: {
    select: {
      id: true
      code: true
      name: true
      active: true
    }
  }
}

const mintsoftBindingSelect = {
  id: true,
  warehouseId: true,
  externalWarehouseId: true,
  connectionId: true,
  pairingChangedAt: true,
  active: true,
  stockSyncMode: true,
  stockMasterSystem: true,
  bundleSyncDirection: true,
  returnsMode: true,
  syncFrequencyMinutes: true,
  discrepancyThresholds: true,
  reportRecipients: true,
  alignmentConfirmedAt: true,
  alignDownReasonId: true,
  returnsWarehouseId: true,
  returnsWarehouse: { select: { code: true, name: true } },
  alignDownReason: {
    select: {
      name: true,
      // Read by the 3PL write-off route (writeOffRoutesByWarehouseCode).
      active: true,
      accountCode: true,
    },
  },
  connector: true,
  connection: { select: { active: true } },
  lastStockSyncAt: true,
  lastStockSyncStatus: true,
  warehouse: {
    select: {
      id: true,
      code: true,
      name: true,
      active: true,
    },
  },
} satisfies MintsoftBindingSelect

/**
 * ROUND 8, CODEX HIGH — THE REMOTE ASN'S STATUS IS READ, AND WHAT CANNOT BE READ IS REFUSED.
 *
 * THIS USED TO BE A `switch` WHOSE `default` RETURNED `'OPEN'`, over a field the connector never
 * populated. `normalizeMintsoftAsnListRowForRecovery` set `status: null` and the by-id normalizer looked
 * for keys Mintsoft does not serve, so EVERY remote ASN arrived here as `null` and every one was recorded
 * as still to arrive. For a create that was harmless by luck; for a RECOVERY it was the defect: 198 of the
 * tenant's 220 live ASNs are COMPLETE, so the ASN a lost create left behind is usually one the warehouse
 * has already booked in, and recording it OPEN meant no receipt was ever looked for. The cases the switch
 * listed were IMS's OWN enum names — which Mintsoft never sends — so the only arm that could ever run for
 * a remote ASN was the default. What a Mintsoft ASN status MEANS is stated once, in the connector
 * (`lib/connectors/mintsoft/api/asn-status.ts`), against the 13 statuses `GET /api/ASN/Statuses` served
 * live on 2026-09-24; anything outside it is `unknown`, and unknown refuses here rather than defaulting.
 *
 * ROUND 9, CODEX HIGH — AND THE STATUS IS READ AS MINTSOFT'S WORD, NEVER AS ONE OF IMS'S OWN. Round 8's
 * interpreter also carried a table of IMS `WmsAsnStatus` names, and IMS's vocabulary overlaps Mintsoft's
 * textually, so a remote `ASNStatus.Name` of `OPEN` — with an `ASNStatusId` nobody recognised beside it —
 * was accepted as KNOWN and recorded as an ASN still to arrive, which is the finding round 8 set out to
 * close arriving by the other door. The two ASN refs this function is ever handed
 * (`connector.createAsn(...)` and `findExistingRemoteAsn(...)`) are BOTH produced by the Mintsoft
 * connector's readers, so `status` here is always Mintsoft's word and `interpretMintsoftWireAsnStatus` is
 * the only resolver that exists for it; the IMS-name table is deleted, not relocated.
 */
class MintsoftAsnStatusUnreadableError extends Error {
  readonly externalAsnId: string

  constructor(externalAsnId: string, detail: string) {
    super(
      `Mintsoft ASN ${externalAsnId} cannot be recorded because its status cannot be interpreted: ${detail}. `
      + 'An ASN whose status IMS cannot read may already have been booked in at the warehouse, and recording '
      + 'it as still to arrive would leave that stock in no IMS figure, so this refuses instead. Nothing was '
      + 'created and no second ASN will be. Check the ASN in Mintsoft, then retry.',
    )
    this.name = 'MintsoftAsnStatusUnreadableError'
    this.externalAsnId = externalAsnId
  }
}

/**
 * ROUND 8. The ASN was adopted or created, the warehouse says goods may already have been received against
 * it, and the receipt reconciliation neither completed nor left anything behind that will retry. There is
 * no safe silent outcome here: the ASN map row exists (so no duplicate ASN can go out), but the stock is
 * unaccounted for and nothing is queued to account for it — which is exactly what round 8's finding was.
 */
class MintsoftAsnReceiptNotReconciledError extends Error {
  constructor(externalAsnId: string, remoteStatusName: string | null, detail: string) {
    super(
      `Mintsoft ASN ${externalAsnId} is recorded, but Mintsoft reports it as `
      + `${remoteStatusName ?? 'already received'} and its receipt could not be reconciled: ${detail}. The `
      + 'goods may already be on the warehouse shelves and are NOT in an IMS stock figure or cost layer yet. '
      + 'No second ASN was created and none will be. Use "Re-check" on this ASN once the cause is cleared; '
      + 'the overdue-ASN watchdog will keep reporting it until it is.',
    )
    this.name = 'MintsoftAsnReceiptNotReconciledError'
  }
}

/**
 * `asn.status` MUST BE A VALUE ONE OF THE MINTSOFT CONNECTOR'S ASN READERS PRODUCED — i.e. Mintsoft's own
 * word about this ASN, or the marked unresolvable string one of those readers emits when Mintsoft's status
 * fields do not resolve or do not agree. It is never an IMS `WmsAsnStatus` value; round 9's finding was
 * precisely that one being accepted as if it were Mintsoft's.
 */
function requireMintsoftWireAsnReceiptState(asn: { externalAsnId: string; status: string | null }): {
  wmsStatus: WmsAsnStatus
  statusName: string
  receiptMayHaveHappened: boolean
} {
  const state = interpretMintsoftWireAsnStatus(asn.status)
  if (state.kind === 'unknown') {
    throw new MintsoftAsnStatusUnreadableError(asn.externalAsnId, state.detail)
  }
  return { wmsStatus: state.wmsStatus, statusName: state.statusName, receiptMayHaveHappened: state.receiptMayHaveHappened }
}

export type MintsoftConnectionSettingsMasked = {
  label: string
  baseUrl: string
  /** 'credentials' | 'api_key' — see MintsoftAuthMode (o3d-092). */
  authMode: MintsoftAuthMode
  /** Non-null when the stored/env mode is malformed; save+test are blocked. */
  authModeError: string | null
  /** True when MINTSOFT_AUTH_MODE pins the mode; the UI must not offer a change. */
  authModeEnvPinned: boolean
  staticApiKey: string
  staticApiKeyMasked: boolean
  username: string
  password: string
  passwordMasked: boolean
  webhookSecret: string
  webhookSecretMasked: boolean
  envOverrides: Record<string, string>
  orderLookupConnector: MintsoftOrderLookupConnector
  active: boolean
  connectionTest: IntegrationConnectionTestState
}

/**
 * WHAT THE MINTSOFT SCREENS SHOW ABOUT THE CONNECTION — AND NOT WHETHER IT IS CONFIGURED
 * (PR #680 (WMS connector removal) round 14, Codex HIGH 2).
 *
 * `configured` USED TO BE THE FIRST FIELD HERE, and both builders below recomputed it as
 * `Boolean(connection.baseUrl.trim() && mintsoftHasAuthMaterial(settings))`. That is a SECOND
 * computation of a fact the WMS boundary had already decided: `isWmsConnectorConfigured('mintsoft')`
 * → `MintsoftConnector.isConfigured()` → `isMintsoftConfigured()`, which is narrower on purpose —
 * it reads `getMintsoftApiConfiguration().baseUrl`, the ONLY base URL a Mintsoft request is ever
 * built from, so a stored value that fails `validateExternalBaseUrl` normalizes to `''` and the
 * connection is correctly unusable.
 *
 * The two answers therefore DIVERGED on exactly the case round 12 fixed: a malformed stored base URL
 * is non-blank, so the recomputation said `true`. `/sync` printed "Configured" and ENABLED Run
 * Product Verify, Run Bundle Verify and Poll Returns off it; onboarding printed "Connected to
 * <endpoint>" and "connection is already configured". Every one of those is read off the NESTED
 * value, while the registry envelope beside it said the connection cannot make a single call. Round
 * 10 fixed this exact shape at the facade; the DTO builders were the layer past it.
 *
 * THE FIX IS THE DELETION. There is one verdict, produced once, in
 * `lib/connectors/mintsoft/api/auth.ts`, carried by the envelope
 * (`WmsSyncDashboardData.configured` / `WmsOnboardingConnectionData.configured`) and handed to the
 * Mintsoft renderers as a prop. This type does not restate it, so the renderers cannot read a
 * second one: `data.status.configured` is a compile error, not a value that might agree.
 */
export type MintsoftConnectionStatus = {
  active: boolean
  bindingCount: number
  lastAuthAt: string | null
  lastStockSyncAt: string | null
}

export type MintsoftBindingRow = {
  id: string
  warehouseId: string
  warehouseCode: string
  warehouseName: string
  warehouseActive: boolean
  externalWarehouseId: string
  active: boolean
  stockSyncMode: string
  stockMasterSystem: string
  bundleSyncDirection: string
  returnsMode: string
  syncFrequencyMinutes: number
  discrepancyThresholds: {
    absoluteDelta: number | null
    percentDelta: number | null
    alignDownMaxSkus?: number | null
    alignDownMaxPercent?: number | null
    alignDownMaxValue?: number | null
    alignDownDailyCap?: number | null
  } | null
  reportRecipients: string[]
  alignmentConfirmedAt: string | null
  alignmentDryRunReady: boolean
  alignDownReasonId: string | null
  alignDownReasonName: string | null
  /** Where this binding's returns are staged and restocked by default; null = the binding's own warehouse. */
  returnsWarehouseId: string | null
  returnsWarehouseCode: string | null
  lastStockSyncAt: string | null
  lastStockSyncStatus: string | null
}

export type MintsoftWarehouseOption = {
  id: string
  code: string
  name: string
  active: boolean
  /** STANDARD, QUARANTINE or RESTOCK. With return_condition_check_enabled on, a QUARANTINE warehouse takes unsellable returns. */
  type: string
  /** A returns warehouse must be neither for sale nor synced to the store (the Returns go to list hides those). */
  availableForSale: boolean
  syncToStore: boolean
}

export type MintsoftExternalWarehouseOption = {
  externalId: string
  name: string
}

export type MintsoftSyncJobRow = {
  id: string
  warehouseCode: string | null
  status: string
  totalChecked: number
  matched: number
  mismatched: number
  corrected: number
  skipped: number
  errors: number
  startedAt: string
  finishedAt: string | null
  triggeredBy: string | null
}

export type MintsoftDiscrepancyRow = {
  id: string
  warehouseCode: string
  sku: string
  productId: string | null
  productName: string | null
  category: string
  status: string
  imsValue: string | null
  wmsValue: string | null
  delta: string | null
  message: string | null
  detectionCount: number
  lastSeenAt: string
}


// ASN view-models conform to the connector-agnostic WMS contract
// (lib/connectors/wms/asn-types.ts); core flows consume the generic types via
// the app/actions/wms-asn.ts facade.
export type MintsoftPurchaseOrderAsnRow = WmsAsnRow

export type MintsoftPurchaseOrderAsnState = WmsPurchaseOrderAsnStateCore

export type MintsoftTransferAsnState = WmsTransferAsnStateCore

export type MintsoftCreatePurchaseOrderAsnInput = WmsCreateAsnInput

export type MintsoftBundleLinkRow = {
  id: string
  productId: string
  sku: string
  name: string
  externalBundleId: string
  checksum: string | null
  lastSyncedAt: string | null
}

export type MintsoftReceiptReviewEventRow = {
  id: string
  externalEventId: string
  externalAsnId: string | null
  receivedAt: string
  lastError: string | null
  warnings: string[]
  lineCount: number
}

export type MintsoftDashboardData = {
  connection: MintsoftConnectionSettingsMasked
  status: MintsoftConnectionStatus
  bindings: MintsoftBindingRow[]
  warehouses: MintsoftWarehouseOption[]
  externalWarehouses: MintsoftExternalWarehouseOption[]
  warehouseLookupError: string | null
  recentStockSyncJobs: MintsoftSyncJobRow[]
  openDiscrepancies: MintsoftDiscrepancyRow[]
  /** Every open discrepancy, including those beyond the listed ones. */
  openDiscrepancyCount: number
  bundleLinks: MintsoftBundleLinkRow[]
  /** Bundle creates that may have reached Mintsoft and are waiting for an operator (see bundle-create-outcome.ts). */
  keptBundleClaims: KeptBundleClaimPage
  returnsInbox: MintsoftReturnsInboxRow[]
  receiptReviewEvents: MintsoftReceiptReviewEventRow[]
  receiptReviewEventCount: number
  availableOrderLookupConnectors: ShoppingConnectorId[]
  orderLookupConnectorRequired: boolean
  /** Active adjustment reasons for the align-down reason picker (6oyu.1). */
  adjustmentReasons: MintsoftAdjustmentReasonOption[]
  /** The switch return_condition_check_enabled: the restock dialog asks for the returned items' condition. */
  returnConditionCheckEnabled: boolean
  /** The 3PL write-off route per bound warehouse code, as the server's refusal computes it (loadWmsWriteOffRoute); a code not listed is UNKNOWN. */
  writeOffRouteByWarehouseCode: Record<string, WmsWriteOffRoute>
  /** Codes of the returns-only warehouses (an active binding's Returns go to, and no binding's main warehouse): an unsellable return staged there may be booked into IMS quarantine. */
  returnsOnlyWarehouseCodes: string[]
}

export type MintsoftAdjustmentReasonOption = {
  id: string
  name: string
  hasAccountCode: boolean
}

export type MintsoftOnboardingConnectionData = {
  connection: MintsoftConnectionSettingsMasked
  status: MintsoftConnectionStatus
}

export type MintsoftConnectionInput = {
  label?: string
  baseUrl: string
  username?: string
  password?: string
  webhookSecret?: string
  orderLookupConnector?: MintsoftOrderLookupConnector
  active?: boolean
}

export type MintsoftBindingInput = {
  id?: string
  warehouseId: string
  externalWarehouseId: string
  active?: boolean
  stockSyncMode?: 'DISABLED' | 'NOTIFICATION_ONLY' | 'ALIGN_TO_WMS'
  stockMasterSystem?: 'IMS' | 'WMS'
  bundleSyncDirection?: 'DISABLED' | 'IMS_TO_WMS' | 'WMS_TO_IMS'
  returnsMode?: 'DISABLED' | 'POLL' | 'WEBHOOK'
  syncFrequencyMinutes?: number
  discrepancyThresholds?: {
    absoluteDelta?: number | null
    percentDelta?: number | null
    alignDownMaxSkus?: number | null
    alignDownMaxPercent?: number | null
    alignDownMaxValue?: number | null
    alignDownDailyCap?: number | null
  }
  reportRecipients?: string[]
  alignDownReasonId?: string | null
  /** Where returns go; null = the binding's own warehouse. Omitted = not part of this save (neither validated nor written). */
  returnsWarehouseId?: string | null
}

/**
 * The effective auth mode for a connection write/test.
 *
 * An OMITTED mode preserves whatever is stored — it must never default to
 * 'credentials'. Not every caller submits the field (the onboarding form did
 * not), and defaulting would silently downgrade a fixed-key connection back to
 * credentials, log in, and rotate the tenant key.
 */
function resolveConnectionAuthMode(
  submitted: MintsoftAuthMode | undefined,
  existingSettings: Pick<MintsoftSettings, 'mintsoft_auth_mode'>,
): MintsoftAuthMode {
  // Throws MintsoftAuthModeError on a malformed stored/env value, which the
  // callers surface as a blocking configuration error. Mapping it to
  // 'credentials' would let an operator who is merely INVESTIGATING a broken
  // config trigger a tenant-key rotation by clicking Test Connection.
  const effective = resolveMintsoftAuthMode(existingSettings.mintsoft_auth_mode)

  // When MINTSOFT_AUTH_MODE is set in the environment it is authoritative at
  // runtime — getSettingValue prefers the env fallback over the stored row, so
  // a write here could not change the mode anyway. Letting untrusted form input
  // take precedence would therefore make save/test act on a mode the runtime
  // does not use: submit 'credentials' against an env-pinned 'api_key' and the
  // action calls /api/Auth, rotating the tenant key, while every sync carries
  // on in fixed-key mode with a now-stale key.
  const envPinned = Boolean(getActiveSettingEnvOverrides(['mintsoft_auth_mode']).mintsoft_auth_mode)
  if (envPinned) {
    if (submitted && submitted !== effective) {
      throw new MintsoftAuthModeError(
        `Mintsoft authentication is pinned to "${effective}" by the MINTSOFT_AUTH_MODE ` +
        'environment variable and cannot be changed here. Update the environment instead.',
      )
    }
    return effective
  }

  return submitted ?? effective
}

/**
 * Persist the auth-bearing settings and drop the cached rotating token.
 *
 * Called INSIDE the auth lease so the mode, the key and the cache clear all
 * land before any competing `/api/Auth` call can start. Splitting the test from
 * the persist across the lease boundary would leave the window this lease
 * exists to close (o3d-8u7).
 *
 * Module-local rather than exported: this file is `'use server'`, so every
 * export must be a callable server action.
 */
async function persistMintsoftConnectionAuth(values: {
  authMode: MintsoftAuthMode
  staticApiKey: string
  username: string
  password: string
  webhookSecret: string
  connection: {
    label: string
    baseUrl: string
    orderLookupConnector: string | null
    active: boolean
  }
}): Promise<{ connectionId: string; before: ConfigSnapshot | null }> {
  // ONE transaction for the auth settings, the cached-token deletion and the
  // connection row. These used to be three separate steps with the connection
  // update running after the lease was released, so a failure there — a
  // (connector,label) conflict, a transient DB error — committed the new mode
  // and key against the OLD base URL, leaving the runtime authenticating one
  // way and pointing somewhere else.
  return db.$transaction(async (tx) => {
    await tx.setting.upsert({
      where: { key: 'mintsoft_auth_mode' },
      create: { key: 'mintsoft_auth_mode', value: serializeSettingValue('mintsoft_auth_mode', values.authMode) },
      update: { value: serializeSettingValue('mintsoft_auth_mode', values.authMode) },
    })
    // Its OWN slot, never mintsoft_api_key: that key is the cache for the
    // rotating 24-hour token, so a credentials-mode refresh would overwrite the
    // operator's fixed key (o3d-092).
    await tx.setting.upsert({
      where: { key: 'mintsoft_static_api_key' },
      create: { key: 'mintsoft_static_api_key', value: serializeSettingValue('mintsoft_static_api_key', values.staticApiKey) },
      update: { value: serializeSettingValue('mintsoft_static_api_key', values.staticApiKey) },
    })
    await tx.setting.upsert({
      where: { key: 'mintsoft_username' },
      create: { key: 'mintsoft_username', value: serializeSettingValue('mintsoft_username', values.username) },
      update: { value: serializeSettingValue('mintsoft_username', values.username) },
    })
    await tx.setting.upsert({
      where: { key: 'mintsoft_password' },
      create: { key: 'mintsoft_password', value: serializeSettingValue('mintsoft_password', values.password) },
      update: { value: serializeSettingValue('mintsoft_password', values.password) },
    })
    await tx.setting.upsert({
      where: { key: 'mintsoft_webhook_secret' },
      create: { key: 'mintsoft_webhook_secret', value: serializeSettingValue('mintsoft_webhook_secret', values.webhookSecret) },
      update: { value: serializeSettingValue('mintsoft_webhook_secret', values.webhookSecret) },
    })

    // The cached rotating token dies in the SAME commit. Outside it, a failure
    // could leave a stale token alongside a newly-written mode.
    await tx.setting.deleteMany({ where: { key: MINTSOFT_AUTH_TOKEN_KEY } })

    // q66in.7.2: the BEFORE image is read HERE, inside the same transaction that overwrites it —
    // not by the caller beforehand. A snapshot taken outside can be stale by the time the write
    // lands, which would make the audit entry claim a transition that never happened.
    const existing = await tx.wmsConnection.findFirst({
      where: { connector: 'mintsoft' },
      orderBy: [{ createdAt: 'asc' }],
      select: { id: true, label: true, baseUrl: true, orderLookupConnector: true, active: true },
    })

    const row = existing
      ? await tx.wmsConnection.update({
          where: { id: existing.id },
          data: { ...values.connection, tokenExpiresAt: null, lastAuthAt: null },
          select: { id: true },
        })
      : await tx.wmsConnection.create({
          data: { connector: 'mintsoft', ...values.connection, tokenExpiresAt: null, lastAuthAt: null },
          select: { id: true },
        })

    return {
      connectionId: row.id,
      before: existing
        ? {
            label: existing.label,
            baseUrl: existing.baseUrl,
            orderLookupConnector: existing.orderLookupConnector,
            active: existing.active,
          }
        : null,
    }
  })
}

/** A validation failure, distinct from a failed connection test. */
class MintsoftConnectionInputError extends Error {}

const MintsoftConnectionInputSchema = z.object({
  label: z.string().max(120).optional(),
  baseUrl: z.string().min(1, 'Base URL is required.'),
  // o3d-092. 'api_key' is a hard guarantee that /api/Auth is never called:
  // logging in mints a NEW tenant key and invalidates the old one, knocking
  // the woocommerce-mintsoft-sync sweep and the shipping-label service (which
  // share this tenant's key) offline.
  //
  // Deliberately NO .default(): an omitted field must PRESERVE the stored mode,
  // not reset it. Not every caller submits it — the onboarding form does not —
  // and defaulting to 'credentials' would let re-saving through onboarding
  // silently downgrade a fixed-key connection, log in with the retained
  // credentials, and rotate the tenant key. resolveConnectionAuthMode() below
  // does the preserving.
  authMode: z.enum(['credentials', 'api_key']).optional(),
  staticApiKey: z.string().optional().default(''),
  username: z.string().optional().default(''),
  password: z.string().optional().default(''),
  webhookSecret: z.string().optional().default(''),
  // '' means "no storefront lookup"; the rest are the registered shopping connector ids
  // (a retired storefront id is no longer accepted here).
  orderLookupConnector: z.enum(['', 'woocommerce']).optional().default(''),
  active: z.boolean().optional(),
})

const MintsoftBindingInputSchema = z.object({
  id: z.string().min(1).optional(),
  warehouseId: z.string().min(1, 'Warehouse is required.'),
  externalWarehouseId: z.string().min(1, 'External warehouse ID is required.'),
  active: z.boolean().optional(),
  stockSyncMode: z.enum(['DISABLED', 'NOTIFICATION_ONLY', 'ALIGN_TO_WMS']).optional(),
  stockMasterSystem: z.enum(['IMS', 'WMS']).optional(),
  bundleSyncDirection: z.enum(['DISABLED', 'IMS_TO_WMS', 'WMS_TO_IMS']).optional(),
  returnsMode: z.enum(['DISABLED', 'POLL', 'WEBHOOK']).optional(),
  syncFrequencyMinutes: z.number().int().positive().optional(),
  discrepancyThresholds: z.object({
    absoluteDelta: z.number().nonnegative().nullable().optional(),
    percentDelta: z.number().nonnegative().nullable().optional(),
    /** Per-run align-down circuit breaker (blank = the safe default: 10 SKUs, 10% of SKUs checked, 500 total value). */
    alignDownMaxSkus: z.number().int('The align-down SKU limit must be a whole number.').positive('The align-down SKU limit must be above zero.').nullable().optional(),
    alignDownMaxPercent: z.number().positive('The align-down percent limit must be above zero.').max(100, 'The align-down percent limit cannot exceed 100.').nullable().optional(),
    alignDownMaxValue: z.number().positive('The align-down value limit must be above zero.').nullable().optional(),
    /** Rolling-24-hour write-off cap per warehouse (blank = the default, 1000 in base currency). */
    alignDownDailyCap: z.number().positive('The daily write-off cap must be above zero.').nullable().optional(),
  }).optional(),
  reportRecipients: z.array(z.string().email('Report recipients must be valid email addresses.')).optional(),
  alignDownReasonId: z.string().min(1).nullable().optional(),
  returnsWarehouseId: z.string().min(1).nullable().optional(),
})

const MintsoftBindingDeleteSchema = z.string().min(1, 'Binding ID is required.')
const MintsoftExternalAsnIdSchema = z.string().trim().min(1, 'ASN ID is required.')
const MintsoftReturnRestockInputSchema = z.object({
  id: z.string().min(1, 'Return inbox item ID is required.'),
  warehouseId: z.string().min(1, 'Warehouse is required.'),
  /** Switch return_condition_check_enabled: the condition of the returned items, checked against the warehouse (unsellable goes to quarantine). Ignored with the switch off. */
  condition: z.enum(RETURN_CONDITIONS).nullable().optional(),
  /** The adjustment reason whose GL account is credited for the value of units no refund covers. */
  adjustmentReasonId: z.string().min(1).nullable().optional(),
})
const MintsoftCreatePurchaseOrderAsnInputSchema = z.object({
  packagingType: z.enum(['PARCEL', 'PALLET', 'CONTAINER']).nullable().optional(),
  packageCount: z.number().int().positive('Package count must be at least 1.').nullable().optional(),
  eta: z.string().trim().nullable().optional(),
  supplierReference: z.string().trim().max(120, 'Supplier reference is too long.').nullable().optional(),
  carrier: z.string().trim().max(120, 'Carrier is too long.').nullable().optional(),
  autoCallback: z.boolean().optional().default(true),
})

function getValidationErrorMessage(error: z.ZodError): string {
  return error.issues[0]?.message ?? 'Invalid input.'
}

function mapMintsoftConnection(
  connection: {
    label: string | null
    baseUrl: string | null
    orderLookupConnector: string | null
    active: boolean
  } | null,
  settings: MintsoftSettings,
  connectionTest: IntegrationConnectionTestState,
): MintsoftConnectionSettingsMasked {
  const username = settings.mintsoft_username
  const password = settings.mintsoft_password
  const webhookSecret = settings.mintsoft_webhook_secret
  const staticApiKey = settings.mintsoft_static_api_key

  return {
    label: connection?.label ?? '',
    baseUrl: connection?.baseUrl ?? '',
    // A malformed stored/env mode is reported, not silently rendered as
    // 'credentials' — otherwise the UI would show a safe-looking mode for a
    // config that actually blocks every save and test.
    authMode: parseMintsoftAuthMode(settings.mintsoft_auth_mode) ?? 'credentials',
    authModeError: settings.mintsoft_auth_mode.trim() && !parseMintsoftAuthMode(settings.mintsoft_auth_mode)
      ? `Mintsoft auth mode "${settings.mintsoft_auth_mode.trim()}" is not recognised. `
        + 'Saving and testing are blocked until it is set to "credentials" or "api_key".'
      : null,
    authModeEnvPinned: Boolean(getActiveSettingEnvOverrides(['mintsoft_auth_mode']).mintsoft_auth_mode),
    staticApiKey: maskSettingSecret('mintsoft_static_api_key', staticApiKey),
    staticApiKeyMasked: Boolean(staticApiKey),
    username,
    password: maskSettingSecret('mintsoft_password', password),
    passwordMasked: Boolean(password),
    webhookSecret: maskSettingSecret('mintsoft_webhook_secret', webhookSecret),
    webhookSecretMasked: Boolean(webhookSecret),
    envOverrides: getActiveSettingEnvOverrides([
      'mintsoft_api_key',
      'mintsoft_auth_mode',
      'mintsoft_static_api_key',
      'mintsoft_username',
      'mintsoft_password',
      'mintsoft_webhook_secret',
    ]),
    orderLookupConnector: (connection?.orderLookupConnector as MintsoftOrderLookupConnector | null) ?? '',
    active: connection?.active ?? true,
    connectionTest,
  }
}

function mapMintsoftBinding(row: {
  id: string
  warehouseId: string
  externalWarehouseId: string
  connectionId: string
  pairingChangedAt: Date
  active: boolean
  stockSyncMode: string
  stockMasterSystem: string
  bundleSyncDirection: string
  returnsMode: string
  syncFrequencyMinutes: number
  discrepancyThresholds: Prisma.JsonValue | null
  reportRecipients: string[]
  alignmentConfirmedAt: Date | null
  alignDownReasonId: string | null
  alignDownReason: { name: string } | null
  returnsWarehouseId: string | null
  returnsWarehouse: { code: string } | null
  lastStockSyncAt: Date | null
  lastStockSyncStatus: string | null
  warehouse: {
    id: string
    code: string
    name: string
    active: boolean
  }
}, options?: {
  alignmentDryRunReady?: boolean
}): MintsoftBindingRow {
  return {
    id: row.id,
    warehouseId: row.warehouseId,
    warehouseCode: row.warehouse.code,
    warehouseName: row.warehouse.name,
    warehouseActive: row.warehouse.active,
    externalWarehouseId: row.externalWarehouseId,
    active: row.active,
    stockSyncMode: row.stockSyncMode,
    stockMasterSystem: row.stockMasterSystem,
    bundleSyncDirection: row.bundleSyncDirection,
    returnsMode: row.returnsMode,
    syncFrequencyMinutes: row.syncFrequencyMinutes,
    discrepancyThresholds: parseMintsoftThresholds(row.discrepancyThresholds),
    reportRecipients: row.reportRecipients,
    alignmentConfirmedAt: row.alignmentConfirmedAt?.toISOString() ?? null,
    alignmentDryRunReady: options?.alignmentDryRunReady ?? false,
    alignDownReasonId: row.alignDownReasonId,
    alignDownReasonName: row.alignDownReason?.name ?? null,
    returnsWarehouseId: row.returnsWarehouseId,
    returnsWarehouseCode: row.returnsWarehouse?.code ?? null,
    lastStockSyncAt: row.lastStockSyncAt?.toISOString() ?? null,
    lastStockSyncStatus: row.lastStockSyncStatus,
  }
}

function mapMintsoftSyncJob(row: {
  id: string
  status: string
  totalChecked: number
  matched: number
  mismatched: number
  corrected: number
  skipped: number
  errors: number
  startedAt: Date
  finishedAt: Date | null
  triggeredBy: string | null
  warehouse: {
    code: string
  } | null
}): MintsoftSyncJobRow {
  return {
    id: row.id,
    warehouseCode: row.warehouse?.code ?? null,
    status: row.status,
    totalChecked: row.totalChecked,
    matched: row.matched,
    mismatched: row.mismatched,
    corrected: row.corrected,
    skipped: row.skipped,
    errors: row.errors,
    startedAt: row.startedAt.toISOString(),
    finishedAt: row.finishedAt?.toISOString() ?? null,
    triggeredBy: row.triggeredBy,
  }
}

function mapMintsoftDiscrepancy(row: {
  id: string
  sku: string | null
  category: string
  status: string
  imsValue: string | null
  wmsValue: string | null
  delta: Prisma.Decimal | null
  message: string | null
  detectionCount: number
  lastSeenAt: Date
  product: {
    id: string
    name: string
    sku: string
  } | null
  warehouse: {
    code: string
  }
}): MintsoftDiscrepancyRow {
  return {
    id: row.id,
    warehouseCode: row.warehouse.code,
    sku: row.product?.sku ?? row.sku ?? '',
    productId: row.product?.id ?? null,
    productName: row.product?.name ?? null,
    category: row.category,
    status: row.status,
    imsValue: row.imsValue,
    wmsValue: row.wmsValue,
    delta: row.delta?.toString() ?? null,
    message: row.message,
    detectionCount: row.detectionCount,
    lastSeenAt: row.lastSeenAt.toISOString(),
  }
}

function parseReceiptReviewDetails(value: Prisma.JsonValue | null): { warnings: string[]; lineCount: number } {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return { warnings: [], lineCount: 0 }
  }
  const record = value as Record<string, unknown>
  return {
    warnings: Array.isArray(record.warnings)
      ? record.warnings.filter((warning): warning is string => typeof warning === 'string')
      : [],
    lineCount: Array.isArray(record.lines) ? record.lines.length : 0,
  }
}

function mapMintsoftReceiptReviewEvent(row: {
  id: string
  externalEventId: string
  externalAsnId: string | null
  receivedAt: Date
  lastError: string | null
  reviewDetails: Prisma.JsonValue | null
}): MintsoftReceiptReviewEventRow {
  const details = parseReceiptReviewDetails(row.reviewDetails)
  return {
    id: row.id,
    externalEventId: row.externalEventId,
    externalAsnId: row.externalAsnId,
    receivedAt: row.receivedAt.toISOString(),
    lastError: row.lastError,
    warnings: details.warnings,
    lineCount: details.lineCount,
  }
}

function trimToNull(value: string | null | undefined): string | null {
  const trimmed = value?.trim()
  return trimmed ? trimmed : null
}

function toJsonValue(value: unknown): Prisma.InputJsonValue | null {
  if (value == null) return null
  if (value instanceof Date) return value.toISOString()
  if (Array.isArray(value)) {
    return value.map((entry) => (
      entry === undefined ? null : toJsonValue(entry)
    )) as Prisma.InputJsonValue
  }
  if (typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>)
        .filter(([, entry]) => entry !== undefined)
        .map(([key, entry]) => [key, entry instanceof Date ? entry.toISOString() : toJsonValue(entry)]),
    ) as Prisma.InputJsonValue
  }
  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
    return value
  }
  return String(value)
}

function mapMintsoftPurchaseOrderAsnRow(row: {
  id: string
  externalAsnId: string
  status: string
  createdAt: Date
  lastCallbackAt: Date | null
  closedAt: Date | null
  lines: Array<{
    expectedQty: Prisma.Decimal
    qtyAccountedViaReceipt: Prisma.Decimal
  }>
}): MintsoftPurchaseOrderAsnRow {
  const totals = row.lines.reduce(
    (acc, line) => ({
      expected: acc.expected + Number(line.expectedQty),
      received: acc.received + Number(line.qtyAccountedViaReceipt),
    }),
    { expected: 0, received: 0 },
  )

  return {
    id: row.id,
    externalAsnId: row.externalAsnId,
    status: row.status,
    createdAt: row.createdAt.toISOString(),
    lastCallbackAt: row.lastCallbackAt?.toISOString() ?? null,
    closedAt: row.closedAt?.toISOString() ?? null,
    lineCount: row.lines.length,
    totalExpectedQty: totals.expected.toString(),
    totalReceivedQty: totals.received.toString(),
  }
}

async function requireMintsoftReadAccess() {
  return requirePermission('sync')
}

async function requireMintsoftWriteAccess() {
  return requirePermission('settings.company')
}

async function requireFreshMintsoftWriteAccess() {
  return requireFreshPermission('settings.company')
}

async function requireMintsoftReturnsWriteAccess() {
  return requirePermission('stock_control.adjust')
}

/** Carrier mapping: IMS shipping-service name → Mintsoft CourierServiceId (Phase 8). */
export async function getMintsoftCourierServiceMap(): Promise<string> {
  await requireMintsoftReadAccess()
  return (await getMintsoftSettings()).mintsoft_courier_service_map
}

export async function saveMintsoftCourierServiceMap(rawJson: unknown): Promise<{ success: boolean; error?: string }> {
  await requireMintsoftWriteAccess()
  const json = typeof rawJson === 'string' ? rawJson.trim() : ''
  if (json) {
    let parsed: unknown
    try {
      parsed = JSON.parse(json)
    } catch {
      return { success: false, error: 'Invalid JSON.' }
    }
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      return { success: false, error: 'Provide a JSON object of shipping-service name → courier service id.' }
    }
    for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
      const id = typeof value === 'number' ? value : Number(String(value).trim())
      if (!Number.isInteger(id) || id <= 0) {
        return { success: false, error: `Value for "${key}" must be a positive integer courier service id.` }
      }
    }
  }
  // q66in.7.2: this save logged NOTHING. A courier map is the highest-consequence routing config in
  // the connector — a wrong or missing entry puts real parcels on the wrong service, or drops the
  // order onto the default courier id — and there was no record that anyone had ever touched it.
  // The entries themselves are recorded as KEY NAMES ONLY (added / removed / changed), not as two
  // dumped maps.
  //
  // q66in.7.2 r4 / Codex r3 #3: THE BEFORE-IMAGE IS READ INSIDE THE WRITE TRANSACTION, behind a row
  // lock on the very row the upsert replaces. Round 1 added the audit but kept the read where it had
  // always been — an unlocked `getMintsoftSettings()` out here — which is the exact staleness the
  // dispatch save was restructured to remove, left standing on the other writer. Two saves reading
  // map A, one committing B, the other committing A back and logging "no change": the B→A move
  // reroutes live parcels onto different courier services and is recorded nowhere. See
  // lockMintsoftCourierServiceMap for why reading inside the transaction is not enough on its own.
  const nextMap = parseRoutingMap(json)
  const { previousMap, routing } = await db.$transaction(async (tx) => {
    const before = parseRoutingMap(await lockMintsoftCourierServiceMap(tx))
    const value = serializeSettingValue('mintsoft_courier_service_map', json)
    await tx.setting.upsert({
      where: { key: 'mintsoft_courier_service_map' },
      create: { key: 'mintsoft_courier_service_map', value },
      update: { value },
    })
    return { previousMap: before, routing: diffRoutingMap(before, nextMap) }
  })

  await logActivity({
    entityType: 'SYNC',
    tag: 'sync',
    action: 'mintsoft_courier_map_updated',
    // A REMOVED entry is called out on its own: it silently falls back to the default courier id,
    // which looks like nothing happened right up until the labels come out wrong.
    description: `Updated Mintsoft courier service map — ${routing.added.length} added, ${routing.changed.length} changed, ${routing.removed.length} removed`,
    level: routing.removed.length > 0 ? 'WARNING' : 'INFO',
    metadata: {
      added: routing.added,
      changed: routing.changed,
      removed: routing.removed,
      before: previousMap,
      after: nextMap,
      entryCount: Object.keys(nextMap).length,
    },
  })

  revalidatePath('/sync')
  return { success: true }
}

/**
 * Whether the Mintsoft order CREATE push carries `IOSSNumber` (the shop's own IOSS number WooCommerce applied to the order, mirrored onto
 * the IMS order; sent only when the order has one). Default OFF: with it off the push payload is unchanged. Mintsoft is live, so this is
 * an explicit operator opt-in, recorded in the activity log.
 */
export async function getMintsoftSendIossNumber(): Promise<boolean> {
  await requireMintsoftReadAccess()
  return (await getMintsoftSettings()).mintsoft_send_ioss_number === 'true'
}

export async function saveMintsoftSendIossNumber(enabled: unknown): Promise<{ success: boolean; error?: string }> {
  await requireMintsoftWriteAccess()
  if (typeof enabled !== 'boolean') return { success: false, error: 'Choose on or off.' }
  const value = serializeSettingValue('mintsoft_send_ioss_number', enabled ? 'true' : 'false')
  const previous = await db.$transaction(async (tx) => {
    const row = await tx.setting.findUnique({ where: { key: 'mintsoft_send_ioss_number' } })
    await tx.setting.upsert({
      where: { key: 'mintsoft_send_ioss_number' },
      create: { key: 'mintsoft_send_ioss_number', value },
      update: { value },
    })
    return row?.value === 'true'
  })
  if (previous !== enabled) {
    await logActivity({
      entityType: 'SYNC',
      tag: 'sync',
      action: 'mintsoft_send_ioss_number_updated',
      level: 'INFO',
      description: `Mintsoft order push ${enabled ? 'now sends' : 'no longer sends'} IOSSNumber (the IOSS number mirrored from WooCommerce, when the order has one).`,
      metadata: { before: previous, after: enabled },
    })
  }
  revalidatePath('/sync')
  return { success: true }
}

/**
 * The shop's own IOSS number (setting `shop_ioss_number`, one value for the whole shop). Orders the EU VAT stamp puts under IOSS store it
 * (never decided again here) and Mintsoft receives it only with `mintsoft_send_ioss_number` on. Blank clears it. Admin-only, audited.
 */
export async function getShopIossNumber(): Promise<string> {
  await requireMintsoftReadAccess()
  const row = await db.setting.findUnique({ where: { key: SHOP_IOSS_NUMBER_SETTING } })
  return row?.value ?? ''
}

export async function saveShopIossNumber(raw: unknown): Promise<{ success: boolean; error?: string }> {
  await requireMintsoftWriteAccess()
  const text = typeof raw === 'string' ? raw.trim() : ''
  const parsed = text ? parseShopIossNumber(text) : ''
  if (parsed === null) return { success: false, error: 'An IOSS number is IM followed by ten digits, for example IM1234567890, or blank to clear it.' }
  const previous = await db.$transaction(async (tx) => {
    const row = await tx.setting.findUnique({ where: { key: SHOP_IOSS_NUMBER_SETTING } })
    await tx.setting.upsert({
      where: { key: SHOP_IOSS_NUMBER_SETTING },
      create: { key: SHOP_IOSS_NUMBER_SETTING, value: parsed },
      update: { value: parsed },
    })
    return row?.value ?? ''
  })
  if (previous !== parsed) {
    await logActivity({
      entityType: 'SYNC',
      tag: 'sync',
      action: 'shop_ioss_number_updated',
      level: 'INFO',
      description: parsed ? `Shop IOSS number ${previous ? `changed from ${previous} to ${parsed}` : `set to ${parsed}`}.` : `Shop IOSS number cleared (was ${previous}).`,
      metadata: { before: previous, after: parsed },
    })
  }
  revalidatePath('/sync')
  return { success: true }
}

/**
 * Order dispatch deep-link template + courier fallback (Phase 8). Both feed the
 * outbound order-push / order-status flow and previously had no UI — settable
 * only via raw DB. A blank template falls back to the proven default; a blank
 * courier id means "no fallback".
 */
export async function getMintsoftOrderDispatchSettings(): Promise<{
  adminOrderUrlTemplate: string
  defaultCourierServiceId: string
  clientId: string
  channelId: string
  warehouseId: string
}> {
  await requireMintsoftReadAccess()
  const settings = await getMintsoftSettings()
  return {
    adminOrderUrlTemplate: settings.mintsoft_admin_order_url_template,
    defaultCourierServiceId: settings.mintsoft_default_courier_service_id,
    clientId: settings.mintsoft_client_id,
    channelId: settings.mintsoft_channel_id,
    warehouseId: settings.mintsoft_warehouse_id,
  }
}

/**
 * Coerce a positive-whole-number id setting (ClientId / ChannelId / WarehouseId)
 * to its trimmed string form. Blank ⇒ unset (allowed). Any non-positive-integer
 * value is rejected so the inbound-delta scope can never be silently misconfigured.
 */
function normalizeMintsoftIdSetting(raw: unknown): { ok: true; value: string } | { ok: false } {
  const value =
    typeof raw === 'number' ? String(raw) : typeof raw === 'string' ? raw.trim() : ''
  if (!value) return { ok: true, value: '' }
  if (!/^\d+$/.test(value) || Number.parseInt(value, 10) <= 0) return { ok: false }
  return { ok: true, value }
}

export async function saveMintsoftOrderDispatchSettings(input: {
  adminOrderUrlTemplate?: unknown
  defaultCourierServiceId?: unknown
  clientId?: unknown
  channelId?: unknown
  warehouseId?: unknown
}): Promise<{ success: boolean; error?: string }> {
  await requireMintsoftWriteAccess()

  const template = typeof input?.adminOrderUrlTemplate === 'string' ? input.adminOrderUrlTemplate.trim() : ''
  if (template && !template.includes('{id}')) {
    return { success: false, error: 'The order URL template must contain the {id} placeholder.' }
  }

  const courierRaw =
    typeof input?.defaultCourierServiceId === 'number'
      ? String(input.defaultCourierServiceId)
      : typeof input?.defaultCourierServiceId === 'string'
        ? input.defaultCourierServiceId.trim()
        : ''
  if (courierRaw && parseDefaultCourierId(courierRaw) == null) {
    return { success: false, error: 'Default courier service id must be a whole positive number, or blank for no fallback.' }
  }

  // ClientId scopes the inbound Order/List delta to our own orders on the shared
  // 3PL tenant (blank disables the delta → per-order reconcile). Channel/Warehouse
  // are optional extra filters.
  const clientId = normalizeMintsoftIdSetting(input?.clientId)
  if (!clientId.ok) {
    return { success: false, error: 'Mintsoft ClientId must be a whole positive number, or blank to disable the inbound Order/List delta.' }
  }
  const channelId = normalizeMintsoftIdSetting(input?.channelId)
  if (!channelId.ok) {
    return { success: false, error: 'Mintsoft ChannelId must be a whole positive number, or blank.' }
  }
  const warehouseId = normalizeMintsoftIdSetting(input?.warehouseId)
  if (!warehouseId.ok) {
    return { success: false, error: 'Mintsoft WarehouseId must be a whole positive number, or blank.' }
  }

  // Finding 4: if the delta SCOPE changes (client/channel/warehouse), the persisted
  // watermark + last-reconcile cursors belong to the OLD scope. Reusing them would
  // start the first query after a scope correction from a stale point, so outstanding
  // new-scope orders predating the overlap would never enter the delta. Detect a
  // change and clear BOTH cursors in the SAME transaction so the next sweep restarts
  // from the lookback window and reconciles immediately.
  //
  // q66in.7.2 / Codex r10 #2: THE BEFORE-IMAGE IS READ INSIDE THIS TRANSACTION, behind a row lock on
  // the very rows the upserts replace — the same correction persistMintsoftConnectionAuth already
  // carries. It was previously a `getMintsoftSettings()` call out here, and BOTH things decided from
  // it were wrong under concurrency: the audit entry could describe a transition that never happened
  // (two saves reading `clientId = 89`, one committing `101`, the other committing `89` back and
  // logging "no change"), and `scopeChanged` — which DISCARDS the delta cursors — was decided from
  // the same stale value. See dispatch-settings-lock.ts for why reading inside the transaction is
  // not sufficient on its own.
  const { before, scopeChanged } = await db.$transaction(async (tx) => {
    const existing = await lockMintsoftDispatchSettings(tx)
    const changed = mintsoftDeltaScopeChanged(
      { clientId: clientId.value, channelId: channelId.value, warehouseId: warehouseId.value },
      existing,
    )

    for (const [key, value] of [
      ['mintsoft_admin_order_url_template', template],
      ['mintsoft_default_courier_service_id', courierRaw],
      ['mintsoft_client_id', clientId.value],
      ['mintsoft_channel_id', channelId.value],
      ['mintsoft_warehouse_id', warehouseId.value],
    ] as const) {
      const serialized = serializeSettingValue(key, value)
      await tx.setting.upsert({
        where: { key },
        create: { key, value: serialized },
        update: { value: serialized },
      })
    }

    // Reset the delta cursors when the scope changed (no-op when they don't exist).
    //
    // o3d-hl8l r5 (Codex r4 finding 2): DELETING THE ROWS WAS NEVER THE WHOLE RESET. A sweep already
    // running under the old scope re-upserts them from its own run and the reset is silently undone
    // — which r3 tried to stop with a scope-token compare-and-swap at the write, and could not,
    // because a scope corrected and then corrected BACK (89 → 101 → 89) leaves the token exactly
    // where it started while both resets really happened. `resetWmsDeltaCursors` mints a
    // monotonic generation in the same transaction, under the five-row lock already held above, and
    // the cursor write is judged against THAT: it never returns to a value an in-flight sweep can be
    // carrying, so neither reset can be written over.
    if (changed) {
      await resetWmsDeltaCursors(tx, wmsDeltaCursorKeys('mintsoft'))
    }

    return {
      before: {
        adminOrderUrlTemplate: existing.mintsoft_admin_order_url_template,
        defaultCourierServiceId: existing.mintsoft_default_courier_service_id,
        clientId: existing.mintsoft_client_id,
        channelId: existing.mintsoft_channel_id,
        warehouseId: existing.mintsoft_warehouse_id,
      },
      scopeChanged: changed,
    }
  })

  // q66in.7.2: this save logged NOTHING either, and it is the same defect class as the courier map
  // — routing configuration written with no audit entry. It is the more consequential of the two:
  // changing ClientId/ChannelId/WarehouseId redefines WHICH ORDERS the inbound delta can even see,
  // and a scope change also DISCARDS the delta cursors. `cursorsReset` is recorded because a
  // silently-restarted watermark is otherwise indistinguishable from a sweep that simply ran again.
  const dispatchDiff = diffConfigSnapshots(
    before,
    {
      // Resolved the same way getMintsoftSettings resolves the stored value, or every save that
      // leaves the template blank (meaning "use the proven default") would diff as a change from
      // the default to '' and fill the audit trail with edits nobody made.
      adminOrderUrlTemplate: template || MINTSOFT_DEFAULT_ADMIN_ORDER_URL_TEMPLATE,
      defaultCourierServiceId: courierRaw,
      clientId: clientId.value,
      channelId: channelId.value,
      warehouseId: warehouseId.value,
    },
  )
  await logActivity({
    entityType: 'SYNC',
    tag: 'sync',
    action: 'mintsoft_order_dispatch_settings_updated',
    level: scopeChanged ? 'WARNING' : 'INFO',
    description: `Updated Mintsoft order dispatch settings — ${describeConfigChange(dispatchDiff)}`
      + (scopeChanged ? ' (inbound delta scope changed; delta cursors reset)' : ''),
    metadata: configChangeMetadata(dispatchDiff, { scopeChanged, cursorsReset: scopeChanged }),
  })

  revalidatePath('/sync')
  return { success: true }
}

function getAvailableOrderLookupConnectors(pluginState: {
  woocommerce: boolean
}): ShoppingConnectorId[] {
  const connectors: ShoppingConnectorId[] = []
  if (pluginState.woocommerce) connectors.push('woocommerce')
  return connectors
}

function buildMintsoftConnectionFingerprint(input: {
  baseUrl: string
  username: string
  password: string
  orderLookupConnector: string | null | undefined
}): string {
  return buildIntegrationConnectionFingerprint({
    baseUrl: input.baseUrl.trim(),
    username: input.username.trim(),
    password: integrationConnectionFingerprintSecret(input.password.trim()),
    orderLookupConnector: input.orderLookupConnector ?? '',
  })
}

async function ensureMintsoftConnectionId(): Promise<string> {
  const inferredOrderLookupConnector = await inferShoppingOrderLookupConnector()
  const existingConnection = await db.wmsConnection.findFirst({
    where: { connector: 'mintsoft' },
    orderBy: [{ createdAt: 'asc' }],
    select: { id: true },
  })
  const connection = existingConnection ?? await db.wmsConnection.create({
    data: {
      connector: 'mintsoft',
      label: DEFAULT_MINTSOFT_CONNECTION_LABEL,
      active: true,
      orderLookupConnector: inferredOrderLookupConnector,
    },
    select: { id: true },
  })

  if (inferredOrderLookupConnector) {
    await db.wmsConnection.updateMany({
      where: {
        id: connection.id,
        orderLookupConnector: null,
      },
      data: { orderLookupConnector: inferredOrderLookupConnector },
    })
  }

  return connection.id
}

const MINTSOFT_WAREHOUSE_CACHE_TTL_MS = 5 * 60 * 1000

// This cache is process-local. In a single-instance deploy it avoids hitting
// Mintsoft on every dashboard render; in a horizontally scaled setup each app
// instance will still perform its own refresh.
let mintsoftWarehouseLookupCache:
  | {
      key: string
      fetchedAt: number
      warehouses: MintsoftExternalWarehouseOption[]
      error: string | null
    }
  | null = null

function getMintsoftWarehouseCacheKey(baseUrl: string, username: string): string {
  return `${baseUrl.trim()}::${username.trim().toLowerCase()}`
}

function invalidateMintsoftWarehouseLookupCache(): void {
  mintsoftWarehouseLookupCache = null
}

async function getMintsoftExternalWarehouses(
  baseUrl: string,
  username: string,
): Promise<{
  externalWarehouses: MintsoftExternalWarehouseOption[]
  warehouseLookupError: string | null
}> {
  const cacheKey = getMintsoftWarehouseCacheKey(baseUrl, username)
  const now = Date.now()

  if (
    mintsoftWarehouseLookupCache
    && mintsoftWarehouseLookupCache.key === cacheKey
    && now - mintsoftWarehouseLookupCache.fetchedAt < MINTSOFT_WAREHOUSE_CACHE_TTL_MS
  ) {
    return {
      externalWarehouses: mintsoftWarehouseLookupCache.warehouses,
      warehouseLookupError: mintsoftWarehouseLookupCache.error,
    }
  }

  try {
    const externalWarehouses = (await getWmsConnector('mintsoft').fetchWarehouses())
      .map((warehouse) => ({
        externalId: warehouse.externalId,
        name: warehouse.name,
      }))
      .sort((left, right) => left.name.localeCompare(right.name))

    mintsoftWarehouseLookupCache = {
      key: cacheKey,
      fetchedAt: now,
      warehouses: externalWarehouses,
      error: null,
    }

    return {
      externalWarehouses,
      warehouseLookupError: null,
    }
  } catch (error) {
    return {
      externalWarehouses: [],
      warehouseLookupError: error instanceof Error
        ? error.message
        : 'Mintsoft warehouse lookup failed.',
    }
  }
}

export async function getMintsoftDashboardData(): Promise<MintsoftDashboardData> {
  await requireMintsoftReadAccess()
  const keptBundleClaims = await listKeptBundleClaims()

  const receiptReviewWhere = {
    connector: 'mintsoft',
    processedAt: null,
    processingStatus: WMS_INBOUND_EVENT_PROCESSING_STATUS.requiresReview,
  }

  const [connection, settings, connectionTest, warehouses, bindings, recentStockSyncJobs, openDiscrepancies, bundleLinks, returnsInbox, receiptReviewEventCount, receiptReviewEvents, pluginState] = await Promise.all([
    db.wmsConnection.findFirst({
      where: { connector: 'mintsoft' },
      orderBy: [{ createdAt: 'asc' }],
      select: {
        label: true,
        baseUrl: true,
        orderLookupConnector: true,
        active: true,
        lastAuthAt: true,
        bindings: {
          select: {
            id: true,
          },
        },
      },
    }),
    getMintsoftSettings(),
    getIntegrationConnectionTestState('mintsoft'),
    db.warehouse.findMany({
      orderBy: [{ active: 'desc' }, { code: 'asc' }],
      select: {
        id: true,
        code: true,
        name: true,
        active: true,
        type: true,
        availableForSale: true,
        syncToStore: true,
      },
    }),
    db.externalWmsBinding.findMany({
      where: { connector: 'mintsoft' },
      orderBy: [{ warehouse: { code: 'asc' } }],
      select: mintsoftBindingSelect,
    }),
    db.wmsSyncJob.findMany({
      where: {
        connector: 'mintsoft',
        type: 'STOCK_SYNC',
      },
      orderBy: { startedAt: 'desc' },
      take: 10,
      select: {
        id: true,
        status: true,
        totalChecked: true,
        matched: true,
        mismatched: true,
        corrected: true,
        skipped: true,
        errors: true,
        startedAt: true,
        finishedAt: true,
        triggeredBy: true,
        warehouse: {
          select: {
            code: true,
          },
        },
      },
    }),
    db.wmsStockDiscrepancy.findMany({
      where: {
        connector: 'mintsoft',
        status: 'OPEN',
      },
      orderBy: [{ lastSeenAt: 'desc' }],
      take: 200,
      select: {
        id: true,
        sku: true,
        category: true,
        status: true,
        imsValue: true,
        wmsValue: true,
        delta: true,
        message: true,
        detectionCount: true,
        lastSeenAt: true,
        product: {
          select: {
            id: true,
            name: true,
            sku: true,
          },
        },
        warehouse: {
          select: {
            code: true,
          },
        },
      },
    }),
    db.wmsBundleLink.findMany({
      where: {
        connector: 'mintsoft',
        NOT: { externalBundleId: { startsWith: 'pending:' } },
      },
      orderBy: [{ lastSyncedAt: 'desc' }, { updatedAt: 'desc' }],
      take: 20,
      select: {
        id: true,
        externalBundleId: true,
        checksum: true,
        lastSyncedAt: true,
        product: {
          select: {
            id: true,
            sku: true,
            name: true,
          },
        },
      },
    }),
    db.wmsReturnsInbox.findMany({
      where: {
        connector: 'mintsoft',
      },
      orderBy: [{ updatedAt: 'desc' }],
      take: 20,
      select: {
        id: true,
        externalReturnId: true,
        sku: true,
        qty: true,
        reason: true,
        reference: true,
        status: true,
        receivedAt: true,
        updatedAt: true,
        order: {
          select: {
            id: true,
            orderNumber: true,
            externalOrderNumber: true,
          },
        },
        product: {
          select: {
            id: true,
          },
        },
        warehouse: {
          select: {
            code: true,
          },
        },
      },
    }),
    db.wmsInboundReceiptEvent.count({
      where: receiptReviewWhere,
    }),
    db.wmsInboundReceiptEvent.findMany({
      where: receiptReviewWhere,
      orderBy: [{ receivedAt: 'desc' }],
      take: 20,
      select: {
        id: true,
        externalEventId: true,
        externalAsnId: true,
        receivedAt: true,
        lastError: true,
        reviewDetails: true,
      },
    }),
    getIntegrationPluginState(),
  ])
  const adjustmentReasons = await db.adjustmentReason.findMany({
    where: { active: true },
    orderBy: [{ sortOrder: 'asc' }, { name: 'asc' }],
    select: { id: true, name: true, accountCode: true },
  })
  const openDiscrepancyCount = await db.wmsStockDiscrepancy.count({ where: { connector: 'mintsoft', status: 'OPEN' } })
  const availableOrderLookupConnectors = getAvailableOrderLookupConnectors(pluginState)
  const returnConditionCheckEnabled = await readReturnConditionCheckEnabled(db)
  // Ready means the SAME thing the confirm action requires: a finished dry run for this binding's
  // CURRENT pairing, started after it was last re-pointed.
  const alignmentDryRunReadyBindingIds = new Set<string>()
  for (const binding of bindings) {
    if (binding.stockSyncMode !== 'ALIGN_TO_WMS' || binding.alignmentConfirmedAt) continue
    const evidence = await db.wmsSyncJob.findFirst({
      ...alignmentDryRunEvidenceQuery({
        connector: 'mintsoft',
        warehouseId: binding.warehouseId,
        externalWarehouseId: binding.externalWarehouseId,
        connectionId: binding.connectionId,
        pairingChangedAt: binding.pairingChangedAt,
        discrepancyThresholds: binding.discrepancyThresholds,
      }),
      select: { id: true },
    })
    if (evidence) alignmentDryRunReadyBindingIds.add(binding.id)
  }

  const lastStockSyncAt = bindings
    .map((binding) => binding.lastStockSyncAt)
    .filter((value): value is Date => value instanceof Date)
    .sort((left, right) => right.getTime() - left.getTime())[0] ?? null

  const mappedConnection = mapMintsoftConnection(connection, settings, connectionTest)
  const sanitizedConnection = {
    ...mappedConnection,
    orderLookupConnector: availableOrderLookupConnectors.includes(mappedConnection.orderLookupConnector as ShoppingConnectorId)
      ? mappedConnection.orderLookupConnector
      : '',
  }

  let externalWarehouses: MintsoftExternalWarehouseOption[] = []
  let warehouseLookupError: string | null = null
  // WAREHOUSE DISCOVERY IS GATED ON THE ONE VERDICT TOO (PR #680 (WMS connector removal) round 14, Codex HIGH 2).
  //
  // This gate was the same expression the deleted `configured` field was, and it drifted the same
  // way: with a malformed stored base URL it said "go", and discovery then built a request from a
  // URL nothing can send to. It now asks the boundary — the SAME function
  // (`MintsoftConnector.isConfigured()` → `isMintsoftConfigured()`) whose answer the envelope
  // carries, called through the registry's containment so an unanswerable predicate cannot reject
  // this read. Not a second computation of the fact: the same one.
  if (await isWmsConnectorConfigured('mintsoft')) {
    const warehouseLookup = await getMintsoftExternalWarehouses(
      connection?.baseUrl ?? '',
      settings.mintsoft_username,
    )
    externalWarehouses = warehouseLookup.externalWarehouses
    warehouseLookupError = warehouseLookup.warehouseLookupError
  }

  return {
    connection: sanitizedConnection,
    status: {
      active: connection?.active ?? true,
      bindingCount: connection?.bindings.length ?? 0,
      lastAuthAt: connection?.lastAuthAt?.toISOString() ?? null,
      lastStockSyncAt: lastStockSyncAt?.toISOString() ?? null,
    },
    bindings: bindings.map((binding) => mapMintsoftBinding(binding, {
      alignmentDryRunReady: alignmentDryRunReadyBindingIds.has(binding.id),
    })),
    warehouses,
    externalWarehouses,
    warehouseLookupError,
    recentStockSyncJobs: recentStockSyncJobs.map(mapMintsoftSyncJob),
    openDiscrepancies: openDiscrepancies.map(mapMintsoftDiscrepancy),
    openDiscrepancyCount,
    bundleLinks: bundleLinks.map((link) => ({
      id: link.id,
      productId: link.product.id,
      sku: link.product.sku,
      name: link.product.name,
      externalBundleId: link.externalBundleId,
      checksum: link.checksum,
      lastSyncedAt: link.lastSyncedAt?.toISOString() ?? null,
    })),
    keptBundleClaims,
    returnsInbox: returnsInbox.map(mapMintsoftReturnsInboxRow),
    receiptReviewEvents: receiptReviewEvents.map(mapMintsoftReceiptReviewEvent),
    receiptReviewEventCount,
    availableOrderLookupConnectors,
    orderLookupConnectorRequired: availableOrderLookupConnectors.length > 1,
    adjustmentReasons: adjustmentReasons.map((reason) => ({
      id: reason.id,
      name: reason.name,
      hasAccountCode: Boolean(reason.accountCode),
    })),
    returnConditionCheckEnabled,
    // Only with the switch on (the restock dialog shows the route only then), over the bindings already read, the context read once; a
    // failing read degrades to UNKNOWN for every warehouse rather than breaking the dashboard.
    writeOffRouteByWarehouseCode: returnConditionCheckEnabled
      ? await writeOffRoutesByWarehouseCode(db, bindings, enabledWmsConnectorIds(pluginState))
      : {},
    returnsOnlyWarehouseCodes: await loadReturnsOnlyWarehouseCodes(),
  }
}

/** The codes of the returns-only warehouses, by the same domain helper the restock server check uses (every connector's bindings, not only Mintsoft's). */
async function loadReturnsOnlyWarehouseCodes(): Promise<string[]> {
  const returning = await db.externalWmsBinding.findMany({ where: { active: true, returnsWarehouseId: { not: null } }, select: { returnsWarehouseId: true } })
  const ids = await returnsOnlyWarehouseIds(db, returning.map((binding) => binding.returnsWarehouseId))
  if (ids.size === 0) return []
  return (await db.warehouse.findMany({ where: { id: { in: [...ids] } }, select: { code: true } })).map((warehouse) => warehouse.code)
}

export async function getMintsoftOnboardingConnectionData(): Promise<MintsoftOnboardingConnectionData> {
  await requireMintsoftReadAccess()

  const [connection, settings, connectionTest] = await Promise.all([
    db.wmsConnection.findFirst({
      where: { connector: 'mintsoft' },
      orderBy: [{ createdAt: 'asc' }],
      select: {
        label: true,
        baseUrl: true,
        orderLookupConnector: true,
        active: true,
        lastAuthAt: true,
        bindings: {
          where: { active: true },
          select: { id: true },
        },
      },
    }),
    getMintsoftSettings(),
    getIntegrationConnectionTestState('mintsoft'),
  ])

  const lastStockSyncAt = await db.wmsSyncJob.findFirst({
    where: {
      connector: 'mintsoft',
      finishedAt: { not: null },
      warehouseId: { not: null },
    },
    orderBy: [{ finishedAt: 'desc' }],
    select: { finishedAt: true },
  })

  return {
    connection: mapMintsoftConnection(connection, settings, connectionTest),
    // No `configured` here either: the wizard's tick, its Continue gate and the form's "Connected"
    // banner all read the envelope's one verdict (see MintsoftConnectionStatus).
    status: {
      active: connection?.active ?? true,
      bindingCount: connection?.bindings.length ?? 0,
      lastAuthAt: connection?.lastAuthAt?.toISOString() ?? null,
      lastStockSyncAt: lastStockSyncAt?.finishedAt?.toISOString() ?? null,
    },
  }
}

/** The marks as the PO/transfer screens show them. A failed read shows none: the marks only ever lift a refusal, so none is the safe view. */
async function readMintsoftForeignAsnMarkViews(sourceType: ForeignAsnSourceType, sourceId: string) {
  try {
    const rows = await listForeignAsnMarks(db, 'mintsoft', sourceType, sourceId)
    return rows.map((row) => ({ id: row.id, externalAsnId: row.externalAsnId, reason: row.reason, createdAt: row.createdAt.toISOString() }))
  } catch (error) {
    console.error('Could not read the warehouse-made ASN marks.', error)
    return []
  }
}

/** A claim young enough that its create is taken to be still running (the creators refuse it on the same figure). */
function isRunningAsnClaim(asn: { closedAt: Date | null; status: string; updatedAt: Date }): boolean {
  return asn.closedAt == null && asn.status === 'CREATE_IN_FLIGHT'
    && asn.updatedAt.getTime() > Date.now() - ASN_CREATE_IN_FLIGHT_GRACE_MS
}

/** An open ASN the warehouse has confirmed. A stale claim is NOT one: Create must stay offered, because only the create recovers it. */
function isMappedOpenAsn(asn: { closedAt: Date | null; status: string }): boolean {
  return asn.closedAt == null && asn.status !== 'CREATE_PENDING' && asn.status !== 'CREATE_IN_FLIGHT'
}

const ASN_CLAIM_RETRY_HINT = 'If it does not finish, you can use Create ASN again after five minutes.'

export async function getMintsoftPurchaseOrderAsnState(
  poId: string,
): Promise<MintsoftPurchaseOrderAsnState> {
  const session = await requireMintsoftReadAccess()
  const [pluginEnabled, po, existingAsns] = await Promise.all([
    isIntegrationPluginEnabled('mintsoft'),
    db.purchaseOrder.findUnique({
      where: { id: poId },
      select: {
        id: true,
        type: true,
        status: true,
        destinationWarehouseId: true,
        destinationWarehouse: {
          select: {
            code: true,
          },
        },
        lines: {
          select: {
            id: true,
            qty: true,
            qtyReceived: true,
            qtyReopened: true,
            qtyReplaced: true,
            qtyClosedShort: true,
            qtyClosedBilled: true,
            product: {
              select: {
                wmsProductLinks: {
                  where: { connector: 'mintsoft' },
                  select: { id: true },
                  take: 1,
                },
              },
            },
          },
        },
      },
    }),
    db.wmsAsnMap.findMany({
      where: {
        connector: 'mintsoft',
        sourceType: 'PURCHASE_ORDER',
        sourceId: poId,
      },
      orderBy: [{ createdAt: 'desc' }],
      select: {
        id: true,
        externalAsnId: true,
        status: true,
        createdAt: true,
        lastCallbackAt: true,
        closedAt: true,
        remoteCreateAttemptedAt: true,
        updatedAt: true,
        lines: {
          select: {
            expectedQty: true,
            qtyAccountedViaReceipt: true,
          },
        },
      },
    }),
  ])

  const canManage = hasPermission(session.user.role, 'purchasing.receive')

  if (!po) {
    return {
      pluginEnabled,
      canCreate: false,
      canManage,
      blockedReason: 'Purchase order not found.',
      destinationWarehouseCode: null,
      bindingExternalWarehouseId: null,
      existingAsns: [],
    }
  }

  const binding = po.destinationWarehouseId
    ? await db.externalWmsBinding.findFirst({
        where: {
          connector: 'mintsoft',
          warehouseId: po.destinationWarehouseId,
          active: true,
          connection: {
            active: true,
          },
        },
        select: {
          externalWarehouseId: true,
        },
      })
    : null

  // The same reading the create sizes the ASN from: units the stock sync already booked in are not outstanding.
  const outstandingByLineId = await loadPurchaseOrderLineOutstandingQty(
    db,
    po.lines.map((line) => ({ id: line.id, qty: line.qty, qtyReopened: line.qtyReopened, qtyReplaced: line.qtyReplaced, qtyClosedShort: line.qtyClosedShort, qtyClosedBilled: line.qtyClosedBilled, qtyReceived: line.qtyReceived, poStatus: po.status })),
  )
  const outstandingLines = po.lines.filter((line) => hasPoOrdinaryOutstandingQty(requirePoLineOutstandingQty(outstandingByLineId, line.id)))
  const unmappedOutstandingCount = outstandingLines.filter((line) => line.product.wmsProductLinks.length === 0).length

  let blockedReason: string | null = null
  if (!pluginEnabled) {
    blockedReason = 'Mintsoft is disabled.'
  } else if (!canManage) {
    blockedReason = 'You do not have permission to create Mintsoft ASNs.'
  } else if (mintsoftAsnCreateShadowNotice()) {
    blockedReason = mintsoftAsnCreateShadowNotice()
  } else if (po.type !== 'GOODS') {
    blockedReason = 'Mintsoft ASNs are only available for goods purchase orders.'
  } else if (!po.destinationWarehouseId) {
    blockedReason = 'Choose a destination warehouse before creating a Mintsoft ASN.'
  } else if (!binding) {
    blockedReason = 'Bind the destination warehouse to Mintsoft before creating an ASN.'
  } else if (!['PO_SENT', 'SHIPPED', 'PARTIALLY_RECEIVED'].includes(po.status)) {
    blockedReason = 'Mintsoft ASNs can be created once the PO has been sent and still has outstanding goods.'
  } else if (outstandingLines.length === 0) {
    blockedReason = 'This purchase order has no outstanding quantity left to place on an ASN.'
  } else if (unmappedOutstandingCount > 0) {
    blockedReason = unmappedOutstandingCount === 1
      ? 'One outstanding line is not linked to a Mintsoft product yet.'
      : `${unmappedOutstandingCount} outstanding lines are not linked to Mintsoft products yet.`
  } else if (existingAsns.some(isRunningAsnClaim)) {
    blockedReason = `Mintsoft ASN creation is already in progress for this purchase order. ${ASN_CLAIM_RETRY_HINT}`
  } else if (existingAsns.some(isMappedOpenAsn)) {
    blockedReason = 'This purchase order already has an open Mintsoft ASN.'
  }

  return {
    pluginEnabled,
    canCreate: blockedReason == null,
    canManage,
    blockedReason,
    destinationWarehouseCode: po.destinationWarehouse?.code ?? null,
    bindingExternalWarehouseId: binding?.externalWarehouseId ?? null,
    existingAsns: existingAsns.map((asn) => ({
      ...mapMintsoftPurchaseOrderAsnRow(asn),
      // Offered only where the create cannot reconcile the reservation; the action re-decides all of it.
      canRetireReservation: canManage && !(pluginEnabled && binding) && isStuckAsnReservation(asn),
    })),
    foreignAsnMarks: await readMintsoftForeignAsnMarkViews('PURCHASE_ORDER', poId),
  }
}

export async function getMintsoftTransferAsnStates(
  transferIds: string[],
): Promise<Record<string, MintsoftTransferAsnState>> {
  const session = await requireMintsoftReadAccess()
  const normalizedIds = Array.from(new Set(transferIds.map((id) => id.trim()).filter(Boolean)))
  if (normalizedIds.length === 0) return {}

  const [pluginEnabled, transfers, existingAsns] = await Promise.all([
    isIntegrationPluginEnabled('mintsoft'),
    db.stockTransfer.findMany({
      where: { id: { in: normalizedIds } },
      select: {
        id: true,
        status: true,
        toWarehouseId: true,
        toWarehouse: {
          select: {
            code: true,
          },
        },
        lines: {
          select: {
            id: true,
            productId: true,
            qty: true,
            qtyReceived: true,
          },
        },
      },
    }),
    db.wmsAsnMap.findMany({
      where: {
        connector: 'mintsoft',
        sourceType: 'STOCK_TRANSFER',
        sourceId: { in: normalizedIds },
      },
      orderBy: [{ createdAt: 'desc' }],
      select: {
        sourceId: true,
        id: true,
        externalAsnId: true,
        status: true,
        createdAt: true,
        lastCallbackAt: true,
        closedAt: true,
        remoteCreateAttemptedAt: true,
        updatedAt: true,
        lines: {
          select: {
            expectedQty: true,
            qtyAccountedViaReceipt: true,
          },
        },
      },
    }),
  ])

  const canManage = session?.user ? hasPermission(session.user.role, 'stock_control.transfer') : false
  const transfersById = new Map(transfers.map((transfer) => [transfer.id, transfer]))
  // o3d-zzgp: "outstanding" is `qty − LANDED`, and landed counts the WMS stock-sync
  // alignment credit as well as `qtyReceived`. This gate used `qty − qtyReceived`, so
  // a transfer the alignment had already brought in still offered "create an ASN".
  const outstandingByTransferLineId = await loadTransferLineOutstandingQty(
    db,
    transfers.flatMap((transfer) => transfer.lines),
  )
  const productIds = Array.from(new Set(
    transfers.flatMap((transfer) => transfer.lines.map((line) => line.productId)),
  ))
  const [bindings, products] = await Promise.all([
    db.externalWmsBinding.findMany({
      where: {
        connector: 'mintsoft',
        warehouseId: { in: Array.from(new Set(transfers.map((transfer) => transfer.toWarehouseId))) },
        active: true,
        connection: {
          active: true,
        },
      },
      select: {
        warehouseId: true,
        externalWarehouseId: true,
      },
    }),
    productIds.length === 0
      ? Promise.resolve([])
      : db.product.findMany({
          where: { id: { in: productIds } },
          select: {
            id: true,
            wmsProductLinks: {
              where: { connector: 'mintsoft' },
              select: { id: true },
              take: 1,
            },
          },
        }),
  ])

  const foreignMarksByTransferId = new Map(await Promise.all(
    transfers.map(async (transfer) => [transfer.id, await readMintsoftForeignAsnMarkViews('STOCK_TRANSFER', transfer.id)] as const),
  ))
  const bindingByWarehouseId = new Map(bindings.map((binding) => [binding.warehouseId, binding]))
  const hasMintsoftProductLink = new Map(products.map((product) => [product.id, product.wmsProductLinks.length > 0]))
  const existingAsnsByTransferId = new Map<string, typeof existingAsns>()
  for (const asn of existingAsns) {
    const rows = existingAsnsByTransferId.get(asn.sourceId) ?? []
    rows.push(asn)
    existingAsnsByTransferId.set(asn.sourceId, rows)
  }

  return Object.fromEntries(normalizedIds.map((transferId) => {
    const transfer = transfersById.get(transferId)
    if (!transfer) {
      return [transferId, {
        pluginEnabled,
        canCreate: false,
        canManage,
        blockedReason: 'Transfer not found.',
        destinationWarehouseCode: null,
        bindingExternalWarehouseId: null,
        existingAsns: [],
      } satisfies MintsoftTransferAsnState]
    }

    const binding = bindingByWarehouseId.get(transfer.toWarehouseId) ?? null
    const outstandingLines = transfer.lines.filter(
      (line) => hasOutstandingQty(requireOutstandingQty(outstandingByTransferLineId, line.id)),
    )
    const unmappedOutstandingCount = outstandingLines.filter((line) => !hasMintsoftProductLink.get(line.productId)).length
    const mappedAsns = (existingAsnsByTransferId.get(transfer.id) ?? []).map(mapMintsoftPurchaseOrderAsnRow)

    let blockedReason: string | null = null
    if (!pluginEnabled) {
      blockedReason = 'Mintsoft is disabled.'
    } else if (!canManage) {
      blockedReason = 'You do not have permission to create Mintsoft ASNs for transfers.'
    } else if (mintsoftAsnCreateShadowNotice()) {
      blockedReason = mintsoftAsnCreateShadowNotice()
    } else if (!binding) {
      blockedReason = 'Bind the destination warehouse to Mintsoft before creating an ASN.'
    } else if (transfer.status !== 'IN_TRANSIT') {
      blockedReason = 'Mintsoft ASNs can be created once the transfer is in transit and still has outstanding quantity.'
    } else if (outstandingLines.length === 0) {
      blockedReason = 'This transfer has no outstanding quantity left to place on an ASN.'
    } else if (unmappedOutstandingCount > 0) {
      blockedReason = unmappedOutstandingCount === 1
        ? 'One outstanding line is not linked to a Mintsoft product yet.'
        : `${unmappedOutstandingCount} outstanding lines are not linked to Mintsoft products yet.`
    } else if ((existingAsnsByTransferId.get(transfer.id) ?? []).some(isRunningAsnClaim)) {
      blockedReason = `Mintsoft ASN creation is already in progress for this transfer. ${ASN_CLAIM_RETRY_HINT}`
    } else if ((existingAsnsByTransferId.get(transfer.id) ?? []).some(isMappedOpenAsn)) {
      blockedReason = 'This transfer already has an open Mintsoft ASN.'
    }

    return [transferId, {
      pluginEnabled,
      canCreate: blockedReason == null,
      canManage,
      blockedReason,
      destinationWarehouseCode: transfer.toWarehouse.code,
      bindingExternalWarehouseId: binding?.externalWarehouseId ?? null,
      // Retiring is offered only while the dispatch can still be cancelled and the create cannot reconcile the reservation; the
      // action re-decides all of it.
      existingAsns: (existingAsnsByTransferId.get(transfer.id) ?? []).map((asn, index) => (
        canManage && transfer.status === 'IN_TRANSIT' && !(pluginEnabled && binding) && isStuckAsnReservation(asn)
          ? { ...mappedAsns[index]!, canRetireReservation: true, canConfirmRetirement: session?.user?.role === 'ADMIN' }
          : mappedAsns[index]!
      )),
      foreignAsnMarks: foreignMarksByTransferId.get(transfer.id) ?? [],
    } satisfies MintsoftTransferAsnState]
  }))
}

export async function saveMintsoftConnectionSettings(
  input: unknown,
): Promise<{ success: boolean; error?: string; message?: string }> {
  // Fresh auth is limited to connection-secret writes; reversible sync triggers
  // and review flows remain protected by their normal permission gates.
  // audit-ohou: return the structured fresh-auth failure for client step-up.
  try {
    await requireFreshMintsoftWriteAccess()
  } catch (e) {
    const freshAuthFailure = freshAuthFailureResult(e)
    if (freshAuthFailure) return freshAuthFailure
    throw e
  }

  const parsedInput = MintsoftConnectionInputSchema.safeParse(input)
  if (!parsedInput.success) {
    return { success: false, error: getValidationErrorMessage(parsedInput.error) }
  }
  const data = parsedInput.data

  // NOTE: settings are deliberately NOT read here. Every value the form
  // "preserves" — the omitted mode, a blank (unchanged) key/password — must be
  // resolved from a snapshot taken INSIDE the auth lease. Reading them out here
  // meant a save queued behind a concurrent fixed-key transition would resolve
  // against the pre-transition state, then acquire the lease and act on it:
  // call /api/Auth, invalidate the key the other request had just verified, and
  // commit credentials mode over it. The onboarding form omits authMode, so
  // this was reachable without anyone doing anything unusual.
  const pluginState = await getIntegrationPluginState()
  const baseUrlValidation = validateMintsoftBaseUrl(data.baseUrl)
  const baseUrl = baseUrlValidation.ok ? baseUrlValidation.normalizedUrl : null
  const availableOrderLookupConnectors = getAvailableOrderLookupConnectors(pluginState)
  const requestedOrderLookupConnector = data.orderLookupConnector.trim() as MintsoftOrderLookupConnector | undefined
  const orderLookupConnector = requestedOrderLookupConnector
    || (availableOrderLookupConnectors.length === 1 ? availableOrderLookupConnectors[0] : '')

  if (!baseUrl) {
    return { success: false, error: baseUrlValidation.ok ? 'Enter a valid Mintsoft base URL.' : baseUrlValidation.error }
  }

  if (orderLookupConnector && !availableOrderLookupConnectors.includes(orderLookupConnector)) {
    return { success: false, error: 'Choose an enabled shopping connector for order lookup.' }
  }

  if ((data.active ?? true) && availableOrderLookupConnectors.length > 1 && !orderLookupConnector) {
    return { success: false, error: 'Choose the shopping connector Mintsoft order numbers belong to before activating the connection.' }
  }

  // Assigned inside the lease, where the connection row is written in the same
  // transaction as the auth settings (o3d-092 Codex round 3).
  let connectionId = ''
  let testFingerprint = ''
  // q66in.7.2: the config-change diff. Both halves are assembled INSIDE the lease, against the same
  // snapshot everything else resolves from — the whole point of the lease is that no state read
  // outside it can be trusted, and an audit entry that names the wrong prior mode is worse than none.
  let connectionAudit: ReturnType<typeof diffConfigSnapshots> | null = null
  try {
    // Under the auth lease (o3d-8u7). Entering it waits for any in-flight
    // /api/Auth call to drain, and holding it blocks a new one from starting —
    // so the fixed key we verify here cannot be invalidated by a login that was
    // already airborne. Everything that depends on the CURRENT stored state —
    // resolving the omitted mode, the retained secrets, and validating them —
    // happens inside, against a snapshot taken under the lease.
    connectionId = await withMintsoftAuthModeTransition(async ({ assertHeld }) => {
      const settings = await getMintsoftSettings()
      const authMode = resolveConnectionAuthMode(data.authMode, settings)
      const previousAuthMode = settings.mintsoft_auth_mode
      // Blank keeps the stored value — the form sends '' for an untouched
      // masked field.
      const staticApiKey = data.staticApiKey.trim() || settings.mintsoft_static_api_key
      const username = data.username.trim() || settings.mintsoft_username
      const password = data.password.trim() || settings.mintsoft_password
      const webhookSecret = data.webhookSecret.trim() || settings.mintsoft_webhook_secret

      // In fixed-key mode the username/password are not used at all, so
      // requiring them would force the operator to keep dead credentials on
      // file — and would imply they are still load-bearing when the whole point
      // is that we never log in.
      if (authMode === 'api_key') {
        if (!staticApiKey) throw new MintsoftConnectionInputError('A Mintsoft API key is required when authentication is set to "Fixed API key".')
      } else {
        if (!username) throw new MintsoftConnectionInputError('Mintsoft username is required.')
        if (!password) throw new MintsoftConnectionInputError('Mintsoft password is required.')
      }

      testFingerprint = buildMintsoftConnectionFingerprint({ baseUrl, username, password, orderLookupConnector })

      await assertHeld()
      // The credentials test works BY LOGGING IN, which mints a new tenant key.
      // Running it to "test" a fixed-key connection would invalidate the very
      // key being tested (and the other integrations sharing it), so fixed-key
      // mode gets a read-only authenticated probe instead (o3d-092).
      if (authMode === 'api_key') {
        await testMintsoftFixedApiKey(baseUrl, staticApiKey)
      } else {
        await testMintsoftConnectionSettings(baseUrl, username, password)
      }

      // Fence again — the test may have taken a while — then commit the auth
      // settings AND the connection row in one transaction.
      await assertHeld()
      const connection = {
        label: data.label?.trim() || DEFAULT_MINTSOFT_CONNECTION_LABEL,
        baseUrl,
        orderLookupConnector: orderLookupConnector || null,
        active: data.active ?? true,
      }
      // q66in.7.2: which SECRET SLOTS this save rewrites. The values never appear anywhere in the
      // audit trail — a blank field means "keep the stored value", so a NON-blank one is exactly
      // the auditable event: somebody rotated that credential, at this time, as this user.
      const secretsRotated = [
        data.staticApiKey.trim() ? 'staticApiKey' : null,
        data.username.trim() ? 'username' : null,
        data.password.trim() ? 'password' : null,
        data.webhookSecret.trim() ? 'webhookSecret' : null,
      ].filter((slot): slot is string => slot !== null)

      const persisted = await persistMintsoftConnectionAuth({
        authMode, staticApiKey, username, password, webhookSecret,
        connection,
      })

      connectionAudit = diffConfigSnapshots(
        persisted.before === null
          ? null
          : {
              ...persisted.before,
              authMode: previousAuthMode,
              // Presence, never the value. These keys are also deliberately named so they do not
              // trip the credential mask in scrubWmsMutationPayload — a `[masked]` boolean would
              // lose the one bit of information they carry.
              fixedKeyConfigured: Boolean(settings.mintsoft_static_api_key),
              credentialsConfigured: Boolean(settings.mintsoft_username && settings.mintsoft_password),
              webhookSigningConfigured: Boolean(settings.mintsoft_webhook_secret),
              secretsRotated: [],
            },
        {
          ...connection,
          authMode,
          fixedKeyConfigured: Boolean(staticApiKey),
          credentialsConfigured: Boolean(username && password),
          webhookSigningConfigured: Boolean(webhookSecret),
          secretsRotated,
        },
      )
      return persisted.connectionId
    })
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Mintsoft connection test failed.'
    // A bad input or a misconfigured mode is not a failed CONNECTION TEST —
    // recording it as one would poison the fingerprint gate and make the
    // connector look unreachable when nothing was ever attempted.
    if (error instanceof MintsoftConnectionInputError || error instanceof MintsoftAuthModeError) {
      return { success: false, error: message }
    }
    await recordIntegrationConnectionTest('mintsoft', {
      success: false,
      fingerprint: testFingerprint,
      message,
    })
    return { success: false, error: message }
  }

  // The connection row was written inside the lease, in the same transaction
  // as the auth settings (see persistMintsoftConnectionAuth). Nothing to do
  // here but invalidate the caches.
  invalidateMintsoftWarehouseLookupCache()

  // q66in.7.2: was AFTER-VALUES ONLY — base URL, lookup connector, active. It never said what any
  // of them had been, so "who turned the connection off / repointed it / rotated the key, and from
  // what" was unanswerable from the log.
  const connectionDiff = connectionAudit as ReturnType<typeof diffConfigSnapshots> | null
  await logActivity({
    entityType: 'SYNC',
    entityId: connectionId,
    tag: 'sync',
    action: 'mintsoft_connection_updated',
    description: connectionDiff
      ? `Updated Mintsoft connection settings — ${describeConfigChange(connectionDiff)}`
      : 'Updated Mintsoft connection settings',
    metadata: connectionDiff
      ? configChangeMetadata(connectionDiff)
      : {
          baseUrl,
          orderLookupConnector: orderLookupConnector || null,
          active: data.active ?? true,
        },
  })
  await recordIntegrationConnectionTest('mintsoft', {
    success: true,
    fingerprint: testFingerprint,
    message: 'Connection verified with Mintsoft.',
  })

  revalidatePath('/settings/system')
  revalidatePath('/sync')
  return { success: true, message: 'Connection verified with Mintsoft.' }
}

export async function testMintsoftConnection(input: unknown): Promise<{ success: boolean; error?: string; message?: string }> {
  await requireFreshMintsoftWriteAccess()

  const parsedInput = MintsoftConnectionInputSchema.safeParse(input)
  if (!parsedInput.success) {
    return { success: false, error: getValidationErrorMessage(parsedInput.error) }
  }
  const data = parsedInput.data
  const [existingSettings, pluginState] = await Promise.all([
    getMintsoftSettings(),
    getIntegrationPluginState(),
  ])
  const baseUrlValidation = validateMintsoftBaseUrl(data.baseUrl)
  const baseUrl = baseUrlValidation.ok ? baseUrlValidation.normalizedUrl : null
  // Same mode resolution as the save action. Without this, clicking "Test
  // Connection" on a fixed-key connection would post to /api/Auth and
  // regenerate the tenant key — testing the connection by breaking it, and
  // breaking the other two integrations with it.
  let authMode: MintsoftAuthMode
  try {
    authMode = resolveConnectionAuthMode(data.authMode, existingSettings)
  } catch (e) {
    // A malformed or env-pinned mode is a blocking configuration error. Return
    // it rather than throwing, and — critically — return BEFORE anything can
    // reach /api/Auth.
    if (e instanceof MintsoftAuthModeError) return { success: false, error: e.message }
    throw e
  }
  const staticApiKey = data.staticApiKey.trim() || existingSettings.mintsoft_static_api_key
  const username = data.username.trim() || existingSettings.mintsoft_username
  const password = data.password.trim() || existingSettings.mintsoft_password
  const availableOrderLookupConnectors = getAvailableOrderLookupConnectors(pluginState)
  const requestedOrderLookupConnector = data.orderLookupConnector.trim() as MintsoftOrderLookupConnector | undefined
  const orderLookupConnector = requestedOrderLookupConnector
    || (availableOrderLookupConnectors.length === 1 ? availableOrderLookupConnectors[0] : '')

  if (!baseUrl) {
    return { success: false, error: baseUrlValidation.ok ? 'Enter a valid Mintsoft base URL.' : baseUrlValidation.error }
  }
  if (authMode === 'api_key') {
    if (!staticApiKey) return { success: false, error: 'A Mintsoft API key is required when authentication is set to "Fixed API key".' }
  } else {
    if (!username) return { success: false, error: 'Mintsoft username is required.' }
    if (!password) return { success: false, error: 'Mintsoft password is required.' }
  }
  if (orderLookupConnector && !availableOrderLookupConnectors.includes(orderLookupConnector)) {
    return { success: false, error: 'Choose an enabled shopping connector for order lookup.' }
  }

  const fingerprint = buildMintsoftConnectionFingerprint({
    baseUrl,
    username,
    password,
    orderLookupConnector,
  })
  try {
    await withMintsoftAuthModeTransition(async ({ assertHeld }) => {
      // Re-read the PERSISTED mode inside the lease and refuse a submitted one
      // that differs. A standalone test never COMMITS a mode, so honouring a
      // different one would call /api/Auth — invalidating the active fixed key
      // — while the runtime stays in api_key mode holding a key that is now
      // dead. A stale browser tab is enough to trigger that; it needs no
      // malice. Mode changes go through the save path, which tests and commits
      // atomically.
      const persistedMode = resolveMintsoftAuthMode((await getMintsoftSettings()).mintsoft_auth_mode)
      if (data.authMode && data.authMode !== persistedMode) {
        throw new MintsoftAuthModeError(
          `This connection is configured for ${persistedMode === 'api_key' ? '"Fixed API key"' : 'username/password'} `
          + 'authentication. Save the connection to change that — a test cannot, and testing under the '
          + 'other mode would regenerate the tenant API key.',
        )
      }
      // Fence immediately before the irreversible act: if the lease lapsed, a
      // mode transition may already be running.
      await assertHeld()
      if (persistedMode === 'api_key') {
        await testMintsoftFixedApiKey(baseUrl, staticApiKey)
      } else {
        await testMintsoftConnectionSettings(baseUrl, username, password)
      }
    })
    await recordIntegrationConnectionTest('mintsoft', {
      success: true,
      fingerprint,
      message: 'Connection verified with Mintsoft.',
    })
    revalidatePath('/sync')
    return { success: true, message: 'Connection verified with Mintsoft.' }
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Mintsoft connection test failed.'
    await recordIntegrationConnectionTest('mintsoft', {
      success: false,
      fingerprint,
      message,
    })
    return { success: false, error: message }
  }
}

/**
 * q66in.7.2: the audited surface of a warehouse binding — every field an operator can move, and
 * nothing else. Written once so the BEFORE (a Prisma row) and the AFTER (the update payload) are
 * projected through the SAME function: a field added to one and not the other would otherwise show
 * up in every diff as a spurious change, which is how audit trails become noise nobody reads.
 */
type MintsoftAuditedBinding = {
  externalWarehouseId: string
  active: boolean
  stockSyncMode: WmsStockSyncMode
  stockMasterSystem: WmsStockMasterSystem
  bundleSyncDirection: unknown
  returnsMode: unknown
  syncFrequencyMinutes: number
  discrepancyThresholds: unknown
  reportRecipients: string[]
  alignDownReasonId: string | null
  returnsWarehouseId: string | null
}

function auditedBindingSnapshot(binding: MintsoftAuditedBinding | null): ConfigSnapshot | null {
  if (!binding) return null
  return {
    externalWarehouseId: binding.externalWarehouseId,
    active: binding.active,
    stockSyncMode: binding.stockSyncMode,
    stockMasterSystem: binding.stockMasterSystem,
    bundleSyncDirection: binding.bundleSyncDirection,
    returnsMode: binding.returnsMode,
    syncFrequencyMinutes: binding.syncFrequencyMinutes,
    // Prisma.JsonNull is a sentinel object, not JSON null; normalise it so "cleared the thresholds"
    // diffs as a value change rather than as an opaque object nobody can read.
    discrepancyThresholds: binding.discrepancyThresholds === Prisma.JsonNull ? null : binding.discrepancyThresholds ?? null,
    reportRecipients: [...binding.reportRecipients].sort(),
    alignDownReasonId: binding.alignDownReasonId,
    returnsWarehouseId: binding.returnsWarehouseId,
  }
}

/**
 * Taken before an active binding is written. A scanner stock change holds its warehouse FOR SHARE while it books, and the foreign
 * key of a binding does not conflict with that: with this lock the save waits for the booking, or the booking sees the binding.
 */
async function lockBoundWarehousesTx(tx: Prisma.TransactionClient, warehouseIds: readonly (string | null)[]): Promise<void> {
  for (const id of [...new Set(warehouseIds.filter((value): value is string => Boolean(value)))].sort()) {
    await tx.$queryRaw`SELECT id FROM warehouses WHERE id = ${id} FOR NO KEY UPDATE`
  }
}

export async function saveMintsoftBinding(
  input: unknown,
): Promise<{ success: boolean; error?: string }> {
  await requireMintsoftWriteAccess()

  const parsedInput = MintsoftBindingInputSchema.safeParse(input)
  if (!parsedInput.success) {
    return { success: false, error: getValidationErrorMessage(parsedInput.error) }
  }
  const data = parsedInput.data

  if (data.returnsMode === 'WEBHOOK') {
    return { success: false, error: 'Webhook returns mode is not available yet. Use Poll for now.' }
  }

  // Switch return_condition_check_enabled: a quarantine warehouse is kept in IMS only, so nothing in it is reported to a WMS as sellable.
  if (await readReturnConditionCheckEnabled(db)) {
    const target = await db.warehouse.findUnique({ where: { id: data.warehouseId }, select: { type: true } })
    if (isQuarantineWarehouseType(target?.type)) return { success: false, error: QUARANTINE_WMS_BINDING_REFUSAL }
  }

  const nextStockSyncMode: WmsStockSyncMode = data.stockSyncMode ?? 'NOTIFICATION_ONLY'
  const nextStockMasterSystem: WmsStockMasterSystem = nextStockSyncMode === 'ALIGN_TO_WMS' ? 'WMS' : 'IMS'

  if (data.stockMasterSystem && data.stockMasterSystem !== nextStockMasterSystem) {
    return {
      success: false,
      error: nextStockMasterSystem === 'WMS'
        ? 'Align To WMS bindings require WMS to be the stock master.'
        : 'Notification-only and disabled bindings require IMS to remain the stock master.',
    }
  }

  // 6oyu.1: the align-down reason must be an active reason WITH a GL account —
  // align-down books a write-off, and without an account code the inventory GL
  // would silently diverge from the stock it removes.
  const alignDownReasonId = data.alignDownReasonId ?? null
  if (alignDownReasonId) {
    const reason = await db.adjustmentReason.findUnique({
      where: { id: alignDownReasonId },
      select: { active: true, accountCode: true },
    })
    if (!reason || !reason.active) {
      return { success: false, error: 'The align-down adjustment reason no longer exists or is inactive.' }
    }
    if (!reason.accountCode) {
      return { success: false, error: 'The align-down adjustment reason needs a GL account code so write-offs post to the ledger.' }
    }
  }

  // Align-down books write-offs without a human in the loop, so both per-SKU caps must bound it. (A binding with no reason, or one
  // that is not Align To WMS, never writes off and keeps its either-or thresholds for the discrepancy alerts.)
  if (nextStockSyncMode === 'ALIGN_TO_WMS' && alignDownReasonId) {
    const caps = sanitizeMintsoftThresholds(data.discrepancyThresholds) as { absoluteDelta?: number | null; percentDelta?: number | null } | null
    if (caps?.absoluteDelta == null || caps?.percentDelta == null) {
      return { success: false, error: 'Align-down needs BOTH the Absolute Delta Threshold and the Percent Delta Threshold set before a write-off reason can be saved: together they cap how large a single delta may be written off automatically.' }
    }
  }

  // Omitted = the returns warehouse is not part of this save: it is neither validated nor written (the align-down reason handler and the other
  // saves that are not about it leave it out, so a stale value from an open page can never overwrite it). null clears it.
  const returnsWarehouseChange = data.returnsWarehouseId !== undefined
  const nextReturnsWarehouseId = data.returnsWarehouseId ?? null
  // The returns warehouse this binding will hold after the save: the incoming one, else the stored one.
  let effectiveReturnsWarehouseId = nextReturnsWarehouseId
  {
    const current = data.id
      ? (await db.externalWmsBinding.findFirst({ where: { id: data.id, connector: 'mintsoft' }, select: { returnsWarehouseId: true, active: true } }))
      : null
    // The effective value: the incoming one, else the stored one. Checked when it changes, and again when an inactive binding is (re)activated
    // (the warehouse may have become another binding's main warehouse, or been flagged for sale or sync, while the binding was inactive).
    const effective = returnsWarehouseChange ? nextReturnsWarehouseId : (current?.returnsWarehouseId ?? null)
    effectiveReturnsWarehouseId = effective
    const reactivating = (data.active ?? true) && current != null && !current.active
    if (effective && (returnsWarehouseChange || reactivating)) {
      const refusal = await validateWmsReturnsWarehouse(db, {
        returnsWarehouseId: effective,
        bindingId: data.id ?? null,
        unchanged: !reactivating && effective === (current?.returnsWarehouseId ?? null),
      })
      if (refusal) return { success: false, error: reactivating ? reactivationReturnsWarehouseRefusal(refusal) : refusal }
    }
  }
  // The other direction: an active binding's main warehouse cannot be another binding's returns warehouse (saving, and re-activating an inactive binding).
  if ((data.active ?? true) && await isAnotherBindingsReturnsWarehouse(db, data.warehouseId, data.id ?? null)) {
    return { success: false, error: WMS_BINDING_IS_RETURNS_WAREHOUSE_REFUSAL }
  }

  // An active binding makes its warehouses 3PL-run, which the goods-in warehouse cannot be (a re-activation brings the stored returns warehouse back).
  if (data.active ?? true) {
    for (const warehouseId of [data.warehouseId, effectiveReturnsWarehouseId]) {
      if (!warehouseId) continue
      const warehouse = await db.warehouse.findUnique({ where: { id: warehouseId }, select: { code: true } })
      const refusal = await goodsInWarehouseEditRefusal(db, warehouseId, { code: warehouse?.code ?? 'This warehouse', wmsBound: true })
      if (refusal) return { success: false, error: refusal }
    }
  }

  const connectionId = await ensureMintsoftConnectionId()
  const reportRecipients = Array.from(new Set((data.reportRecipients ?? []).map((recipient) => recipient.trim().toLowerCase()).filter(Boolean)))
  const discrepancyThresholds = sanitizeMintsoftThresholds(data.discrepancyThresholds)
  const bindingData = {
    connectionId,
    warehouseId: data.warehouseId,
    connector: 'mintsoft',
    externalWarehouseId: data.externalWarehouseId.trim(),
    active: data.active ?? true,
    stockSyncMode: nextStockSyncMode,
    stockMasterSystem: nextStockMasterSystem,
    bundleSyncDirection: data.bundleSyncDirection ?? 'DISABLED',
    returnsMode: data.returnsMode ?? 'DISABLED',
    syncFrequencyMinutes: Math.max(1, Math.trunc(data.syncFrequencyMinutes ?? 60)),
    reportRecipients,
    alignDownReasonId: nextStockSyncMode === 'ALIGN_TO_WMS' ? alignDownReasonId : null,
    ...(returnsWarehouseChange ? { returnsWarehouseId: nextReturnsWarehouseId } : {}),
    ...(discrepancyThresholds
      ? { discrepancyThresholds }
      : { discrepancyThresholds: Prisma.JsonNull }),
  }

  try {
    let bindingId: string
    // q66in.7.2: null on a create — diffConfigSnapshots reports that as `created`, which is a
    // different event from "every field changed" and should not read like one.
    let existingBindingForAudit: MintsoftAuditedBinding | null = null

    if (data.id) {
      const existingBinding = await db.externalWmsBinding.findFirst({
        where: { id: data.id, connector: 'mintsoft' },
        select: {
          id: true,
          warehouseId: true,
          connectionId: true,
          pairingChangedAt: true,
          active: true,
          stockSyncMode: true,
          alignmentConfirmedAt: true,
          // q66in.7.2: the rest of the audited field set. The five fields above are what the SAVE
          // LOGIC needs; these are what the AUDIT needs, and reading them here means the before
          // image comes from the row this update is about to overwrite rather than a second query.
          externalWarehouseId: true,
          stockMasterSystem: true,
          bundleSyncDirection: true,
          returnsMode: true,
          syncFrequencyMinutes: true,
          discrepancyThresholds: true,
          reportRecipients: true,
          alignDownReasonId: true,
          returnsWarehouseId: true,
        },
      })
      if (!existingBinding) {
        return { success: false, error: 'Mintsoft binding not found.' }
      }
      existingBindingForAudit = existingBinding

      const leavingAlignmentMode = (
        existingBinding.stockSyncMode === 'ALIGN_TO_WMS'
        && bindingData.stockSyncMode !== 'ALIGN_TO_WMS'
      )
      if (leavingAlignmentMode) {
        const alignmentCredits = await clearMintsoftAlignmentCreditsForBinding(existingBinding.id)
        if (!alignmentCredits.success) {
          return { success: false, error: alignmentCredits.error ?? 'Mintsoft alignment credits still need webhook reconciliation.' }
        }
      }

      // Decided here, WRITTEN below inside the save's transaction: a save that is refused (running
      // sync, or the row moved) must leave no handover job and no last-sync stamps behind.
      const handoverTrigger = (
        (existingBinding.active && bindingData.active === false)
        || (existingBinding.stockSyncMode !== 'DISABLED' && bindingData.stockSyncMode === 'DISABLED')
        || leavingAlignmentMode
      )
        ? (leavingAlignmentMode ? 'manual:alignment-exit' : 'manual:disable')
        : null

      // The dry run and the typed confirmation were given for ONE warehouse pairing. Re-pointing the
      // binding at another IMS warehouse, another Mintsoft warehouse or another connection makes
      // them evidence about something else, so live corrections are switched off until a fresh dry
      // run is reviewed and confirmed.
      const pointsAtSameTarget = (
        existingBinding.warehouseId === bindingData.warehouseId
        && existingBinding.externalWarehouseId === bindingData.externalWarehouseId
        && existingBinding.connectionId === bindingData.connectionId
      )
      // ATOMIC with the reads above. Under the binding's row lock (the same lock a stock-sync
      // reservation takes before it records a run) this refuses a re-point while a sync is running,
      // and writes only if the row still has the pairing, approval and mode this save was computed
      // from — otherwise two saves that both read pairing A could end with B's approval cleared and
      // then A restored from a stale read with the old approval back.
      const outcome = await db.$transaction(async (tx) => {
        await tx.$queryRaw`SELECT id FROM external_wms_bindings WHERE id = ${existingBinding.id} FOR UPDATE`
        if (!pointsAtSameTarget && await findLiveStockSyncForWarehouse(tx, existingBinding.warehouseId)) {
          return 'sync-running' as const
        }
        if (bindingData.active) await lockBoundWarehousesTx(tx, [bindingData.warehouseId, effectiveReturnsWarehouseId])
        const written = await tx.externalWmsBinding.updateMany({
          where: {
            id: existingBinding.id,
            connector: 'mintsoft',
            warehouseId: existingBinding.warehouseId,
            externalWarehouseId: existingBinding.externalWarehouseId,
            connectionId: existingBinding.connectionId,
            pairingChangedAt: existingBinding.pairingChangedAt,
            stockSyncMode: existingBinding.stockSyncMode,
            alignmentConfirmedAt: existingBinding.alignmentConfirmedAt,
          },
          data: {
            ...bindingData,
            ...(pointsAtSameTarget ? {} : { pairingChangedAt: new Date() }),
            alignmentConfirmedAt: alignmentConfirmationSurvivesSave({
              wasAlignToWms: existingBinding.stockSyncMode === 'ALIGN_TO_WMS',
              willBeAlignToWms: bindingData.stockSyncMode === 'ALIGN_TO_WMS',
              pointsAtSameTarget,
              previousThresholds: existingBinding.discrepancyThresholds,
              nextThresholds: discrepancyThresholds,
            })
              ? existingBinding.alignmentConfirmedAt
              : null,
          },
        })
        if (written.count !== 1) return 'moved' as const
        if (handoverTrigger) {
          await writeMintsoftBindingHandover(tx, { id: existingBinding.id, warehouseId: existingBinding.warehouseId }, handoverTrigger)
        }
        return 'saved' as const
      })
      if (outcome === 'sync-running') {
        return {
          success: false,
          error: 'A stock sync is running for this warehouse binding, so it cannot be pointed at a different warehouse or connection now. Wait for the sync to finish, then save again.',
        }
      }
      if (outcome === 'moved') {
        return { success: false, error: 'The binding changed while you were saving it. Reload the page and try again.' }
      }
      const binding = { id: existingBinding.id }
      bindingId = binding.id
    } else {
      const binding = await db.$transaction(async (tx) => {
        if (bindingData.active) await lockBoundWarehousesTx(tx, [bindingData.warehouseId, effectiveReturnsWarehouseId])
        return tx.externalWmsBinding.create({
          data: {
            ...bindingData,
            alignmentConfirmedAt: bindingData.stockSyncMode === 'ALIGN_TO_WMS' ? null : undefined,
          },
          select: { id: true },
        })
      })
      bindingId = binding.id
    }

    // q66in.7.2: was AFTER-VALUES ONLY, and only five of them. A binding move — ALIGN_TO_WMS to
    // NOTIFICATION_ONLY, a repointed external warehouse id, a widened discrepancy threshold — left
    // no record of what it moved FROM, which is the only thing an incident needs from this entry.
    const bindingDiff = diffConfigSnapshots(
      auditedBindingSnapshot(existingBindingForAudit),
      // An omitted returns warehouse is not written, so the after image keeps the row's own value.
      auditedBindingSnapshot({ ...bindingData, returnsWarehouseId: returnsWarehouseChange ? nextReturnsWarehouseId : (existingBindingForAudit?.returnsWarehouseId ?? null) }) ?? {},
    )
    await logActivity({
      entityType: 'SYNC',
      entityId: bindingId,
      tag: 'sync',
      action: data.id ? 'mintsoft_binding_updated' : 'mintsoft_binding_created',
      description: data.id
        ? `Updated Mintsoft warehouse binding — ${describeConfigChange(bindingDiff)}`
        : 'Created Mintsoft warehouse binding',
      metadata: configChangeMetadata(bindingDiff, { warehouseId: data.warehouseId }),
    })
  } catch (error) {
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
      return { success: false, error: 'This warehouse or Mintsoft warehouse ID is already bound.' }
    }

    throw error
  }

  revalidatePath('/sync')
  return { success: true }
}

export async function confirmMintsoftAlignmentMode(
  bindingId: string,
  confirmation?: ActionConfirmation,
): Promise<{ success: boolean; error?: string; code?: string }> {
  await requireMintsoftWriteAccess()

  // Going live lets Mintsoft stock levels write inventory corrections into IMS, so the caller must
  // say it was confirmed; the warehouse code it typed is checked below, once the binding is known.
  if (!isExplicitlyConfirmed(confirmation)) {
    return {
      success: false,
      code: CONFIRMATION_REQUIRED_CODE,
      error: 'Switching a warehouse to live stock corrections needs an explicit confirmation. Nothing was changed.',
    }
  }

  const parsedId = MintsoftBindingDeleteSchema.safeParse(bindingId)
  if (!parsedId.success) {
    return { success: false, error: getValidationErrorMessage(parsedId.error) }
  }

  const binding = await db.externalWmsBinding.findFirst({
    where: {
      id: parsedId.data,
      connector: 'mintsoft',
    },
    select: {
      id: true,
      warehouseId: true,
      stockSyncMode: true,
      alignmentConfirmedAt: true,
      // The pairing the approval is being given for; the write below is a compare-and-set on it.
      externalWarehouseId: true,
      connectionId: true,
      pairingChangedAt: true,
      discrepancyThresholds: true,
      warehouse: { select: { code: true } },
    },
  })

  if (!binding) {
    return { success: false, error: 'Mintsoft binding not found.' }
  }
  if (binding.stockSyncMode !== 'ALIGN_TO_WMS') {
    return { success: false, error: 'This binding is not configured for Align To WMS.' }
  }
  if (!typedConfirmationMatches(confirmation.typedName, binding.warehouse.code)) {
    return {
      success: false,
      code: CONFIRMATION_REQUIRED_CODE,
      error: 'The warehouse code typed does not match this binding. Nothing was changed.',
    }
  }
  if (binding.alignmentConfirmedAt) {
    return { success: true }
  }

  // q66in.7.4: the SHARED query, not a local restatement. Data retention protects exactly the row
  // this finds from deletion, so the two asking different questions would either delete the evidence
  // an operator is about to be asked for, or exempt far more than the decision needs.
  const latestDryRun = await db.wmsSyncJob.findFirst({
    ...alignmentDryRunEvidenceQuery({
      connector: 'mintsoft',
      warehouseId: binding.warehouseId,
      externalWarehouseId: binding.externalWarehouseId,
      connectionId: binding.connectionId,
      pairingChangedAt: binding.pairingChangedAt,
      discrepancyThresholds: binding.discrepancyThresholds,
    }),
    select: {
      id: true,
    },
  })

  if (!latestDryRun) {
    return { success: false, error: 'Run and review a Mintsoft alignment dry run for this warehouse pairing before confirming live corrections. A dry run from before the binding was last re-pointed does not count.' }
  }

  const confirmed = await db.externalWmsBinding.updateMany({
    where: {
      id: binding.id,
      connector: 'mintsoft',
      stockSyncMode: 'ALIGN_TO_WMS',
      alignmentConfirmedAt: null,
      // Compare-and-set on the pairing the typed code and the dry run were checked against: a
      // concurrent re-point makes this match nothing instead of arming the new pairing.
      warehouseId: binding.warehouseId,
      externalWarehouseId: binding.externalWarehouseId,
      connectionId: binding.connectionId,
      pairingChangedAt: binding.pairingChangedAt,
    },
    data: {
      alignmentConfirmedAt: new Date(),
    },
  })

  if (confirmed.count === 0) {
    // Nothing matched: either someone already confirmed this very pairing, or the binding moved.
    const now = await db.externalWmsBinding.findFirst({
      where: { id: binding.id, connector: 'mintsoft' },
      select: { alignmentConfirmedAt: true, warehouseId: true, externalWarehouseId: true, connectionId: true, pairingChangedAt: true, stockSyncMode: true },
    })
    const samePairing = Boolean(now)
      && now!.warehouseId === binding.warehouseId
      && now!.externalWarehouseId === binding.externalWarehouseId
      && now!.connectionId === binding.connectionId
      && now!.pairingChangedAt.getTime() === binding.pairingChangedAt.getTime()
    if (samePairing && now!.stockSyncMode === 'ALIGN_TO_WMS' && now!.alignmentConfirmedAt) return { success: true }
    return {
      success: false,
      code: CONFIRMATION_REQUIRED_CODE,
      error: 'The binding changed while you were confirming, so live corrections were NOT switched on. Review the binding and confirm again.',
    }
  }

  await logActivity({
    entityType: 'SYNC',
    entityId: binding.id,
    tag: 'sync',
    action: 'mintsoft_alignment_confirmed',
    description: 'Confirmed Mintsoft alignment mode after dry run review',
    metadata: {
      warehouseId: binding.warehouseId,
    },
  })

  revalidatePath('/sync')
  return { success: true }
}

export async function runMintsoftStockSyncNow(
  bindingId: unknown,
): Promise<{ success: boolean; error?: string; message?: string; jobId?: string | null }> {
  await requireMintsoftWriteAccess()

  const parsedId = MintsoftBindingDeleteSchema.safeParse(bindingId)
  if (!parsedId.success) {
    return { success: false, error: getValidationErrorMessage(parsedId.error) }
  }

  if (!await isIntegrationPluginEnabled('mintsoft')) {
    return { success: false, error: 'Mintsoft is disabled.' }
  }

  const result = await runStockSyncForBinding(parsedId.data, 'manual')
  revalidatePath('/sync')

  if (result.status === 'FAILED') {
    return {
      success: false,
      error: result.skippedReason ?? 'Mintsoft stock sync failed.',
      jobId: result.jobId,
    }
  }

  if (result.status === 'SKIPPED') {
    return {
      success: false,
      error: result.skippedReason ?? 'Mintsoft stock sync was skipped.',
    }
  }

  return {
    success: true,
    jobId: result.jobId,
    message: result.dryRun
      ? `${result.warehouseCode}: alignment dry run checked ${result.totalChecked}, previewed ${result.alignmentPreviews ?? 0} correction${(result.alignmentPreviews ?? 0) === 1 ? '' : 's'}, found ${result.mismatched} unresolved discrepancies, ${result.errors} errors.`
      : `${result.warehouseCode}: checked ${result.totalChecked}, found ${result.mismatched} discrepancies, ${result.errors} errors.`,
  }
}

export async function runMintsoftProductVerifyNow(): Promise<{
  success: boolean
  error?: string
  message?: string
  jobId?: string | null
}> {
  await requireMintsoftWriteAccess()

  const result = await runMintsoftProductVerify('manual')
  revalidatePath('/sync')

  if (result.status === 'FAILED') {
    return {
      success: false,
      error: result.skippedReason ?? 'Mintsoft product verify failed.',
      jobId: result.jobId,
    }
  }

  if (result.status === 'SKIPPED') {
    return {
      success: false,
      error: result.skippedReason ?? 'Mintsoft product verify was skipped.',
      jobId: result.jobId,
    }
  }

  return {
    success: true,
    jobId: result.jobId,
    message: `Checked ${result.totalChecked} products, updated ${result.corrected}, recorded ${result.mismatched} barcode conflicts, ${result.errors} errors. ${describeContentRun(result.content)}${describeShadowedProducts(result.shadowed)}`,
  }
}

/**
 * Resolve a bundle create that may have reached Mintsoft (see lib/connectors/mintsoft/sync/bundle-create-outcome.ts).
 * `link` binds the claim to a bundle the operator found in Mintsoft; `absent` is the operator's statement that
 * none exists, which IMS cannot check.
 */
/** One page of the kept bundle claims, optionally filtered by SKU, so every claim is reachable. */
export async function listMintsoftKeptBundleClaims(input: { page?: number; query?: string }): Promise<KeptBundleClaimPage> {
  await requireMintsoftReadAccess()
  return listKeptBundleClaims({ page: Number(input?.page) || 0, query: String(input?.query ?? '') })
}

/**
 * Ignore an OPEN "SKU renamed in IMS" discrepancy: the way out of the order-push hold it causes when product sync can never close it (the product
 * stopped syncing, or the warehouse left scope). Orders carrying the new SKU are then pushed with it, so only do this when the warehouse really
 * has that SKU. Sync permission and a fresh sign-in; the actor and note are recorded on the row; the product sync does not reopen it for the same
 * pair of SKUs.
 */
export async function ignoreMintsoftSkuRenameHoldAction(discrepancyId: string, note: string): Promise<{ success: boolean; error?: string } | FreshAuthFailureResult> {
  try {
    const session = await requireFreshPermission('sync')
    const trimmed = typeof note === 'string' ? note.trim().slice(0, 500) : ''
    if (typeof discrepancyId !== 'string' || discrepancyId === '') return { success: false, error: 'No discrepancy was named.' }
    if (trimmed === '') return { success: false, error: 'Say why the hold can end (for example: the warehouse already has the new SKU).' }
    const { count } = await db.wmsStockDiscrepancy.updateMany({
      where: { id: discrepancyId, connector: 'mintsoft', category: 'PRODUCT_SKU_RENAMED', status: 'OPEN' },
      data: { status: 'IGNORED', resolvedAt: new Date(), resolvedBy: session.user.id, resolvedNote: trimmed },
    })
    if (count === 0) return { success: false, error: 'That is not an open "SKU renamed" discrepancy.' }
    await logActivity({ entityType: 'SYNC', entityId: discrepancyId, action: 'sku_rename_hold_ignored', tag: 'sync', userId: session.user.id, level: 'WARNING', description: `Ignored a SKU renamed discrepancy, ending the order-push hold: ${trimmed}` })
    revalidatePath('/sync')
    return { success: true }
  } catch (error) {
    const freshAuthFailure = freshAuthFailureResult(error)
    if (freshAuthFailure) return freshAuthFailure
    throw error
  }
}

/**
 * Reset the content refusals of a product (the PRODUCT_CONTENT_REFUSED row's Reset button). Mintsoft's "Success: false" does not always mean the value is
 * bad (an image host that was down, a product Mintsoft would not update), and after five of them IMS only re-offers the value weekly. This forgets the
 * refusal count and back-off so the stored value is offered again on the next product sync, and closes the open discrepancy; if Mintsoft refuses it
 * again the count starts from one. Nothing is sent here. Sync permission and a fresh sign-in; the actor is recorded on the activity log and the row.
 */
export async function resetMintsoftContentRefusalAction(productId: string): Promise<{ success: boolean; error?: string; message?: string } | FreshAuthFailureResult> {
  try {
    const session = await requireFreshPermission('sync')
    if (typeof productId !== 'string' || productId === '') return { success: false, error: 'No product was named.' }
    const reset = await resetContentRefusals(productId)
    if (!reset.linkFound) return { success: false, error: 'That product is not linked to Mintsoft.' }
    const note = `Content refusal reset by an operator (${reset.fields.length > 0 ? reset.fields.join(', ') : 'no stored refusal'}); the value is offered again on the next product sync`
    await db.wmsStockDiscrepancy.updateMany({
      where: { connector: 'mintsoft', productId, category: 'PRODUCT_CONTENT_REFUSED', status: 'OPEN' },
      data: { status: 'RESOLVED', resolvedAt: new Date(), resolvedBy: session.user.id, resolvedNote: note },
    })
    await logActivity({ entityType: 'SYNC', entityId: productId, action: 'content_refusal_reset', tag: 'sync', userId: session.user.id, level: 'WARNING', description: note, metadata: { productId, fields: reset.fields } })
    revalidatePath('/sync')
    return { success: true, message: reset.fields.length > 0 ? 'The refusal was reset; the content is offered again on the next product sync.' : 'There was no stored refusal; the discrepancy was closed.' }
  } catch (error) {
    const freshAuthFailure = freshAuthFailureResult(error)
    if (freshAuthFailure) return freshAuthFailure
    throw error
  }
}

export async function resolveMintsoftKeptBundleClaim(input: {
  claimId: string
  claimValue: string
  resolution: { kind: 'link'; externalBundleId: string } | { kind: 'absent' }
}): Promise<{ success: boolean; error?: string; message?: string }> {
  const session = await requireMintsoftWriteAccess()
  const result = await resolveKeptBundleClaim({
    claimId: String(input.claimId ?? ''),
    claimValue: String(input.claimValue ?? ''),
    resolution: input.resolution?.kind === 'link'
      ? { kind: 'link', externalBundleId: String(input.resolution.externalBundleId ?? '') }
      : { kind: 'absent' },
    userId: session.user.id,
  })
  revalidatePath('/sync')
  return result.success ? { success: true, message: result.message } : { success: false, error: result.error }
}

export async function runMintsoftBundleVerifyNow(): Promise<{
  success: boolean
  error?: string
  message?: string
}> {
  await requireMintsoftWriteAccess()

  const result = await runMintsoftBundleVerify({ triggeredBy: 'manual' })
  revalidatePath('/sync')

  if (result.status === 'FAILED') {
    return {
      success: false,
      error: result.skippedReason ?? 'Mintsoft bundle verify failed.',
    }
  }

  if (result.status === 'SKIPPED') {
    return {
      success: false,
      error: result.skippedReason ?? 'Mintsoft bundle verify was skipped.',
    }
  }

  return {
    success: true,
    message: `Checked ${result.totalChecked} KIT products, synced ${result.synced}, ${result.conflicts} conflicts, ${result.errors} errors.${describeShadowedBundles(result.shadowed)}`,
  }
}

export async function runMintsoftReturnsSyncNow(): Promise<{
  success: boolean
  error?: string
  message?: string
  jobId?: string | null
}> {
  await requireMintsoftWriteAccess()

  const result = await runMintsoftReturnsSync('manual')
  revalidatePath('/sync')

  if (result.status === 'FAILED') {
    return {
      success: false,
      error: result.skippedReason ?? 'Mintsoft returns sync failed.',
      jobId: result.jobId,
    }
  }

  if (result.status === 'SKIPPED') {
    return {
      success: false,
      error: result.skippedReason ?? 'Mintsoft returns sync was skipped.',
      jobId: result.jobId,
    }
  }

  return {
    success: true,
    jobId: result.jobId,
    message: `Checked ${result.totalChecked} returns, staged ${result.corrected} new inbox items, ${result.errors} errors.`,
  }
}

/**
 * o3d-hl8l — RE-CHECK AN ASN'S BOOKED-IN STATE WITH THE WAREHOUSE.
 *
 * The recovery the maintenance fence's 503 depends on. A callback refused during a restore window
 * (or simply never sent, or sent and lost) leaves NO receipt-event row, so nothing the exception
 * inbox or `replayMintsoftBookedInEventsForAsn` can reach — both re-drive rows that already exist.
 * The watchdog's overdue-ASN alert names the ASN; this is what an operator does about it.
 *
 * It reconstructs the TRIGGER, not the quantities: the booked-in processor re-fetches the ASN from
 * Mintsoft and applies only the delta over what was already accounted, so running this when nothing
 * is outstanding books nothing in, and a real callback arriving afterwards finds the delta applied.
 *
 * Gated on `purchasing.receive` — the same permission that creates the ASN and the one
 * getMintsoftPurchaseOrderAsnState already reports as `canManage`, so the button appears exactly
 * where the action is allowed.
 */
export async function recheckMintsoftAsnBookedIn(
  externalAsnId: unknown,
): Promise<{ success: boolean; error?: string; message?: string }> {
  await requirePermission('purchasing.receive')

  const parsed = MintsoftExternalAsnIdSchema.safeParse(externalAsnId)
  if (!parsed.success) {
    return { success: false, error: getValidationErrorMessage(parsed.error) }
  }

  if (!await isIntegrationPluginEnabled('mintsoft')) {
    return { success: false, error: 'Mintsoft is disabled.' }
  }

  try {
    const result = await enqueueMintsoftBookedInRecheckForAsn(parsed.data, { reason: 'operator recheck' })
    await logActivity({
      entityType: 'SYNC',
      entityId: parsed.data,
      tag: 'sync',
      action: 'mintsoft_asn_booked_in_recheck',
      level: result.failed > 0 ? 'WARNING' : 'INFO',
      description: result.created
        ? `Re-checked Mintsoft ASN ${parsed.data} with the warehouse — no booked-in callback had been recorded`
        : `Re-drove the outstanding booked-in events for Mintsoft ASN ${parsed.data}`,
      metadata: {
        externalAsnId: parsed.data,
        createdSyntheticEvent: result.created,
        processed: result.processed,
        duplicates: result.duplicates,
        pending: result.pending,
        requiresReview: result.requiresReview,
        failed: result.failed,
      },
    })

    revalidatePath('/sync/exceptions')
    if (result.failed > 0) {
      return { success: false, error: 'The booked-in re-check did not complete. See the sync exception inbox.' }
    }
    if (result.requiresReview > 0) {
      return { success: true, message: 'The re-check found changes that need review in the sync exception inbox.' }
    }
    if (result.processed > 0) {
      return { success: true, message: 'Booked-in quantities re-applied from the warehouse.' }
    }
    return { success: true, message: 'Nothing outstanding — the warehouse reports no unaccounted booked-in quantity.' }
  } catch (error) {
    console.error(error)
    return {
      success: false,
      error: error instanceof Error ? error.message : 'Could not re-check the ASN with the warehouse.',
    }
  }
}

/**
 * o3d-hqvrp.117 — CLOSE A SHORT-DELIVERED PURCHASE-ORDER ASN.
 *
 * The supplier has shipped less than the ASN expected and will not send the rest on it. Until closed, the ASN
 * kept the remainder blocked: no manual receipt, no new ASN, and align-down held for the SKU. Closing releases
 * it (the units already received stay received; nothing is booked or written off). It is an operator decision:
 * Mintsoft keeps booking against an ASN in a PARTIALLY BOOKED status, so no remote status says "finished".
 * See `lib/domain/wms/asn-close-short.ts`. Same permission as the recheck beside it.
 */
export async function closeMintsoftAsnShort(
  externalAsnId: unknown,
  reason: unknown,
  options?: { warehouseAsnGone?: unknown },
): Promise<{ success: boolean; error?: string; message?: string; warehouseAsnGone?: boolean }> {
  await requirePermission('purchasing.receive')
  // "Close short anyway": the warehouse ASN no longer exists. Administrator only, and audited as such below.
  const acceptAbsentRemote = options?.warehouseAsnGone === true

  const parsed = MintsoftExternalAsnIdSchema.safeParse(externalAsnId)
  if (!parsed.success) {
    return { success: false, error: getValidationErrorMessage(parsed.error) }
  }
  const reasonText = typeof reason === 'string' ? reason.trim() : ''
  if (reasonText.length < 3 || reasonText.length > 500) {
    return { success: false, error: 'Give a reason for closing the ASN short (3 to 500 characters).' }
  }

  try {
    // Inside the try so a non-admin gets the inline message, not the error boundary.
    if (acceptAbsentRemote) await requireAdmin()
    // The warehouse's CURRENT booked quantities, a read-only GET taken BEFORE the transaction (no network call while row locks are held).
    // closeAsnShort refuses when it shows more booked in than IMS has recorded, or when it could not be read.
    // A throw is "unreachable" (transient); only an HTTP 404 is "absent" (definitive); a reply IMS cannot interpret is "unreadable".
    let remote: RemoteAsnForClose = { kind: 'unreachable' }
    try {
      remote = await fetchMintsoftAsnStateForClose(parsed.data)
    } catch (error) {
      console.error(error)
    }
    const result = await db.$transaction(
      (tx) => closeAsnShort(tx, { connector: 'mintsoft', externalAsnId: parsed.data, now: new Date(), remote, acceptAbsentRemote }),
      { maxWait: 5000, timeout: 20000 },
    )
    if (result.kind === 'refused') return { success: false, error: result.error, ...(result.warehouseAsnGone ? { warehouseAsnGone: true } : {}) }

    await logActivity({
      entityType: 'PURCHASE_ORDER',
      entityId: result.purchaseOrderId,
      tag: 'sync',
      action: 'mintsoft_asn_closed_short',
      level: 'WARNING',
      description: `Closed Mintsoft ASN ${result.externalAsnId} short${result.acceptedAbsentRemote ? ' (administrator override: the warehouse ASN or an item of it no longer exists)' : ''}: ${reasonText}`,
      metadata: { externalAsnId: result.externalAsnId, reason: reasonText, shortLines: result.shortLines, warehouseAsnGoneOverride: result.acceptedAbsentRemote },
    })
    revalidatePath('/purchasing')
    revalidatePath('/sync/exceptions')
    const shortUnits = result.shortLines.reduce((sum, line) => sum + line.shortQty, 0)
    return {
      success: true,
      message: `ASN ${result.externalAsnId} closed short (${shortUnits} unit(s) not delivered). Receive the remainder by hand or create a new ASN.`,
    }
  } catch (error) {
    console.error(error)
    return { success: false, error: error instanceof Error ? error.message : 'Could not close the ASN.' }
  }
}

type RetireAsnReservationActionResult = { success: boolean; error?: string; message?: string; needsConfirmation?: boolean }

/**
 * RETIRE AN ASN RESERVATION THAT NOTHING ELSE CAN RECONCILE (no active binding, or Mintsoft disabled), so the goods can be received
 * by hand (purchase order) or the dispatch cancelled (stock transfer). See `lib/connectors/mintsoft/stuck-asn-reservation.ts`. Same
 * permission as the ASN create it replaces; proceeding without the warehouse's answer is administrator only.
 */
export async function retireMintsoftPurchaseOrderAsnReservation(
  asnMapId: unknown,
  reason: unknown,
  options?: { confirmNotInWarehouse?: unknown },
): Promise<RetireAsnReservationActionResult> {
  const session = await requirePermission('purchasing.receive')
  return retireStuckMintsoftAsnReservation('PURCHASE_ORDER', session.user.id ?? null, asnMapId, reason, options)
}

export async function retireMintsoftTransferAsnReservation(
  asnMapId: unknown,
  reason: unknown,
  options?: { confirmNotInWarehouse?: unknown },
): Promise<RetireAsnReservationActionResult> {
  const session = await requirePermission('stock_control.transfer')
  return retireStuckMintsoftAsnReservation('STOCK_TRANSFER', session.user.id ?? null, asnMapId, reason, options)
}

/** The body of both; the caller has taken the permission of its source. */
async function retireStuckMintsoftAsnReservation(
  kind: 'PURCHASE_ORDER' | 'STOCK_TRANSFER',
  userId: string | null,
  asnMapId: unknown,
  reason: unknown,
  options?: { confirmNotInWarehouse?: unknown },
): Promise<RetireAsnReservationActionResult> {
  const noun = kind === 'PURCHASE_ORDER' ? 'order' : 'transfer'
  const confirmed = options?.confirmNotInWarehouse === true

  const parsed = MintsoftBindingDeleteSchema.safeParse(asnMapId)
  if (!parsed.success) {
    return { success: false, error: getValidationErrorMessage(parsed.error) }
  }
  const reasonText = typeof reason === 'string' ? reason.trim() : ''
  if (reasonText.length < 3 || reasonText.length > 500) {
    return { success: false, error: 'Give a reason for retiring the ASN reservation (3 to 500 characters).' }
  }

  try {
    const row = await db.wmsAsnMap.findFirst({
      where: { id: parsed.data, connector: 'mintsoft', sourceType: kind },
      select: {
        sourceId: true, externalAsnId: true, status: true, closedAt: true, remoteCreateAttemptedAt: true, updatedAt: true,
        lines: { select: { sourceLineId: true, expectedQty: true } },
      },
    })
    if (!row || !isStuckAsnReservation(row)) {
      return { success: false, error: 'There is no unconfirmed ASN reservation to retire here (a create sent in the last few minutes may still be running).' }
    }
    const parent = { kind, id: row.sourceId }
    const source = await readStuckAsnParent(db, parent)
    if ('error' in source) return { success: false, error: source.error }

    const pluginEnabled = await isIntegrationPluginEnabled('mintsoft')
    if (pluginEnabled && await hasActiveMintsoftBinding(db, source.warehouseId)) {
      return { success: false, error: activeBindingRefusal(parent) }
    }

    // THE WAREHOUSE IS ASKED WHENEVER IT CAN BE (a network read, before the transaction). The ASN list is tenant-wide and needs
    // the connection only, not a binding. Found, or not provably absent, refuses; only an unanswerable lookup can be confirmed past.
    const lookupStartedAt = new Date()
    let unverifiable: string | null = null
    let remoteAsns: WmsAsnRef[] = []
    if (!pluginEnabled) {
      unverifiable = 'Mintsoft is disabled.'
    } else if (!await db.wmsConnection.findFirst({ where: { connector: 'mintsoft', active: true }, select: { id: true } })) {
      unverifiable = 'There is no active Mintsoft connection.'
    } else {
      try {
        remoteAsns = await fetchMintsoftAsnsForDuplicateRecovery()
      } catch (error) {
        console.error(error)
        unverifiable = `The Mintsoft ASN list could not be read: ${error instanceof Error ? error.message : String(error)}`
      }
    }

    if (unverifiable === null) {
      const binding = source.warehouseId
        ? await db.externalWmsBinding.findFirst({
            where: { connector: 'mintsoft', warehouseId: source.warehouseId },
            select: { externalWarehouseId: true },
          })
        : null
      let found: WmsAsnRef | null
      try {
        found = findRecoverableMintsoftAsn(remoteAsns, {
          reference: source.reference,
          externalWarehouseId: binding?.externalWarehouseId ?? '',
          lines: row.lines.map((line) => ({ sourceLineId: line.sourceLineId, expectedQty: Number(line.expectedQty) })),
          mapKnowledge: await readMintsoftAsnMapKnowledge(remoteAsns),
          foreignExternalAsnIds: await readMintsoftForeignAsnIds(kind, row.sourceId),
        })
      } catch (error) {
        return {
          success: false,
          error: `Not retired: Mintsoft may hold an ASN for this ${noun}. ${error instanceof Error ? error.message : String(error)}`,
        }
      }
      if (found) {
        return {
          success: false,
          error: `Not retired: Mintsoft holds ASN ${found.externalAsnId} for this ${noun}. Restore the warehouse binding and use Create ASN to record it, `
            + 'or have it removed in Mintsoft and retire the reservation again.',
        }
      }
    } else if (!confirmed) {
      return {
        success: false,
        needsConfirmation: true,
        error: `Not retired: IMS cannot check Mintsoft. ${unverifiable} If this may be temporary, try again later. If not, an administrator `
          + `who has looked in the warehouse can confirm that it has no ASN for this ${noun}.`,
      }
    } else {
      // Inside the try so a non-admin gets the inline message, not the error boundary.
      await requireAdmin()
    }

    const result = await db.$transaction(
      (tx) => retireStuckAsnReservation(tx, {
        parent,
        asnMapId: parsed.data,
        observed: { status: row.status, remoteCreateAttemptedAt: row.remoteCreateAttemptedAt },
        isPluginEnabled: () => isIntegrationPluginEnabled('mintsoft'),
        now: new Date(),
        audit: {
          userId,
          reason: reasonText,
          remoteCheck: unverifiable === null ? 'verified_absent' : 'operator_confirmed',
          remoteCheckDetail: unverifiable,
        },
      }),
      { maxWait: 5000, timeout: 20000 },
    )
    if (result.kind === 'refused') return { success: false, error: result.error }
    // The complete list showed no ASN of ours, so a push sent before this lookup did not land.
    if (unverifiable === null) await resolveMintsoftAsnPushAttempts(kind, row.sourceId, lookupStartedAt)

    if (kind === 'PURCHASE_ORDER') {
      revalidatePath('/purchase-orders')
      revalidatePath(`/purchase-orders/${row.sourceId}`)
    } else {
      revalidatePath('/stock-control/transfers')
    }
    revalidatePath('/sync/exceptions')
    return {
      success: true,
      message: kind === 'PURCHASE_ORDER'
        ? 'ASN reservation retired. The goods can now be received by hand.'
        : 'ASN reservation retired. The dispatch can now be cancelled.',
    }
  } catch (error) {
    console.error(error)
    return { success: false, error: error instanceof Error ? error.message : 'Could not retire the ASN reservation.' }
  }
}

const MintsoftForeignAsnInputSchema = z.object({
  sourceId: z.string().trim().min(1, 'Order is required.'),
  externalAsnId: MintsoftExternalAsnIdSchema,
})

/**
 * MARK / UNMARK A REMOTE ASN AS WAREHOUSE-MADE (owner decision 2026-10-01). Warehouse staff make ASNs in the warehouse UI quoting the order's
 * number; the duplicate-recovery refusal then names an ASN IMS cannot prove is not ours and no one could clear it. An operator who can see
 * the ASN says so, for that ASN id and that order only (see `lib/domain/wms/foreign-asn-marks.ts` for why an ASN IMS tracks can never be
 * marked). Audited in the same transaction as the mark. Purchase orders take `purchasing.receive`, transfers `stock_control.transfer`,
 * the permission of the ASN create each one unblocks.
 */
async function runForeignAsnChange(
  sourceType: ForeignAsnSourceType,
  sourceId: unknown,
  externalAsnId: unknown,
  change: (tx: Prisma.TransactionClient, id: { sourceId: string; externalAsnId: string }) => Promise<ForeignAsnResult>,
): Promise<{ success: boolean; error?: string; message?: string }> {
  const parsed = MintsoftForeignAsnInputSchema.safeParse({ sourceId, externalAsnId })
  if (!parsed.success) return { success: false, error: getValidationErrorMessage(parsed.error) }
  try {
    const result = await db.$transaction((tx) => change(tx, parsed.data), { maxWait: 5000, timeout: 15000 })
    if (!result.success) return { success: false, error: result.error }
    revalidatePath(sourceType === 'PURCHASE_ORDER' ? `/purchase-orders/${parsed.data.sourceId}` : '/stock-control/transfers')
    return { success: true, message: result.message }
  } catch (error) {
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
      return { success: false, error: `ASN ${parsed.data.externalAsnId} is already marked as warehouse-made for this order.` }
    }
    console.error(error)
    return { success: false, error: error instanceof Error ? error.message : 'Could not record the ruling.' }
  }
}

export async function markMintsoftPurchaseOrderAsnForeign(
  poId: unknown,
  externalAsnId: unknown,
  reason: unknown,
): Promise<{ success: boolean; error?: string; message?: string }> {
  const session = await requirePermission('purchasing.receive')
  return runForeignAsnChange('PURCHASE_ORDER', poId, externalAsnId, (tx, id) =>
    markForeignAsn(tx, { connector: 'mintsoft', sourceType: 'PURCHASE_ORDER', ...id, reason, userId: session.user.id ?? null }))
}

export async function unmarkMintsoftPurchaseOrderAsnForeign(
  poId: unknown,
  externalAsnId: unknown,
): Promise<{ success: boolean; error?: string; message?: string }> {
  const session = await requirePermission('purchasing.receive')
  return runForeignAsnChange('PURCHASE_ORDER', poId, externalAsnId, (tx, id) =>
    unmarkForeignAsn(tx, { connector: 'mintsoft', sourceType: 'PURCHASE_ORDER', ...id, userId: session.user.id ?? null }))
}

export async function markMintsoftTransferAsnForeign(
  transferId: unknown,
  externalAsnId: unknown,
  reason: unknown,
): Promise<{ success: boolean; error?: string; message?: string }> {
  const session = await requirePermission('stock_control.transfer')
  return runForeignAsnChange('STOCK_TRANSFER', transferId, externalAsnId, (tx, id) =>
    markForeignAsn(tx, { connector: 'mintsoft', sourceType: 'STOCK_TRANSFER', ...id, reason, userId: session.user.id ?? null }))
}

export async function unmarkMintsoftTransferAsnForeign(
  transferId: unknown,
  externalAsnId: unknown,
): Promise<{ success: boolean; error?: string; message?: string }> {
  const session = await requirePermission('stock_control.transfer')
  return runForeignAsnChange('STOCK_TRANSFER', transferId, externalAsnId, (tx, id) =>
    unmarkForeignAsn(tx, { connector: 'mintsoft', sourceType: 'STOCK_TRANSFER', ...id, userId: session.user.id ?? null }))
}

/**
 * THE RECEIPT A RECOVERED (OR CREATED) ASN ALREADY OWES — o3d-bhvu ROUND 8, CODEX HIGH.
 *
 * WHAT WAS WRONG. Both creators followed a successful map with `replayMintsoftBookedInEventsForAsn`, which
 * re-drives `wms_inbound_receipt_events` rows that ALREADY EXIST. That is the right tool for a callback
 * that arrived and failed to process. It is the wrong tool — it is a no-op — for the case this branch
 * exists to handle: a create whose response was lost, whose ASN the warehouse has since booked in, and
 * whose booked-in callback was never delivered (or was refused by the maintenance fence). There is no row,
 * so nothing is replayed, and the action reported "Recovered Mintsoft ASN 6117" while the goods on the
 * shelves were in no IMS stock figure and no cost layer. 198 of the tenant's 220 live ASNs are COMPLETE, so
 * this is the ordinary case, not a corner.
 *
 * WHAT IT DOES INSTEAD. `enqueueMintsoftBookedInRecheckForAsn` RECONSTRUCTS the trigger — it writes a
 * receipt event marked as a recheck and processes it — and re-drives existing rows when there are any. It
 * invents no quantities: `processBookedInEvent` re-reads the ASN from the WMS and applies only the delta
 * over each line's `lastProcessedReceivedQty`, so the warehouse stays the authority and a real callback
 * arriving later books nothing in twice.
 *
 * AND IT CANNOT END QUIETLY. Three outcomes, and each is visible in a different way:
 *   · RECONCILED (processed or already-applied) — the receipt is accounted for; return no warning.
 *   · OUTSTANDING (pending, awaiting review, or failed) — an event ROW EXISTS, so the webhook sweeper will
 *     retry it and the inbound-event inbox shows it. That is a visible pending obligation, so the action
 *     succeeds, but it says so in the operator's message rather than reporting a plain success.
 *   · NOTHING AT ALL (the enqueue threw, or reconciled nothing and left nothing to retry) — there is no row,
 *     nothing will retry, and nobody would ever be told. That THROWS, which fails the job and returns the
 *     refusal to the operator. The ASN stays mapped, so no duplicate can go out; the remedy is the ASN
 *     table's "Re-check", which the refusal names.
 *
 * WHAT THIS DOES NOT FIX, AND WHERE IT IS TRACKED (o3d-btiw, still open). The SHARED ASN line normalizer
 * does not read the live `ASNItem`'s `QuantityReceieved`/`QuantityBooked`, so against live Mintsoft the
 * booked-in processor currently computes a received quantity of ZERO for every line. This closes "no
 * reconciliation is even attempted" — which is what round 8's finding was — but whether the attempt moves
 * any stock depends on o3d-btiw. Changing that normalizer changes booked-in semantics for every path and
 * needs its own decision (received vs booked) and its own tests, so it is not folded in here.
 */
async function reconcileMintsoftAsnReceiptAfterMapping(
  outcome: { kind: string; asnMapId: string; externalAsnId: string; remoteStatusName: string | null },
  source: { poId?: string; transferId?: string },
): Promise<string | null> {
  const statusName = outcome.remoteStatusName ?? 'already received'
  let counters: Awaited<ReturnType<typeof enqueueMintsoftBookedInRecheckForAsn>>
  try {
    counters = await enqueueMintsoftBookedInRecheckForAsn(outcome.externalAsnId, {
      reason: `${outcome.kind} Mintsoft ASN reported as ${statusName} at the warehouse`,
    })
  } catch (error) {
    console.error(error)
    const detail = error instanceof Error ? error.message : String(error)
    await logActivity({
      entityType: 'SYNC',
      entityId: outcome.asnMapId,
      tag: 'sync',
      action: 'mintsoft_asn_receipt_unreconciled',
      level: 'ERROR',
      description: `Mintsoft ASN ${outcome.externalAsnId} is ${statusName} at the warehouse and its receipt could not be reconciled`,
      metadata: { ...source, externalAsnId: outcome.externalAsnId, remoteStatus: statusName, error: detail },
    })
    throw new MintsoftAsnReceiptNotReconciledError(outcome.externalAsnId, outcome.remoteStatusName, detail)
  }

  const reconciled = counters.processed + counters.duplicates
  const outstanding = counters.pending + counters.requiresReview + counters.failed
  if (outstanding > 0) {
    await logActivity({
      entityType: 'SYNC',
      entityId: outcome.asnMapId,
      tag: 'sync',
      action: 'mintsoft_asn_receipt_pending',
      level: 'WARNING',
      description: `Mintsoft ASN ${outcome.externalAsnId} is ${statusName} at the warehouse; its receipt is queued, not yet applied`,
      metadata: { ...source, externalAsnId: outcome.externalAsnId, remoteStatus: statusName, ...counters },
    })
    return `Mintsoft reports ASN ${outcome.externalAsnId} as ${statusName}; its receipt is NOT accounted for yet — `
      + 'a booked-in recheck is queued and the webhook sweeper will retry it.'
  }

  if (reconciled === 0) {
    await logActivity({
      entityType: 'SYNC',
      entityId: outcome.asnMapId,
      tag: 'sync',
      action: 'mintsoft_asn_receipt_unreconciled',
      level: 'ERROR',
      description: `Mintsoft ASN ${outcome.externalAsnId} is ${statusName} at the warehouse and its receipt reconciled nothing`,
      metadata: { ...source, externalAsnId: outcome.externalAsnId, remoteStatus: statusName, ...counters },
    })
    throw new MintsoftAsnReceiptNotReconciledError(
      outcome.externalAsnId,
      outcome.remoteStatusName,
      'the booked-in recheck applied nothing and left no event for the sweeper to retry',
    )
  }

  return null
}

/**
 * THE ASN NOBODY RECORDED (round 6, Codex HIGH 1). A create Mintsoft accepted, whose read-back did not
 * confirm the warehouse, the item set or a quantity, leaves an inbound ASN AT THE LIVE WAREHOUSE with no
 * `wms_asn_maps` row pointing at it — deliberately, because recording an ASN that is not what was asked for
 * is what the refusal exists to prevent. The id is therefore retained here, on a WARNING activity entry and
 * on the failed job's summary, so "which ASN do I have to go and look at?" can be answered by a query
 * rather than by reading an error string out of a log. Nothing else acts on it: removing it is
 * `DELETE /api/ASN/{id}` in Mintsoft, by a person.
 */
async function recordUnverifiedMintsoftAsnCreate(
  jobId: string,
  externalAsnId: string | null,
  error: string,
  source: { poId?: string; transferId?: string },
): Promise<void> {
  if (!externalAsnId) return
  await logActivity({
    entityType: 'SYNC',
    entityId: jobId,
    tag: 'sync',
    action: 'mintsoft_asn_create_unverified',
    level: 'WARNING',
    description: `Mintsoft ASN ${externalAsnId} exists at the warehouse and IMS recorded nothing for it (it does not match what was sent, or the reservation it was created for changed while the create was in flight)`,
    metadata: {
      ...source,
      externalAsnId,
      error,
    },
  })
}

/**
 * WHICH OF THE REMOTE ASN IDS IMS HAS ALREADY RECORDED — the ASN map read the duplicate matcher's verdict
 * needs (o3d-54al, landed for o3d-bhvu round 7's Codex HIGH), done ONCE here for both creators.
 *
 * WHY THE READ IS HERE AND THE DECISION IS NOT. `findRecoverableMintsoftAsn` is pure so that the
 * recover-or-create verdict can be tested on rows; the map is in the database. So this reads the ids and
 * hands them over, and what mapped-ness MEANS is stated once in `asn-creation-rule.ts`: an ASN IMS has
 * recorded cannot be one a create whose response was lost left behind, because that is what "lost" means.
 *
 * FAIL-CLOSED, LIKE THE LIST READ BESIDE IT. If the map cannot be read, this returns `unreadable` rather than
 * an empty set: an empty set is a POSITIVE claim that none of these ASNs is known to IMS, and the matcher
 * would act on it. `unreadable` makes the matcher refuse the two verdicts that depend on the map, by name.
 *
 * THE RACE, AND WHICH WAY IT FAILS. This reads outside the creators' transaction, so another attempt could
 * map an ASN between the read and the decision. Then this attempt sees that id as UNMAPPED, which REFUSES —
 * the safe direction. The reverse (an id read as mapped that stops being mapped) needs a map row to be
 * deleted, and the only rows deleted here are pending reservations, whose ids are `pending:*` and can never
 * be a Mintsoft ASN id.
 */
async function readMintsoftAsnMapKnowledge(remoteAsns: readonly WmsAsnRef[]): Promise<MintsoftAsnMapKnowledge> {
  try {
    const mapped = await db.wmsAsnMap.findMany({
      where: {
        connector: 'mintsoft',
        externalAsnId: { in: remoteAsns.map((asn) => asn.externalAsnId) },
      },
      select: { externalAsnId: true },
    })
    return { kind: 'readable', mappedExternalAsnIds: new Set(mapped.map((row) => row.externalAsnId)) }
  } catch (error) {
    return { kind: 'unreadable', detail: error instanceof Error ? error.message : String(error) }
  }
}

/**
 * THE REMOTE ASN IDS AN OPERATOR HAS MARKED AS WAREHOUSE-MADE FOR ONE SOURCE (the rule stays pure, so it is read here). If the read fails the
 * answer is the EMPTY set: that rules fewer rows out, so a refusal stays a refusal. It can never turn a refusal into a create.
 */
async function readMintsoftForeignAsnIds(sourceType: ForeignAsnSourceType, sourceId: string): Promise<Set<string>> {
  try {
    return await readForeignAsnIds(db, 'mintsoft', sourceType, sourceId)
  } catch (error) {
    console.error('Could not read the warehouse-made ASN marks; treating none as marked.', error)
    return new Set()
  }
}

/**
 * THE DURABLE RECORD OF A PUSH THAT WAS SENT (`wms_asn_push_attempts`), written just before `createAsn` and independent of the reservation row,
 * so a discarded or retired reservation does not erase it. Unresolved = the outcome of that push is not known. It is resolved when an ASN is
 * recorded for the source, or when a later complete duplicate-recovery lookup (started after the push) finds none of ours. The mark action refuses
 * while any is unresolved: that push may have landed as the very warehouse ASN the operator is looking at.
 */
async function recordMintsoftAsnPushAttempt(sourceType: ForeignAsnSourceType, sourceId: string): Promise<void> {
  await db.wmsAsnPushAttempt.create({ data: { connector: 'mintsoft', sourceType, sourceId } })
}

/** Best-effort: a failed resolve leaves the attempt unresolved, which only keeps the mark action refused. */
async function resolveMintsoftAsnPushAttempts(sourceType: ForeignAsnSourceType, sourceId: string, startedBefore?: Date): Promise<void> {
  try {
    await db.wmsAsnPushAttempt.updateMany({
      where: { connector: 'mintsoft', sourceType, sourceId, resolvedAt: null, ...(startedBefore ? { createdAt: { lt: startedBefore } } : {}) },
      data: { resolvedAt: new Date() },
    })
  } catch (error) {
    console.error('Could not resolve the ASN push attempts.', error)
  }
}

/** The colliding ASN ids an operator may mark as warehouse-made, taken from the refusal that names them (else none). */
function markableAsnIdsFromError(error: unknown): string[] {
  return error instanceof MintsoftAsnRecoveryLineIdentityUnreadableError ? [...error.markableExternalAsnIds] : []
}

export async function createMintsoftPurchaseOrderAsn(
  poId: unknown,
  input: unknown,
): Promise<{ success: boolean; error?: string; message?: string; externalAsnId?: string; shadowed?: boolean; markableAsnIds?: string[] }> {
  await requirePermission('purchasing.receive')

  const parsedId = MintsoftBindingDeleteSchema.safeParse(poId)
  if (!parsedId.success) {
    return { success: false, error: getValidationErrorMessage(parsedId.error) }
  }

  const parsedInput = MintsoftCreatePurchaseOrderAsnInputSchema.safeParse(input)
  if (!parsedInput.success) {
    return { success: false, error: getValidationErrorMessage(parsedInput.error) }
  }

  if (!await isIntegrationPluginEnabled('mintsoft')) {
    return { success: false, error: 'Mintsoft is disabled.' }
  }

  // THE PRODUCER SEAM of the ASN create, before the sync job, the reservation or anything else is written. An ASN is one of the
  // warehouse writes the ownership map hands to an operator by hand until the live phase. Shadowed (hold enforced, decision
  // SHADOW) nothing is reserved, claimed or sent, no WmsAsnMap row is made, a shadow record is kept, and the operator is told
  // that nothing was sent. It is a refusal with its own flag, never a failure and never a "created".
  const asnSeam = await mintsoftProducerSeam({
    operation: 'asn.create',
    subjectType: 'PurchaseOrder',
    subjectId: String(parsedId.data),
    payload: { kind: 'PurchaseOrder', id: parsedId.data, input: parsedInput.data },
    summary: { kind: 'PurchaseOrder' },
  })
  if (!asnSeam.proceed) {
    return { success: false, shadowed: true, error: asnSeam.notice }
  }

  // THE MINTSOFT SUPPLIER (o3d-qk7z0): a mapped supplier id goes on the ASN; with `mintsoft_asn_supplier_required` on, an unmapped supplier refuses the
  // create BEFORE any reservation (an operator task names the supplier to map). With the setting off an unmapped ASN is created exactly as before.
  const asnSupplier = await resolveAsnSupplier({ kind: 'PurchaseOrder', id: String(parsedId.data) })
  if (asnSupplier.kind === 'refuse') {
    return { success: false, error: asnSupplier.error }
  }
  const externalSupplierId = asnSupplier.kind === 'send' ? asnSupplier.externalSupplierId : null

  const data = parsedInput.data
  const eta = trimToNull(data.eta)
  let etaIso: string | null = null
  if (eta) {
    const parsedEta = new Date(eta)
    if (!Number.isFinite(parsedEta.getTime())) {
      return { success: false, error: 'Enter a valid ETA date.' }
    }
    etaIso = parsedEta.toISOString()
  }

  // THE CALLBACK URL IS NOT SENT ON THE ASN, AND NEVER WAS (o3d-vcw8, round 5). Mintsoft's API has no
  // CallbackUrl or AutoCallback field anywhere — the string "Callback" occurs zero times in its whole
  // document — so the booked-in callback is configured tenant-side in Mintsoft, not registered per ASN.
  // What this flag still governs is real: the webhook route verifies an HMAC with mintsoft_webhook_secret
  // and needs the public app URL to be reachable, so both must be set before an operator is told booked-in
  // callbacks are on; and the URL is recorded on the activity entry so it can be pasted into Mintsoft.
  // Correlation of a booked-in event is by externalAsnId in the payload, or by the ASN reference and the
  // item source line ids, read back over the sweep — never by a per-ASN URL. (No reference matching lives
  // in this action: it is all in findRecoverableMintsoftAsn, which the structural pin in
  // tests/mintsoft-asn-list-lookup.test.ts checks by counting reference-field names that appear here.)
  const autoCallback = data.autoCallback ?? true
  const [publicAppUrl, settings] = await Promise.all([
    getPublicAppUrl(),
    getMintsoftSettings(),
  ])

  if (autoCallback && !publicAppUrl) {
    return { success: false, error: 'Set the public app URL before enabling Mintsoft ASN callbacks.' }
  }

  if (autoCallback && !settings.mintsoft_webhook_secret.trim()) {
    return { success: false, error: 'Save a Mintsoft webhook secret before enabling ASN callbacks.' }
  }

  const callbackUrl = autoCallback
    ? `${publicAppUrl!.replace(/\/+$/, '')}/api/webhooks/mintsoft/asn-booked-in`
    : null

  const job = await db.wmsSyncJob.create({
    data: {
      connector: 'mintsoft',
      type: 'ASN_CREATE',
      status: 'RUNNING',
      startedAt: new Date(),
      triggeredBy: 'manual',
      summary: {
        poId: parsedId.data,
      } satisfies Prisma.InputJsonObject,
    },
    select: { id: true },
  })

  type ReservedAsnLine = {
    asnLineMapId: string
    sourceLineId: string
    productId: string
    sku: string
    /**
     * THE BRANDED READING, not a number (o3d-papk, as o3d-zzgp did for transfers). Only
     * lib/domain/inventory/po-line-landed-quantity.ts can produce one, so a reservation cannot be assembled from
     * `qty - qtyReceived`; it becomes a number exactly once, as the `quantity` on the wire, where the PO line is
     * not in scope to be subtracted.
     */
    outstanding: PurchaseOrderLineOutstandingQty
    externalProductId: string
  }

  type AsnReservation =
    | {
      kind: 'existing'
      asnMapId: string
      externalAsnId: string
      status: string
      lineCount: number
      warehouseCode: string | null
    }
    | {
      kind: 'pending'
      asnMapId: string
      poId: string
      warehouseCode: string
      externalWarehouseId: string
      reference: string
      supplierReference: string | null
      carrier: string | null
      eta: string | null
      packagingType: WmsAsnPackagingType | null
      packageCount: number | null
      lines: ReservedAsnLine[]
    }

  /** An operator-facing refusal, RETURNED so the reservation transaction commits first (o3d-papk, as o3d-zzgp r4). */
  type AsnReservationRefusal = { kind: 'refused'; error: string }

  type FinalizedAsnOutcome = {
    kind: 'existing' | 'recovered' | 'created'
    asnMapId: string
    externalAsnId: string
    status: string
    lineCount: number
    warehouseCode: string | null
    /**
     * ROUND 8: whether the WAREHOUSE says goods may already have been received against this ASN, so a
     * receipt reconciliation is owed. Only a remote read can answer it, which is why it is carried here
     * rather than re-derived from `status`: DELIVERED is recorded OPEN and still owes one.
     */
    receiptMayHaveHappened: boolean
    /** Mintsoft's own name for that status, for the operator-facing message. `null` for an `existing` ASN. */
    remoteStatusName: string | null
  }

  const pendingAsnPrefix = `pending:${parsedId.data}:`

  function buildPendingExternalAsnId(): string {
    return `${pendingAsnPrefix}${Date.now()}`
  }

  function mapCreatedMintsoftAsnLines(lines: ReservedAsnLine[], externalAsnId: string, createdAsn: {
    lines: Array<{
      externalLineId: string
      sourceLineId: string
      raw: Record<string, unknown> | null
    }>
  }) {
    const sourceLineMap = new Map(createdAsn.lines.map((line) => [line.sourceLineId, line]))
    const usedExternalLineIds = new Set<string>()

    return lines.map((line) => {
      const createdLine = sourceLineMap.get(line.sourceLineId)
      if (!createdLine) {
        throw new Error(`Mintsoft did not return a line mapping for PO line ${line.sourceLineId}.`)
      }
      if (usedExternalLineIds.has(createdLine.externalLineId)) {
        throw new Error(`Mintsoft returned duplicate ASN line id ${createdLine.externalLineId}.`)
      }
      usedExternalLineIds.add(createdLine.externalLineId)

      return {
        asnLineMapId: line.asnLineMapId,
        sourceLineId: line.sourceLineId,
        productId: line.productId,
        sku: line.sku,
        // OUTPUT BOUNDARY: this figure only goes into the sync-log payload.
        expectedQty: line.outstanding.ordinary.toNumber(),
        externalAsnLineId: createdLine.externalLineId,
        payload: createdLine.raw ?? null,
        externalAsnId,
      }
    })
  }

  /**
   * THE RULE FOR EVERY `throw` IN THIS TRANSACTION (o3d-zzgp round 4, carried to purchase orders by o3d-papk).
   * A throw inside a Prisma interactive transaction ROLLS BACK every write made before it, so a retirement of a
   * credited reservation followed by a thrown operator refusal would be undone and leave the reservation OPEN, still
   * an alignment candidate. An OPERATOR REFUSAL ("nothing outstanding", "not linked to a Mintsoft product") that can
   * run after a disposal write is therefore RETURNED as `{ kind: 'refused' }` and raised by the caller after the
   * commit; an INTEGRITY ABORT (a stored figure that disagrees with the one just written, a disposal that
   * contradicts the credit read under the same locks) is still THROWN and rolls back on purpose.
   *
   * Narrow by design: only exits that can follow a disposal write (or the stale-claim demotion) are converted.
   */
  async function reserveAsn(): Promise<AsnReservation | AsnReservationRefusal> {
    const refuse = (error: string): AsnReservationRefusal => ({ kind: 'refused', error })

    return db.$transaction(async (tx): Promise<AsnReservation | AsnReservationRefusal> => {
      await tx.$queryRaw`SELECT id FROM purchase_orders WHERE id = ${parsedId.data} FOR UPDATE`

      const po = await tx.purchaseOrder.findUnique({
        where: { id: parsedId.data },
        select: {
          id: true,
          reference: true,
          type: true,
          status: true,
          supplierRef: true,
          destinationWarehouseId: true,
          destinationWarehouse: {
            select: {
              code: true,
            },
          },
          lines: {
            orderBy: [{ sortOrder: 'asc' }, { id: 'asc' }],
            select: {
              id: true,
              productId: true,
              qty: true,
              qtyReceived: true,
              qtyReopened: true,
              qtyReplaced: true,
              qtyClosedShort: true,
              qtyClosedBilled: true,
              product: {
                select: {
                  sku: true,
                  wmsProductLinks: {
                    where: { connector: 'mintsoft' },
                    select: {
                      externalProductId: true,
                    },
                    take: 1,
                  },
                },
              },
            },
          },
        },
      })

      if (!po) {
        throw new Error('Purchase order not found.')
      }

      const reusableOpenAsn = await tx.wmsAsnMap.findFirst({
        where: {
          connector: 'mintsoft',
          sourceType: 'PURCHASE_ORDER',
          sourceId: po.id,
          closedAt: null,
          // NOT A CLAIM EITHER. A CREATE_IN_FLIGHT row is a create that is still running or whose process died, under a placeholder
          // id: reusing it would report success for an ASN nobody has confirmed, and the branch below would never run.
          status: {
            notIn: ['CREATE_PENDING', 'CREATE_IN_FLIGHT'],
          },
        },
        orderBy: [{ createdAt: 'desc' }],
        select: {
          id: true,
          externalAsnId: true,
          status: true,
          lines: {
            select: { id: true },
          },
        },
      })

      if (reusableOpenAsn) {
        return {
          kind: 'existing',
          asnMapId: reusableOpenAsn.id,
          externalAsnId: reusableOpenAsn.externalAsnId,
          status: reusableOpenAsn.status,
          lineCount: reusableOpenAsn.lines.length,
          warehouseCode: po.destinationWarehouse?.code ?? null,
        } satisfies AsnReservation
      }

      if (po.type !== 'GOODS') {
        throw new Error('Mintsoft ASNs are only available for goods purchase orders.')
      }

      if (!po.destinationWarehouseId || !po.destinationWarehouse) {
        throw new Error('This purchase order does not have a destination warehouse.')
      }

      if (!['PO_SENT', 'SHIPPED', 'PARTIALLY_RECEIVED'].includes(po.status)) {
        throw new Error('Mintsoft ASNs can only be created for sent purchase orders with outstanding goods.')
      }

      const binding = await tx.externalWmsBinding.findFirst({
        where: {
          connector: 'mintsoft',
          warehouseId: po.destinationWarehouseId,
          active: true,
          connection: {
            active: true,
          },
        },
        select: {
          externalWarehouseId: true,
        },
      })

      if (!binding) {
        throw new Error('Bind the destination warehouse to Mintsoft before creating an ASN.')
      }

      const inFlightAsn = await tx.wmsAsnMap.findFirst({
        where: {
          connector: 'mintsoft',
          sourceType: 'PURCHASE_ORDER',
          sourceId: po.id,
          closedAt: null,
          status: 'CREATE_IN_FLIGHT',
          externalAsnId: {
            startsWith: pendingAsnPrefix,
          },
        },
        orderBy: [{ updatedAt: 'desc' }],
        select: {
          id: true,
          updatedAt: true,
        },
      })

      if (inFlightAsn) {
        if (inFlightAsn.updatedAt > new Date(Date.now() - ASN_CREATE_IN_FLIGHT_GRACE_MS)) {
          throw new Error('Mintsoft ASN creation is already in progress for this purchase order.')
        }

        await tx.wmsAsnMap.update({
          where: { id: inFlightAsn.id },
          data: { status: 'CREATE_PENDING' },
        })
      }

      const pendingReservationWhere = {
        connector: 'mintsoft',
        closedAt: null,
        status: 'CREATE_PENDING',
        externalAsnId: {
          startsWith: pendingAsnPrefix,
        },
      } satisfies Prisma.WmsAsnMapWhereInput

      const pendingAsnHeader = await tx.wmsAsnMap.findFirst({
        where: {
          ...pendingReservationWhere,
          sourceType: 'PURCHASE_ORDER',
          sourceId: po.id,
        },
        orderBy: [{ createdAt: 'desc' }],
        select: { id: true },
      })

      // o3d-papk. Everything below decides from the reservation's CREDIT and then acts on it, so the credit is
      // read under the established locks — `purchase_orders` (held since the top of this transaction), then the
      // ASN header, then its line maps — and not from the discovery read above. This is the order every other
      // participant already takes (alignment 2b -> 3 -> 4, book-in 2b -> 3 -> 4), so it adds no cycle.
      let pendingAsn: LockedPendingAsnReservation | null = pendingAsnHeader
        ? await lockPendingAsnReservation(tx, {
            parent: { kind: 'PURCHASE_ORDER', id: po.id },
            asnMapId: pendingAsnHeader.id,
            reservationWhere: pendingReservationWhere,
          })
        : null

      // o3d-papk: THE ASN IS SIZED FROM THIS NUMBER AND IT GOES TO A LIVE WMS. It used to be `qty - qtyReceived`,
      // which ignores every unit the WMS stock-sync alignment has already brought into stock (that path credits
      // `wms_asn_line_maps.qtyAccountedViaSnapshot` and never writes `qtyReceived`), so a retry after a failed push
      // told Mintsoft to expect units already on its own shelves. Read under the purchase_orders lock above, from
      // `tx`, so a concurrent alignment cannot land between the lock and this read. The BRANDED value travels.
      const outstandingByPoLineId = await loadPurchaseOrderLineOutstandingQty(
        tx,
        po.lines.map((line) => ({ id: line.id, qty: line.qty, qtyReopened: line.qtyReopened, qtyReplaced: line.qtyReplaced, qtyClosedShort: line.qtyClosedShort, qtyClosedBilled: line.qtyClosedBilled, qtyReceived: line.qtyReceived, poStatus: po.status })),
      )
      const outstandingLines = po.lines
        .map((line) => ({
          sourceLineId: line.id,
          productId: line.productId,
          sku: line.product.sku,
          externalProductId: line.product.wmsProductLinks[0]?.externalProductId ?? null,
          outstanding: requirePoLineOutstandingQty(outstandingByPoLineId, line.id),
        }))
        .filter((line) => hasPoOrdinaryOutstandingQty(line.outstanding))
      const outstandingBySourceLineId = new Map(outstandingLines.map((line) => [line.sourceLineId, line]))
      // o3d-papk / o3d-67kw3: the manual receipts the line already holds that no ASN has reconciled, read under
      // the purchase_orders lock above. A row created or resized now is sized for what is outstanding AFTER
      // them, so they are stored on it and the book-in does not mistake them for receipts against THIS ASN.
      const manualBaselineByLineId = await loadUnreconciledManualReceiptQty(tx, 'PURCHASE_ORDER_LINE', po.lines)

      // o3d-papk (the transfer creator's o3d-zzgp round 2, HIGH-1 AND HIGH-2, one entity over). A CREATE_PENDING
      // reservation whose lines carry alignment credit cannot be re-used, because both things a retry did to it
      // were destructive: it DELETED the reservation when nothing was outstanding (cascading the credit rows that
      // are the only record the alignment landed those units), and it re-pointed the credited row's `expectedQty`
      // at the fresh figure (ten became four with six still credited, so the four fresh units would have been
      // read as already covered and added no stock). The credited reservation is RETIRED (closed, its expectation
      // shrunk to what it was credited, noted) and the outstanding remainder is reserved on a NEW ASN with a zero
      // credit, by falling through to the create path below.
      if (pendingAsn && pendingAsnReservationCarriesCredit(pendingAsn.lines)) {
        const outcome = await disposePendingAsnReservation(tx, {
          parent: { kind: 'PURCHASE_ORDER', id: po.id },
          asnMapId: pendingAsn.asnMapId,
          reservationWhere: pendingReservationWhere,
        })
        // The disposal re-reads under the same locks this transaction already holds, so it cannot see anything
        // but the credit the predicate just saw.
        if (outcome !== 'retired') {
          // INTEGRITY ABORT, rolls back on purpose: the disposal re-read the same locked rows and reached a
          // different verdict, so neither read is trustworthy.
          throw new Error(`A credited pending ASN reservation was ${outcome}, not retired (o3d-papk).`)
        }
        pendingAsn = null
      }

      if (pendingAsn) {
        const unmappedLine = outstandingLines.find((line) => !line.externalProductId)
        if (unmappedLine) {
          return refuse(`Outstanding SKU ${unmappedLine.sku} is not linked to a Mintsoft product.`)
        }

        if (outstandingLines.length === 0) {
          // Uncredited by the branch above, so there is no evidence to lose and this deletes. The disposal is
          // still the only route out, because the fact that makes the delete safe is re-read there under the
          // locks, and nowhere else.
          await disposePendingAsnReservation(tx, {
            parent: { kind: 'PURCHASE_ORDER', id: po.id },
            asnMapId: pendingAsn.asnMapId,
            reservationWhere: pendingReservationWhere,
          })
          // RETURNED, not thrown: the delete above (and any stale-claim demotion) must commit.
          return refuse('This purchase order has no outstanding quantity left to place on an ASN.')
        }

        // q66in.4.6: a retry may carry a NEW ETA — keep the watchdog anchored to
        // the value actually sent to the WMS, not the first attempt's.
        await tx.wmsAsnMap.update({
          where: { id: pendingAsn.asnMapId },
          data: { eta: etaIso ? new Date(etaIso) : null },
        })

        const pendingLineBySourceLineId = new Map(pendingAsn.lines.map((line) => [line.sourceLineId, line]))
        const activeSourceLineIds = outstandingLines.map((line) => line.sourceLineId)

        // A line drops out of the outstanding set BECAUSE something landed it, and the alignment lands units by
        // crediting these very columns — so this `deleteMany` was the per-line form of the same defect.
        //
        // THE LOCKS ARE THE FIX: this runs under the purchase-order, ASN header and line-map locks taken above,
        // after a credit re-read under them, and this branch is only entered when that re-read found no credit
        // anywhere on the reservation. The three zero-credit conditions are the BACKSTOP: they keep a row with
        // visible credit out of the delete if the locks were ever lost (see pending-asn-retirement.ts).
        await tx.wmsAsnLineMap.deleteMany({
          where: {
            asnMapId: pendingAsn.asnMapId,
            qtyAccountedViaSnapshot: 0,
            qtyAccountedViaReceipt: 0,
            lastProcessedReceivedQty: 0,
            ...(activeSourceLineIds.length > 0
              ? { sourceLineId: { notIn: activeSourceLineIds } }
              : {}),
          },
        })

        for (const outstandingLine of outstandingLines) {
          const existingLine = pendingLineBySourceLineId.get(outstandingLine.sourceLineId)
          if (existingLine) {
            await tx.wmsAsnLineMap.update({
              where: { id: existingLine.id },
              data: {
                productId: outstandingLine.productId,
                sku: outstandingLine.sku,
                expectedQty: outstandingLine.outstanding.ordinary.toNumber(),
                manualQtyBaseline: manualBaselineByLineId.get(outstandingLine.sourceLineId) ?? 0,
              },
            })
          } else {
            await tx.wmsAsnLineMap.create({
              data: {
                asnMapId: pendingAsn.asnMapId,
                externalAsnLineId: `pending:${outstandingLine.sourceLineId}`,
                sourceType: 'PURCHASE_ORDER_LINE',
                sourceLineId: outstandingLine.sourceLineId,
                productId: outstandingLine.productId,
                sku: outstandingLine.sku,
                expectedQty: outstandingLine.outstanding.ordinary.toNumber(),
                manualQtyBaseline: manualBaselineByLineId.get(outstandingLine.sourceLineId) ?? 0,
              },
            })
          }
        }

        const refreshedPendingAsn = await tx.wmsAsnMap.findUnique({
          where: { id: pendingAsn.asnMapId },
          select: {
            id: true,
            lines: {
              orderBy: [{ id: 'asc' }],
              select: {
                id: true,
                sourceLineId: true,
                productId: true,
                sku: true,
                expectedQty: true,
              },
            },
          },
        })

        if (!refreshedPendingAsn || refreshedPendingAsn.lines.length === 0) {
          // INTEGRITY ABORT, rolls back on purpose: the lines were written a moment ago in this transaction, so
          // an empty re-read means those writes did not land.
          throw new Error('This purchase order has no outstanding quantity left to place on an ASN.')
        }

        const pendingLines = refreshedPendingAsn.lines.map((line) => {
          const outstandingLine = outstandingBySourceLineId.get(line.sourceLineId)
          if (!outstandingLine?.externalProductId) {
            // INTEGRITY ABORT, rolls back on purpose: every outstanding line's link was checked and RETURNED as
            // a refusal above, so reaching this means the rows and the read disagree.
            throw new Error(`Outstanding SKU ${line.sku} is not linked to a Mintsoft product.`)
          }
          // The re-read is here to pick up the ids of rows created just above, so what it says about the
          // QUANTITY is checked against the branded reading rather than substituted for it.
          if (Number(line.expectedQty) !== outstandingLine.outstanding.ordinary.toNumber()) {
            // INTEGRITY ABORT, rolls back on purpose: the resize did not store what it wrote.
            throw new Error(
              `Mintsoft ASN line for PO line ${line.sourceLineId} stored ${Number(line.expectedQty)} `
              + `where the outstanding quantity is ${outstandingLine.outstanding.ordinary.toNumber()}.`,
            )
          }

          return {
            asnLineMapId: line.id,
            sourceLineId: line.sourceLineId,
            productId: line.productId,
            sku: line.sku,
            outstanding: outstandingLine.outstanding,
            externalProductId: outstandingLine.externalProductId,
          } satisfies ReservedAsnLine
        })

        return {
          kind: 'pending',
          asnMapId: refreshedPendingAsn.id,
          poId: po.id,
          warehouseCode: po.destinationWarehouse.code,
          externalWarehouseId: binding.externalWarehouseId,
          reference: po.reference,
          supplierReference: trimToNull(data.supplierReference) ?? trimToNull(po.supplierRef),
          carrier: trimToNull(data.carrier),
          eta: etaIso,
          packagingType: data.packagingType ?? null,
          packageCount: data.packageCount ?? null,
          lines: pendingLines,
        } satisfies AsnReservation
      }

      if (outstandingLines.length === 0) {
        // RETURNED, not thrown: a retirement or a stale-claim demotion made above in this transaction must commit.
        return refuse('This purchase order has no outstanding quantity left to place on an ASN.')
      }

      const unmappedLine = outstandingLines.find((line) => !line.externalProductId)
      if (unmappedLine) {
        return refuse(`Outstanding SKU ${unmappedLine.sku} is not linked to a Mintsoft product.`)
      }

      const asnMap = await tx.wmsAsnMap.create({
        data: {
          connector: 'mintsoft',
          externalAsnId: buildPendingExternalAsnId(),
          sourceType: 'PURCHASE_ORDER',
          sourceId: po.id,
          warehouseId: po.destinationWarehouseId,
          status: 'CREATE_PENDING',
          // q66in.4.6: the watchdog's overdue-ASN SLO anchors on the ETA.
          eta: etaIso ? new Date(etaIso) : null,
          lines: {
            create: outstandingLines.map((line) => ({
              externalAsnLineId: `pending:${line.sourceLineId}`,
              sourceType: 'PURCHASE_ORDER_LINE',
              sourceLineId: line.sourceLineId,
              productId: line.productId,
              sku: line.sku,
              expectedQty: line.outstanding.ordinary.toNumber(),
              manualQtyBaseline: manualBaselineByLineId.get(line.sourceLineId) ?? 0,
            })),
          },
        },
        select: {
          id: true,
          lines: {
            orderBy: [{ id: 'asc' }],
            select: {
              id: true,
              sourceLineId: true,
              productId: true,
              sku: true,
              expectedQty: true,
            },
          },
        },
      })

      return {
        kind: 'pending',
        asnMapId: asnMap.id,
        poId: po.id,
        warehouseCode: po.destinationWarehouse.code,
        externalWarehouseId: binding.externalWarehouseId,
        reference: po.reference,
        supplierReference: trimToNull(data.supplierReference) ?? trimToNull(po.supplierRef),
        carrier: trimToNull(data.carrier),
        eta: etaIso,
        packagingType: data.packagingType ?? null,
        packageCount: data.packageCount ?? null,
        // Paired by `sourceLineId`, not by array index: the rows come back ordered by cuid while the outstanding
        // lines are in PO-line order. The branded outstanding quantity travels with the pair.
        lines: asnMap.lines.map((line) => {
          const outstandingLine = outstandingBySourceLineId.get(line.sourceLineId)
          if (!outstandingLine?.externalProductId) {
            // INTEGRITY ABORT, rolls back on purpose: every outstanding line's link was checked and RETURNED as
            // a refusal above, so reaching this means the rows and the read disagree.
            throw new Error(`Outstanding SKU ${line.sku} is not linked to a Mintsoft product.`)
          }
          return {
            asnLineMapId: line.id,
            sourceLineId: line.sourceLineId,
            productId: line.productId,
            sku: line.sku,
            outstanding: outstandingLine.outstanding,
            externalProductId: outstandingLine.externalProductId,
          } satisfies ReservedAsnLine
        }),
      } satisfies AsnReservation
    }, { maxWait: 5000, timeout: 30000 })
  }

  async function revalidatePendingReservation(
    reservation: Extract<AsnReservation, { kind: 'pending' }>,
    options: { stampRemoteAttempt?: boolean } = {},
  ): Promise<string | null> {
    return db.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM purchase_orders WHERE id = ${reservation.poId} FOR UPDATE`

      // Before any remote lookup (duplicate recovery) the reservation is stamped as having touched the warehouse, under the SAME
      // purchase_orders lock the comparison below reads under. A manual receipt either committed before this lock (the comparison
      // sees it and the recovery is refused) or starts after it and meets the stamp (po-receipt-asn-guard refuses it), so it can no
      // longer slip in during the lookup and be missed by the recovery's finalize. Only an open, unstamped row is stamped.
      if (options.stampRemoteAttempt === true) {
        await tx.wmsAsnMap.updateMany({
          where: { id: reservation.asnMapId, closedAt: null, remoteCreateAttemptedAt: null },
          data: { remoteCreateAttemptedAt: new Date() },
        })
      }

      const po = await tx.purchaseOrder.findUnique({
        where: { id: reservation.poId },
        select: {
          id: true,
          status: true,
          lines: {
            select: {
              id: true,
              qty: true,
              qtyReceived: true,
              qtyReopened: true,
              qtyReplaced: true,
              qtyClosedShort: true,
              qtyClosedBilled: true,
            },
          },
        },
      })

      if (!po) {
        return 'Purchase order no longer exists.'
      }

      // o3d-papk: MUST use the same definition as `reserveAsn` above. If these two disagree the revalidation
      // refuses every create with "Outstanding quantities changed after reservation" — and if both used
      // `qty - qtyReceived` they agree on the wrong number, which is how an over-sized ASN gets through.
      const outstandingByPoLineId = await loadPurchaseOrderLineOutstandingQty(
        tx,
        po.lines.map((line) => ({ id: line.id, qty: line.qty, qtyReopened: line.qtyReopened, qtyReplaced: line.qtyReplaced, qtyClosedShort: line.qtyClosedShort, qtyClosedBilled: line.qtyClosedBilled, qtyReceived: line.qtyReceived, poStatus: po.status })),
      )
      // Branded on both sides: this map holds the readings the module produced, and the comparison below is
      // `poOrdinaryOutstandingQtyEquals`, so neither side of the check that gates a push to a live warehouse can be a
      // hand-computed number.
      const outstandingBySourceLineId = new Map<string, PurchaseOrderLineOutstandingQty>()
      for (const line of po.lines) {
        const outstanding = requirePoLineOutstandingQty(outstandingByPoLineId, line.id)
        if (hasPoOrdinaryOutstandingQty(outstanding)) {
          outstandingBySourceLineId.set(line.id, outstanding)
        }
      }

      if (outstandingBySourceLineId.size !== reservation.lines.length) {
        return 'Outstanding quantities changed after reservation.'
      }

      for (const reservedLine of reservation.lines) {
        const currentOutstanding = outstandingBySourceLineId.get(reservedLine.sourceLineId)
        if (!currentOutstanding || !poOrdinaryOutstandingQtyEquals(currentOutstanding, reservedLine.outstanding)) {
          return 'Outstanding quantities changed after reservation.'
        }
      }

      return null
    }, { maxWait: 5000, timeout: 15000 })
  }

  async function findExistingRemoteAsn(reservation: Extract<AsnReservation, { kind: 'pending' }>) {
    // o3d-bhvu: the COMPLETE list or a throw (which the catch below turns into a failed attempt that
    // creates nothing) — never a partial list read as "no such ASN", which would create a duplicate. Read
    // across the whole tenant (review M3): an ASN an earlier attempt created while the binding pointed at
    // another warehouse must still be found; findRecoverableMintsoftAsn then refuses it by name rather than
    // adopting it or creating a second one.
    const lookupStartedAt = new Date()
    const remoteAsns = await fetchMintsoftAsnsForDuplicateRecovery()
    const found = findRecoverableMintsoftAsn(remoteAsns, {
      reference: reservation.reference,
      externalWarehouseId: reservation.externalWarehouseId,
      // OUTPUT BOUNDARY: matching a remote ASN's quantities against the reservation (o3d-papk: the branded
      // outstanding reading becomes a plain number here, and only here).
      lines: reservation.lines.map((line) => ({ sourceLineId: line.sourceLineId, expectedQty: line.outstanding.ordinary.toNumber() })),
      // o3d-bhvu round 7 / o3d-54al: an ASN IMS has ALREADY MAPPED is a partial it recorded, not what a lost
      // create left behind, and that is the only thing that tells the two apart.
      mapKnowledge: await readMintsoftAsnMapKnowledge(remoteAsns),
      // Warehouse-made ASNs an operator ruled out for THIS source.
      foreignExternalAsnIds: await readMintsoftForeignAsnIds('PURCHASE_ORDER', String(parsedId.data)),
    })
    // The complete list proved no ASN of ours is there (or adopted one): an earlier push for this source that was started before this lookup did not land.
    await resolveMintsoftAsnPushAttempts('PURCHASE_ORDER', String(parsedId.data), lookupStartedAt)
    return found
  }

  async function claimPendingAsnCreation(asnMapId: string): Promise<boolean> {
    const claimed = await db.wmsAsnMap.updateMany({
      where: {
        id: asnMapId,
        status: 'CREATE_PENDING',
        // o3d-papk: a RETIRED reservation keeps status CREATE_PENDING (retirement sets closedAt only), so without
        // this a retired row could be claimed and pushed, and finalize would then reopen it. One atomic conditional
        // UPDATE: no lock needed, it neither deletes nor changes credit.
        closedAt: null,
      },
      data: {
        status: 'CREATE_IN_FLIGHT',
        // Durable, never cleared: a stale in-flight row is demoted to CREATE_PENDING later, and a manual receipt must still
        // be refused for it (po-receipt-asn-guard) because the warehouse may already hold the ASN.
        remoteCreateAttemptedAt: new Date(),
      },
    })

    return claimed.count === 1
  }

  /**
   * o3d-papk (the transfer creator's o3d-zzgp round 3, one entity over). This runs when the revalidation finds the
   * outstanding quantities have moved since the reservation — and an interleaving WMS alignment, or a manual
   * receipt after one, is WHAT MOVES THEM. It used to be one unlocked autocommit `deleteMany` that cascaded the
   * very credit rows the alignment had just written. The reservation is now disposed of in ONE transaction that
   * takes `purchase_orders` -> `wms_asn_maps` -> `wms_asn_line_maps` before it reads anything: retired when it
   * holds credit, deleted only when it holds none.
   */
  async function discardPendingReservation(
    reservation: Extract<AsnReservation, { kind: 'pending' }>,
  ): Promise<void> {
    await db.$transaction(async (tx) => {
      await disposePendingAsnReservation(tx, {
        parent: { kind: 'PURCHASE_ORDER', id: reservation.poId },
        asnMapId: reservation.asnMapId,
        // ONLY AN UNCLAIMED, OPEN reservation (o3d-papk, Codex round 2). The claim moves a row to
        // CREATE_IN_FLIGHT, and a request that has claimed it is about to push it to the warehouse and finalize
        // it: another request whose revalidation failed must not retire (or delete) that row from under it. A row
        // that does not match is `absent` here and left alone.
        reservationWhere: {
          connector: 'mintsoft',
          status: 'CREATE_PENDING',
          closedAt: null,
          externalAsnId: {
            startsWith: pendingAsnPrefix,
          },
        },
      })
    }, { maxWait: 5000, timeout: 15000 })
  }

  async function finalizePendingAsn(
    reservation: Extract<AsnReservation, { kind: 'pending' }>,
    createdAsn: {
      externalAsnId: string
      status: string | null
      lines: Array<{
        externalLineId: string
        sourceLineId: string
        raw: Record<string, unknown> | null
      }>
    },
    kind: 'recovered' | 'created',
  ): Promise<FinalizedAsnOutcome> {
    // ROUND 8, BEFORE ANY WRITE: a status IMS cannot interpret refuses here, so nothing is recorded about
    // an ASN whose receipt state is unknown. `requireMintsoftWireAsnReceiptState` has no permissive
    // default, and (round 9) resolves Mintsoft's vocabulary only.
    const receiptState = requireMintsoftWireAsnReceiptState(createdAsn)
    const mappedLines = mapCreatedMintsoftAsnLines(reservation.lines, createdAsn.externalAsnId, createdAsn)

    return db.$transaction(async (tx) => {
      // STEP 2b THEN STEP 3 (o3d-papk). This used to lock the header alone. The conflict branch below disposes of
      // the reservation, and the disposal takes the purchase-order lock before it reads any credit — taking it
      // there, after this header lock, would be the step-3-before-step-2 inversion the global order exists to
      // forbid. So the order comes first here, and the header second, as they do on every other path.
      await lockPurchaseOrders(tx, [reservation.poId])
      await lockWmsAsnMaps(tx, [reservation.asnMapId])

      const conflictingAsn = await tx.wmsAsnMap.findUnique({
        where: {
          connector_externalAsnId: {
            connector: 'mintsoft',
            externalAsnId: createdAsn.externalAsnId,
          },
        },
        select: {
          id: true,
          externalAsnId: true,
          status: true,
          lines: {
            select: { id: true },
          },
        },
      })

      // COMPARE-AND-SET (o3d-papk, Codex round 2). Under the purchase-order and header locks, BEFORE any write: this
      // is still the reservation this request reserved (open, in the status its own step left it in, the same
      // lines carrying the same quantities). Otherwise fail closed, and say which remote ASN was left behind.
      await assertPendingAsnReservationStillOurs(tx, {
        parent: { kind: 'PURCHASE_ORDER', id: reservation.poId },
        asnMapId: reservation.asnMapId,
        expectedStatus: kind === 'created' ? 'CREATE_IN_FLIGHT' : 'CREATE_PENDING',
        lines: reservation.lines.map((line) => ({ asnLineMapId: line.asnLineMapId, expectedQty: line.outstanding.ordinary.toNumber() })),
        remoteExternalAsnId: createdAsn.externalAsnId,
        alreadyRecorded: Boolean(conflictingAsn && conflictingAsn.id !== reservation.asnMapId),
      })

      if (conflictingAsn && conflictingAsn.id !== reservation.asnMapId) {
        // Same rule as everywhere else on this path: the superseded reservation may be deleted only while it
        // holds no credit. A concurrent alignment can have credited it between the reservation and this point —
        // its lines are candidates for exactly as long as `closedAt` is null. Decided under the purchase-order,
        // header and line locks, in this transaction.
        await disposePendingAsnReservation(tx, {
          parent: { kind: 'PURCHASE_ORDER', id: reservation.poId },
          asnMapId: reservation.asnMapId,
        })

        return {
          kind: 'existing',
          asnMapId: conflictingAsn.id,
          externalAsnId: conflictingAsn.externalAsnId,
          status: conflictingAsn.status,
          lineCount: conflictingAsn.lines.length,
          warehouseCode: reservation.warehouseCode,
          // An ASN IMS ALREADY HELD a row for. Nothing remote was read about it here, so nothing is
          // claimed about its receipt: it keeps whatever reconciliation it already had, and the
          // `existing` arm never reached the replay/recheck block in the first place.
          receiptMayHaveHappened: false,
          remoteStatusName: null,
        } satisfies FinalizedAsnOutcome
      }

      await tx.wmsAsnMap.update({
        where: { id: reservation.asnMapId },
        data: {
          externalAsnId: createdAsn.externalAsnId,
          status: receiptState.wmsStatus,
          // NOT `new Date()` FOR A BOOKED-IN ASN (round 8). `closedAt` does not mean "the warehouse has
          // finished with it", it means the receipt is ACCOUNTED FOR: it removes the ASN from the
          // alignment's candidate query (`asn.closedAt IS NULL`), from the overdue-ASN watchdog and from
          // the post-maintenance recheck sweep. Setting it on the strength of the warehouse's status,
          // before any receipt has been applied, would close the very populations that would otherwise
          // catch the missing stock. The booked-in service sets it, from the quantities it really booked in.
          // INVARIANT: BOOKED_IN written here means "the warehouse says so", NOT "IMS has the receipt". It stays
          // in the incoming-stock arm while closedAt is null (lib/domain/wms/asn-awaiting-units.ts); keep it null.
          closedAt: null,
        },
      })

      for (const line of mappedLines) {
        await tx.wmsAsnLineMap.update({
          where: { id: line.asnLineMapId },
          data: {
            externalAsnLineId: line.externalAsnLineId,
          },
        })
      }

      await tx.wmsSyncLog.createMany({
        data: mappedLines.map((line) => ({
          jobId: job.id,
          sku: line.sku,
          productId: line.productId,
          action: kind === 'recovered' ? 'asn_line_reconciled' : 'asn_line_mapped',
          reason: kind === 'recovered'
            ? `Recovered purchase order line ${line.sourceLineId} from existing Mintsoft ASN ${line.externalAsnId}`
            : `Mapped purchase order line ${line.sourceLineId} into Mintsoft ASN ${line.externalAsnId}`,
          payload: toJsonValue({
            sourceLineId: line.sourceLineId,
            externalAsnLineId: line.externalAsnLineId,
            expectedQty: line.expectedQty,
            response: line.payload,
          }) as Prisma.InputJsonValue,
        })),
      })

      return {
        kind,
        asnMapId: reservation.asnMapId,
        externalAsnId: createdAsn.externalAsnId,
        status: receiptState.wmsStatus,
        lineCount: mappedLines.length,
        warehouseCode: reservation.warehouseCode,
        receiptMayHaveHappened: receiptState.receiptMayHaveHappened,
        remoteStatusName: receiptState.statusName,
      } satisfies FinalizedAsnOutcome
    }, { maxWait: 5000, timeout: 30000 })
  }

  // The row THIS request claimed, if it got that far. The catch below demotes only that row: it used to demote EVERY
  // in-flight pending row of the parent, so a request that failed for its own reasons (a revalidation mismatch) put
  // ANOTHER request's claimed row back to CREATE_PENDING while that request was still pushing it (o3d-papk round 2).
  let claimedAsnMapId: string | null = null

  try {
    const connector = getWmsConnector('mintsoft')
    const reserved = await reserveAsn()
    // Raised HERE, after the reservation transaction has committed, so a retirement it made is kept (o3d-papk,
    // as o3d-zzgp r4). The catch below records it as before.
    if (reserved.kind === 'refused') {
      throw new Error(reserved.error)
    }
    const reservation = reserved
    let outcome: FinalizedAsnOutcome
    let replayWarning: string | null = null

    if (reservation.kind === 'existing') {
      outcome = { ...reservation, receiptMayHaveHappened: false, remoteStatusName: null }
    } else {
      // The lookup below may adopt an ASN the warehouse already holds, so the reservation is stamped (and its outstanding quantities
      // re-read) under the purchase_orders lock FIRST: a manual receipt that landed since the reservation was sized discards it
      // for a retry instead of being finalized over; one that arrives later is refused by the stamp.
      const preLookupMismatch = await revalidatePendingReservation(reservation, { stampRemoteAttempt: true })
      if (preLookupMismatch) {
        await discardPendingReservation(reservation)
        throw new Error(`${preLookupMismatch} Please retry creating the Mintsoft ASN.`)
      }
      const recoveredAsn = await findExistingRemoteAsn(reservation)
      if (recoveredAsn) {
        outcome = await finalizePendingAsn(reservation, recoveredAsn, 'recovered')
      } else {
        const mismatch = await revalidatePendingReservation(reservation)
        if (mismatch) {
          await discardPendingReservation(reservation)
          throw new Error(`${mismatch} Please retry creating the Mintsoft ASN.`)
        }

        const claimed = await claimPendingAsnCreation(reservation.asnMapId)
        if (!claimed) {
          throw new Error('Mintsoft ASN creation is already in progress for this purchase order.')
        }
        claimedAsnMapId = reservation.asnMapId

        const recheckedMismatch = await revalidatePendingReservation(reservation)
        if (recheckedMismatch) {
          await discardPendingReservation(reservation)
          throw new Error(`${recheckedMismatch} Please retry creating the Mintsoft ASN.`)
        }

        // THE DURABLE "A PUSH WAS SENT" RECORD, written before the push and failing closed (a throw here sends nothing): it outlives the
        // reservation (discard or retirement), unlike a row on `wms_asn_maps`, and is what stops an operator marking a warehouse ASN as
        // foreign while this push may have landed as it.
        await recordMintsoftAsnPushAttempt('PURCHASE_ORDER', String(parsedId.data))
        const createdAsn = await connector.createAsn({
          externalWarehouseId: reservation.externalWarehouseId,
          reference: reservation.reference,
          supplierReference: reservation.supplierReference,
          externalSupplierId,
          carrier: reservation.carrier,
          eta: reservation.eta,
          packagingType: reservation.packagingType,
          packageCount: reservation.packageCount,
          lines: reservation.lines.map((line) => ({
            sourceLineId: line.sourceLineId,
            externalProductId: line.externalProductId,
            sku: line.sku,
            // THE OUTPUT BOUNDARY, and the only conversion to a number on this path: what a LIVE warehouse is told to
            // expect (o3d-papk). Ordinary units only; a supplier replacement is never announced.
            quantity: line.outstanding.ordinary.toNumber(),
          })),
        }, asnSeam.clearance)

        outcome = await finalizePendingAsn(reservation, createdAsn, 'created')
      }
    }

    await resolveMintsoftAsnPushAttempts('PURCHASE_ORDER', String(parsedId.data))

    await db.wmsSyncJob.update({
      where: { id: job.id },
      data: {
        status: 'SUCCEEDED',
        finishedAt: new Date(),
        totalChecked: outcome.lineCount,
        matched: outcome.lineCount,
        summary: {
          poId: parsedId.data,
          asnMapId: outcome.asnMapId,
          externalAsnId: outcome.externalAsnId,
          status: outcome.status,
          existing: outcome.kind === 'existing',
          recovered: outcome.kind === 'recovered',
        } satisfies Prisma.InputJsonObject,
      },
    })

    if (outcome.kind === 'created' || outcome.kind === 'recovered') {
      await logActivity({
        entityType: 'SYNC',
        entityId: outcome.asnMapId,
        tag: 'sync',
        action: outcome.kind === 'recovered' ? 'mintsoft_asn_recovered' : 'mintsoft_asn_created',
        description: outcome.kind === 'recovered'
          ? `Recovered Mintsoft ASN ${outcome.externalAsnId} for purchase order ${parsedId.data}`
          : `Created Mintsoft ASN ${outcome.externalAsnId} for purchase order ${parsedId.data}`,
        metadata: {
          poId: parsedId.data,
          externalAsnId: outcome.externalAsnId,
          warehouseCode: outcome.warehouseCode,
          lineCount: outcome.lineCount,
          callbackUrl,
          autoCallback,
        },
      })
      await recordWmsMutationEvent({
        connector: 'mintsoft', direction: 'OUTBOUND', action: 'asn_create', outcome: 'SUCCEEDED',
        entityType: 'ASN', entityId: outcome.asnMapId, externalId: outcome.externalAsnId, jobId: job.id,
        summary: `${outcome.kind === 'recovered' ? 'Recovered' : 'Created'} Mintsoft ASN ${outcome.externalAsnId} for purchase order ${parsedId.data}`,
        after: {
          warehouseCode: outcome.warehouseCode,
          kind: outcome.kind,
          lineCount: outcome.lineCount,
          ...('lines' in reservation
            ? {
                reference: reservation.reference,
                eta: reservation.eta ?? null,
                carrier: reservation.carrier ?? null,
                lines: reservation.lines.map((line) => ({ sku: line.sku, quantity: line.outstanding.ordinary.toNumber() })),
              }
            : {}),
        },
      })

      if (outcome.receiptMayHaveHappened) {
        // ROUND 8: the warehouse says goods may already have been received against this ASN, so the
        // reconstruction of the trigger is what is owed — not a replay of rows a lost callback never wrote.
        replayWarning = await reconcileMintsoftAsnReceiptAfterMapping(outcome, { poId: parsedId.data })
      } else {
        try {
          await replayMintsoftBookedInEventsForAsn(outcome.externalAsnId)
        } catch (error) {
          console.error(error)
          replayWarning = 'Mintsoft booked-in replay did not complete immediately; the webhook sweeper will retry pending events.'
          await logActivity({
            entityType: 'SYNC',
            entityId: outcome.asnMapId,
            tag: 'sync',
            action: 'mintsoft_asn_replay_deferred',
            level: 'WARNING',
            description: `Deferred booked-in replay for Mintsoft ASN ${outcome.externalAsnId}`,
            metadata: {
              poId: parsedId.data,
              externalAsnId: outcome.externalAsnId,
              error: error instanceof Error ? error.message : 'Unknown replay error',
            },
          })
        }
      }
    }

    // o3d-gwh4: an `existing` row left BOOKED_IN with closedAt still NULL is the state a failed booked-in reconciliation leaves (the row is
    // kept mapped on purpose so no duplicate goes out). Pressing create again must RETRY that reconciliation, not report "already exists".
    // This never creates an ASN: it re-reads the ASN IMS already holds and re-drives the booked-in recheck for it.
    if (outcome.kind === 'existing' && outcome.status === 'BOOKED_IN') {
      replayWarning = await reconcileMintsoftAsnReceiptAfterMapping(
        { ...outcome, remoteStatusName: 'booked in' },
        { poId: parsedId.data },
      )
    }

    revalidatePath('/purchase-orders')
    revalidatePath(`/purchase-orders/${parsedId.data}`)
    revalidatePath('/sync')

    return {
      success: true,
      externalAsnId: outcome.externalAsnId,
      message:
        outcome.kind === 'existing'
          ? `Mintsoft ASN ${outcome.externalAsnId} already exists for this purchase order.${replayWarning ? ` ${replayWarning}` : ''}`
          : outcome.kind === 'recovered'
            ? `Recovered Mintsoft ASN ${outcome.externalAsnId}.${replayWarning ? ` ${replayWarning}` : ''}`
            : `Created Mintsoft ASN ${outcome.externalAsnId}.${replayWarning ? ` ${replayWarning}` : ''}`,
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Failed to create Mintsoft ASN.'
    // ROUND 6, CODEX HIGH 1: a create Mintsoft accepted but IMS could not verify leaves an ASN AT THE
    // WAREHOUSE that nothing here recorded. Its id is the operator's only handle on it, so it is retained
    // where it can be queried afterwards — the failed job's summary and an activity entry — rather than
    // only inside an error string. Nothing is adopted or retried on it here: the matcher in the connector
    // is what looks an existing ASN up, by the reference and the item source line ids.
    // o3d-0xspr: MintsoftAsnStatusUnreadableError carries the id of an ASN that EXISTS at the warehouse and was
    // not recorded, exactly as the verification error does, so it is retained the same way.
    // o3d-papk (round 2): a finalize that failed closed carries the id of the ASN the warehouse DID create, for the same
    // reason — unless IMS already holds a record for it.
    const unrecordedExternalAsnId = error instanceof MintsoftAsnCreateVerificationError || error instanceof MintsoftAsnStatusUnreadableError
      ? error.externalAsnId
      : error instanceof PendingAsnFinalizationConflictError && !error.alreadyRecorded
        ? error.externalAsnId
        : null

    if (claimedAsnMapId) {
      await db.wmsAsnMap.updateMany({
        where: {
          id: claimedAsnMapId,
          connector: 'mintsoft',
          sourceType: 'PURCHASE_ORDER',
          sourceId: parsedId.data,
          status: 'CREATE_IN_FLIGHT',
          externalAsnId: {
            startsWith: pendingAsnPrefix,
          },
        },
        data: {
          status: 'CREATE_PENDING',
        },
      })
    }

    await db.wmsSyncJob.update({
      where: { id: job.id },
      data: {
        status: 'FAILED',
        finishedAt: new Date(),
        errors: 1,
        summary: {
          poId: parsedId.data,
          error: message,
          ...(unrecordedExternalAsnId ? { unrecordedExternalAsnId } : {}),
        } satisfies Prisma.InputJsonObject,
      },
    })

    await recordUnverifiedMintsoftAsnCreate(job.id, unrecordedExternalAsnId, message, { poId: parsedId.data })

    return {
      success: false,
      error: message,
      ...(markableAsnIdsFromError(error).length > 0 ? { markableAsnIds: markableAsnIdsFromError(error) } : {}),
    }
  }
}

export async function createMintsoftTransferAsn(
  transferId: unknown,
  input: unknown,
): Promise<{ success: boolean; error?: string; message?: string; externalAsnId?: string; shadowed?: boolean; markableAsnIds?: string[] }> {
  await requirePermission('stock_control.transfer')

  const parsedId = MintsoftBindingDeleteSchema.safeParse(transferId)
  if (!parsedId.success) {
    return { success: false, error: getValidationErrorMessage(parsedId.error) }
  }

  const parsedInput = MintsoftCreatePurchaseOrderAsnInputSchema.safeParse(input)
  if (!parsedInput.success) {
    return { success: false, error: getValidationErrorMessage(parsedInput.error) }
  }

  // A transfer booked without a goods-in notice (units already in the warehouse) never raises an ASN; checked before anything is reserved.
  if ((await findSkipWmsGoodsInTransferIds(db, [parsedId.data])).has(parsedId.data)) {
    return { success: false, error: SKIP_WMS_GOODS_IN_ASN_REFUSAL }
  }

  if (!await isIntegrationPluginEnabled('mintsoft')) {
    return { success: false, error: 'Mintsoft is disabled.' }
  }

  // THE PRODUCER SEAM of the ASN create, before the sync job, the reservation or anything else is written. An ASN is one of the
  // warehouse writes the ownership map hands to an operator by hand until the live phase. Shadowed (hold enforced, decision
  // SHADOW) nothing is reserved, claimed or sent, no WmsAsnMap row is made, a shadow record is kept, and the operator is told
  // that nothing was sent. It is a refusal with its own flag, never a failure and never a "created".
  const asnSeam = await mintsoftProducerSeam({
    operation: 'asn.create',
    subjectType: 'Transfer',
    subjectId: String(parsedId.data),
    payload: { kind: 'Transfer', id: parsedId.data, input: parsedInput.data },
    summary: { kind: 'Transfer' },
  })
  if (!asnSeam.proceed) {
    return { success: false, shadowed: true, error: asnSeam.notice }
  }

  // THE MINTSOFT SUPPLIER (o3d-qk7z0): a mapped supplier id goes on the ASN; with `mintsoft_asn_supplier_required` on, an unmapped supplier refuses the
  // create BEFORE any reservation (an operator task names the supplier to map). With the setting off an unmapped ASN is created exactly as before.
  const asnSupplier = await resolveAsnSupplier({ kind: 'Transfer', id: String(parsedId.data) })
  if (asnSupplier.kind === 'refuse') {
    return { success: false, error: asnSupplier.error }
  }
  const externalSupplierId = asnSupplier.kind === 'send' ? asnSupplier.externalSupplierId : null

  const data = parsedInput.data
  const eta = trimToNull(data.eta)
  let etaIso: string | null = null
  if (eta) {
    const parsedEta = new Date(eta)
    if (!Number.isFinite(parsedEta.getTime())) {
      return { success: false, error: 'Enter a valid ETA date.' }
    }
    etaIso = parsedEta.toISOString()
  }

  // THE CALLBACK URL IS NOT SENT ON THE ASN, AND NEVER WAS (o3d-vcw8, round 5). Mintsoft's API has no
  // CallbackUrl or AutoCallback field anywhere — the string "Callback" occurs zero times in its whole
  // document — so the booked-in callback is configured tenant-side in Mintsoft, not registered per ASN.
  // What this flag still governs is real: the webhook route verifies an HMAC with mintsoft_webhook_secret
  // and needs the public app URL to be reachable, so both must be set before an operator is told booked-in
  // callbacks are on; and the URL is recorded on the activity entry so it can be pasted into Mintsoft.
  // Correlation of a booked-in event is by externalAsnId in the payload, or by the ASN reference and the
  // item source line ids, read back over the sweep — never by a per-ASN URL. (No reference matching lives
  // in this action: it is all in findRecoverableMintsoftAsn, which the structural pin in
  // tests/mintsoft-asn-list-lookup.test.ts checks by counting reference-field names that appear here.)
  const autoCallback = data.autoCallback ?? true
  const [publicAppUrl, settings] = await Promise.all([
    getPublicAppUrl(),
    getMintsoftSettings(),
  ])

  if (autoCallback && !publicAppUrl) {
    return { success: false, error: 'Set the public app URL before enabling Mintsoft ASN callbacks.' }
  }

  if (autoCallback && !settings.mintsoft_webhook_secret.trim()) {
    return { success: false, error: 'Save a Mintsoft webhook secret before enabling ASN callbacks.' }
  }

  const callbackUrl = autoCallback
    ? `${publicAppUrl!.replace(/\/+$/, '')}/api/webhooks/mintsoft/asn-booked-in`
    : null

  const job = await db.wmsSyncJob.create({
    data: {
      connector: 'mintsoft',
      type: 'ASN_CREATE',
      status: 'RUNNING',
      startedAt: new Date(),
      triggeredBy: 'manual',
      summary: {
        transferId: parsedId.data,
      } satisfies Prisma.InputJsonObject,
    },
    select: { id: true },
  })

  type ReservedAsnLine = {
    asnLineMapId: string
    sourceLineId: string
    productId: string
    sku: string
    /**
     * THE BRANDED READING, not a number (o3d-zzgp round 2, Codex MEDIUM). Only
     * lib/domain/inventory/transfer-landed-quantity.ts can produce one, so a
     * reservation cannot be assembled from `qty − qtyReceived`; it becomes a number
     * exactly once, as the `quantity` on the wire, where the transfer line is not in
     * scope to be subtracted.
     */
    outstanding: TransferLineOutstandingQty
    externalProductId: string
  }

  type AsnReservation =
    | {
      kind: 'existing'
      asnMapId: string
      externalAsnId: string
      status: string
      lineCount: number
      warehouseCode: string | null
    }
    | {
      kind: 'pending'
      asnMapId: string
      transferId: string
      warehouseCode: string
      externalWarehouseId: string
      reference: string
      supplierReference: string | null
      carrier: string | null
      eta: string | null
      packagingType: WmsAsnPackagingType | null
      packageCount: number | null
      lines: ReservedAsnLine[]
    }

  /** An operator-facing refusal, RETURNED so the reservation transaction commits first (o3d-zzgp r4). */
  type AsnReservationRefusal = { kind: 'refused'; error: string }

  type FinalizedAsnOutcome = {
    kind: 'existing' | 'recovered' | 'created'
    asnMapId: string
    externalAsnId: string
    status: string
    lineCount: number
    warehouseCode: string | null
    /**
     * ROUND 8: whether the WAREHOUSE says goods may already have been received against this ASN, so a
     * receipt reconciliation is owed. Only a remote read can answer it, which is why it is carried here
     * rather than re-derived from `status`: DELIVERED is recorded OPEN and still owes one.
     */
    receiptMayHaveHappened: boolean
    /** Mintsoft's own name for that status, for the operator-facing message. `null` for an `existing` ASN. */
    remoteStatusName: string | null
  }

  const pendingAsnPrefix = `pending:transfer:${parsedId.data}:`

  /**
   * o3d-zzgp round 2: a retired reservation KEEPS its `pending:transfer:<id>:<ts>`
   * external id for ever (it is closed, not deleted), and a retry then reaches this
   * builder while that row still exists. `[connector, externalAsnId]` is unique, so the
   * millisecond alone is no longer enough to be sure of a fresh id. Nothing parses this
   * string — the prefix is only ever matched with `startsWith` — so a random suffix is
   * free.
   */
  function buildPendingExternalAsnId(): string {
    return `${pendingAsnPrefix}${Date.now()}-${randomUUID().slice(0, 8)}`
  }

  function mapCreatedMintsoftAsnLines(lines: ReservedAsnLine[], externalAsnId: string, createdAsn: {
    lines: Array<{
      externalLineId: string
      sourceLineId: string
      raw: Record<string, unknown> | null
    }>
  }) {
    const sourceLineMap = new Map(createdAsn.lines.map((line) => [line.sourceLineId, line]))
    const usedExternalLineIds = new Set<string>()

    return lines.map((line) => {
      const createdLine = sourceLineMap.get(line.sourceLineId)
      if (!createdLine) {
        throw new Error(`Mintsoft did not return a line mapping for transfer line ${line.sourceLineId}.`)
      }
      if (usedExternalLineIds.has(createdLine.externalLineId)) {
        throw new Error(`Mintsoft returned duplicate ASN line id ${createdLine.externalLineId}.`)
      }
      usedExternalLineIds.add(createdLine.externalLineId)

      return {
        asnLineMapId: line.asnLineMapId,
        sourceLineId: line.sourceLineId,
        productId: line.productId,
        sku: line.sku,
        // OUTPUT BOUNDARY: this figure only goes into the sync-log payload.
        expectedQty: line.outstanding.qtyNumber,
        externalAsnLineId: createdLine.externalLineId,
        payload: createdLine.raw ?? null,
        externalAsnId,
      }
    })
  }

  /**
   * THE RULE FOR EVERY `throw` IN THIS TRANSACTION (o3d-zzgp round 4, Codex HIGH-1).
   *
   * A throw inside a Prisma interactive transaction ROLLS BACK every write made before
   * it. Round 3 retired a credited reservation — `closedAt`, the shrunk `expectedQty`,
   * the `note` — and then, finding nothing outstanding (or an unlinked SKU), threw the
   * operator's refusal from inside this same transaction. PostgreSQL undid the
   * retirement, so production left the reservation OPEN, still an alignment candidate,
   * with the guard it existed to apply quietly reverted on every attempt. The unit fake
   * ran this callback without rollback semantics and reported "retired, then refused".
   *
   * So there are two kinds of exit, and they are not interchangeable:
   *
   *   · an OPERATOR REFUSAL — "nothing outstanding", "not linked to a Mintsoft product",
   *     "already in progress", "not in transit", … — is RETURNED as
   *     `{ kind: 'refused' }`, so this transaction COMMITS whatever it rightly did first
   *     (a retirement, the delete of an uncredited emptied reservation, the demotion of a
   *     stale in-flight claim) and the caller raises the refusal after commit. Chosen
   *     over putting the retirement in a transaction of its own because the retirement
   *     and the refusal are two consequences of ONE locked read: splitting them would
   *     release the locks between the decision and one of its consequences, which is
   *     round 3's defect moved somewhere else.
   *   · an INTEGRITY ABORT — a stored figure that does not match the one just written,
   *     a disposal whose outcome contradicts the credit read under the same locks, the
   *     disposal backstop firing — is still THROWN, and rolls everything back ON PURPOSE:
   *     each means this transaction's own reads or writes cannot be trusted, and keeping
   *     half of them would be worse than keeping none. Each one says so where it stands.
   */
  async function reserveAsn(): Promise<AsnReservation | AsnReservationRefusal> {
    const refuse = (error: string): AsnReservationRefusal => ({ kind: 'refused', error })

    return db.$transaction(async (tx): Promise<AsnReservation | AsnReservationRefusal> => {
      await tx.$queryRaw`SELECT id FROM stock_transfers WHERE id = ${parsedId.data} FOR UPDATE`

      const transfer = await tx.stockTransfer.findUnique({
        where: { id: parsedId.data },
        select: {
          id: true,
          reference: true,
          status: true,
          skipWmsGoodsIn: true,
          toWarehouseId: true,
          toWarehouse: {
            select: {
              code: true,
            },
          },
          lines: {
            orderBy: [{ id: 'asc' }],
            select: {
              id: true,
              productId: true,
              sku: true,
              qty: true,
              qtyReceived: true,
            },
          },
        },
      })

      if (!transfer) {
        return refuse('Transfer not found.')
      }

      const reusableOpenAsn = await tx.wmsAsnMap.findFirst({
        where: {
          connector: 'mintsoft',
          sourceType: 'STOCK_TRANSFER',
          sourceId: transfer.id,
          closedAt: null,
          // NOT A CLAIM EITHER. A CREATE_IN_FLIGHT row is a create that is still running or whose process died, under a placeholder
          // id: reusing it would report success for an ASN nobody has confirmed, and the branch below would never run.
          status: {
            notIn: ['CREATE_PENDING', 'CREATE_IN_FLIGHT'],
          },
        },
        orderBy: [{ createdAt: 'desc' }],
        select: {
          id: true,
          externalAsnId: true,
          status: true,
          lines: {
            select: { id: true },
          },
        },
      })

      if (reusableOpenAsn) {
        return {
          kind: 'existing',
          asnMapId: reusableOpenAsn.id,
          externalAsnId: reusableOpenAsn.externalAsnId,
          status: reusableOpenAsn.status,
          lineCount: reusableOpenAsn.lines.length,
          warehouseCode: transfer.toWarehouse?.code ?? null,
        } satisfies AsnReservation
      }

      if (!transfer.toWarehouseId || !transfer.toWarehouse) {
        return refuse('This transfer does not have a destination warehouse.')
      }

      if (transfer.status !== 'IN_TRANSIT') {
        return refuse('Mintsoft ASNs can only be created for transfers that are already in transit.')
      }

      // Re-checked under the transfer lock: the early check above ran before it.
      if (transfer.skipWmsGoodsIn) return refuse(SKIP_WMS_GOODS_IN_ASN_REFUSAL)

      const productLinks = transfer.lines.length === 0
        ? []
        : await tx.product.findMany({
            where: {
              id: {
                in: Array.from(new Set(transfer.lines.map((line) => line.productId))),
              },
            },
            select: {
              id: true,
              wmsProductLinks: {
                where: { connector: 'mintsoft' },
                select: {
                  externalProductId: true,
                },
                take: 1,
              },
            },
          })
      const externalProductIdByProductId = new Map(
        productLinks.map((product) => [product.id, product.wmsProductLinks[0]?.externalProductId ?? null]),
      )

      const binding = await tx.externalWmsBinding.findFirst({
        where: {
          connector: 'mintsoft',
          warehouseId: transfer.toWarehouseId,
          active: true,
          connection: {
            active: true,
          },
        },
        select: {
          externalWarehouseId: true,
        },
      })

      if (!binding) {
        return refuse('Bind the destination warehouse to Mintsoft before creating an ASN.')
      }

      const inFlightAsn = await tx.wmsAsnMap.findFirst({
        where: {
          connector: 'mintsoft',
          sourceType: 'STOCK_TRANSFER',
          sourceId: transfer.id,
          closedAt: null,
          status: 'CREATE_IN_FLIGHT',
          externalAsnId: {
            startsWith: pendingAsnPrefix,
          },
        },
        orderBy: [{ updatedAt: 'desc' }],
        select: {
          id: true,
          updatedAt: true,
        },
      })

      if (inFlightAsn) {
        if (inFlightAsn.updatedAt > new Date(Date.now() - ASN_CREATE_IN_FLIGHT_GRACE_MS)) {
          return refuse('Mintsoft ASN creation is already in progress for this transfer.')
        }

        await tx.wmsAsnMap.update({
          where: { id: inFlightAsn.id },
          data: { status: 'CREATE_PENDING' },
        })
      }

      const pendingReservationWhere = {
        connector: 'mintsoft',
        closedAt: null,
        status: 'CREATE_PENDING',
        externalAsnId: {
          startsWith: pendingAsnPrefix,
        },
      } satisfies Prisma.WmsAsnMapWhereInput

      const pendingAsnHeader = await tx.wmsAsnMap.findFirst({
        where: {
          ...pendingReservationWhere,
          sourceType: 'STOCK_TRANSFER',
          sourceId: transfer.id,
        },
        orderBy: [{ createdAt: 'desc' }],
        select: { id: true },
      })

      // o3d-zzgp round 3 (Codex HIGH). Everything below decides from the reservation's
      // CREDIT and then acts on it, so the credit is read under the established locks
      // — `stock_transfers` (held since the top of this transaction), then the ASN
      // header, then its line maps — and not from the discovery read above. This path
      // was already safe on the transfer lock alone, because every credit writer takes
      // that row first; the header and line locks put it on the same footing as the
      // disposal paths below rather than leaving it the one exception to explain.
      let pendingAsn: LockedPendingAsnReservation | null = pendingAsnHeader
        ? await lockPendingTransferAsnReservation(tx, {
            transferId: transfer.id,
            asnMapId: pendingAsnHeader.id,
            reservationWhere: pendingReservationWhere,
          })
        : null

      // o3d-zzgp: THE ASN IS SIZED FROM THIS NUMBER AND IT GOES TO A LIVE WMS.
      // It used to be `qty − qtyReceived`, which ignores every unit the WMS
      // stock-sync alignment has already brought into stock — that path credits
      // `wms_asn_line_maps.qtyAccountedViaSnapshot` and never touches `qtyReceived`.
      // A retry after a failed push (the row is left CREATE_PENDING, its line maps
      // are still alignment candidates because they are only filtered on
      // `asn.closedAt IS NULL`) therefore told Mintsoft to expect units that were
      // already on its own shelves. Read under the `FOR UPDATE` above, from `tx`, so
      // a concurrent alignment cannot land between the lock and this read.
      const outstandingByTransferLineId = await loadTransferLineOutstandingQty(tx, transfer.lines)
      // o3d-zzgp round 2 (Codex MEDIUM): the BRANDED value travels, not a number. It
      // reaches `ReservedAsnLine`, survives the revalidation as a branded comparison,
      // and becomes a plain number once — at the `quantity` on the wire, where
      // `line.qty` and `line.qtyReceived` are not in scope to be subtracted.
      const outstandingLines = transfer.lines
        .map((line) => ({
          sourceLineId: line.id,
          productId: line.productId,
          sku: line.sku,
          externalProductId: externalProductIdByProductId.get(line.productId) ?? null,
          outstanding: requireOutstandingQty(outstandingByTransferLineId, line.id),
        }))
        .filter((line) => hasOutstandingQty(line.outstanding))
      const outstandingBySourceLineId = new Map(outstandingLines.map((line) => [line.sourceLineId, line]))
      // o3d-papk / o3d-67kw3: the manual receipts each line already holds that no ASN has reconciled, read under
      // the stock_transfers lock held since the top of this transaction (see the purchase-order creator).
      const manualBaselineByLineId = await loadUnreconciledManualReceiptQty(tx, 'STOCK_TRANSFER_LINE', transfer.lines)

      // o3d-zzgp round 2, Codex HIGH-1 AND HIGH-2 — THE TWO HALVES OF ONE MISTAKE.
      //
      // A CREATE_PENDING reservation whose lines carry alignment credit cannot be
      // re-used, because both things a retry does to it are destructive:
      //
      //  · HIGH-1: when nothing is outstanding any more it DELETED the
      //    `wms_asn_maps` row, which cascades to `wms_asn_line_maps`. Those rows hold
      //    `qtyAccountedViaSnapshot` while `qtyReceived` stays zero — they are the
      //    ONLY record that the alignment brought those units in and costed them, so
      //    the next read reported the whole line outstanding again and reopened ASN
      //    creation and the cost-layer duplication behind it. (Round 1's test asserted
      //    the deletion as DESIRED and never re-read the landed quantity afterwards,
      //    which is how it pinned the defect as correct behaviour.)
      //  · HIGH-2: when something IS outstanding it re-pointed the credited row's
      //    `expectedQty` at the fresh figure — ten became four with six still credited
      //    on the row. Booked-in reconciliation then compares a remote received of
      //    four against a raw credit of six, emits `remote_regression` and blocks
      //    approval for ever; and `reconcileBookedInQuantities` clamps that credit to
      //    the new expectation and treats the four FRESH units as already covered by
      //    it, so they would have added no stock at all.
      //
      // The historical credit and the fresh remote expectation are two different
      // quantities about two different populations of units, so they are now two
      // different rows: the credited reservation is RETIRED (closed, its expectation
      // shrunk to exactly what it was credited, noted) and the outstanding remainder
      // is reserved on a NEW ASN with a zero credit, by falling through to the create
      // path below. The o3d-bhvu outage (GET /api/ASN is 405, so no create can
      // currently finish) only MASKS this; it is not a defence.
      if (pendingAsn && pendingAsnReservationCarriesCredit(pendingAsn.lines)) {
        const outcome = await disposePendingTransferAsnReservation(tx, {
          transferId: transfer.id,
          asnMapId: pendingAsn.asnMapId,
          reservationWhere: pendingReservationWhere,
        })
        // The disposal re-reads under the same locks this transaction already holds,
        // so it cannot see anything but the credit the predicate just saw.
        if (outcome !== 'retired') {
          // INTEGRITY ABORT, rolls back on purpose: the disposal re-read the same
          // locked rows and reached a different verdict, so neither read is trustworthy.
          throw new Error(`A credited pending ASN reservation was ${outcome}, not retired (o3d-zzgp r3).`)
        }
        pendingAsn = null
      }

      if (pendingAsn) {
        const unmappedLine = outstandingLines.find((line) => !line.externalProductId)
        if (unmappedLine) {
          return refuse(`Outstanding SKU ${unmappedLine.sku} is not linked to a Mintsoft product.`)
        }

        if (outstandingLines.length === 0) {
          // Uncredited by the branch above, so there is no evidence to lose and this
          // deletes. `disposePendingTransferAsnReservation` is still the only route
          // out, because the fact that makes the delete safe is re-read there under
          // the locks, and nowhere else (o3d-zzgp rounds 2 and 3).
          await disposePendingTransferAsnReservation(tx, {
            transferId: transfer.id,
            asnMapId: pendingAsn.asnMapId,
            reservationWhere: pendingReservationWhere,
          })
          // RETURNED, not thrown: the delete above must commit (o3d-zzgp r4).
          return refuse('This transfer has no outstanding quantity left to place on an ASN.')
        }

        // q66in.4.6: a retry may carry a NEW ETA — keep the watchdog anchored to
        // the value actually sent to the WMS, not the first attempt's.
        await tx.wmsAsnMap.update({
          where: { id: pendingAsn.asnMapId },
          data: { eta: etaIso ? new Date(etaIso) : null },
        })

        const pendingLineBySourceLineId = new Map(pendingAsn.lines.map((line) => [line.sourceLineId, line]))
        const activeSourceLineIds = outstandingLines.map((line) => line.sourceLineId)

        // A line drops out of the outstanding set BECAUSE something landed it, and the
        // alignment lands units by crediting these very columns — so this
        // `deleteMany` was the per-line form of HIGH-1.
        //
        // THE LOCKS ARE THE FIX (o3d-zzgp r3): this runs under the transfer, ASN header
        // and line-map locks taken above, after a credit re-read under them, and this
        // branch is only entered when that re-read found no credit anywhere on the
        // reservation. The three zero-credit conditions are the BACKSTOP: they keep a
        // row with visible credit out of the delete if the locks were ever lost, but
        // they are evaluated against this statement's snapshot, so on their own they
        // would not stop a credit committing mid-statement (see
        // lib/domain/wms/pending-asn-retirement.ts).
        await tx.wmsAsnLineMap.deleteMany({
          where: {
            asnMapId: pendingAsn.asnMapId,
            qtyAccountedViaSnapshot: 0,
            qtyAccountedViaReceipt: 0,
            lastProcessedReceivedQty: 0,
            ...(activeSourceLineIds.length > 0
              ? { sourceLineId: { notIn: activeSourceLineIds } }
              : {}),
          },
        })

        for (const outstandingLine of outstandingLines) {
          const existingLine = pendingLineBySourceLineId.get(outstandingLine.sourceLineId)
          if (existingLine) {
            await tx.wmsAsnLineMap.update({
              where: { id: existingLine.id },
              data: {
                productId: outstandingLine.productId,
                sku: outstandingLine.sku,
                expectedQty: outstandingLine.outstanding.qtyNumber,
                manualQtyBaseline: manualBaselineByLineId.get(outstandingLine.sourceLineId) ?? 0,
              },
            })
          } else {
            await tx.wmsAsnLineMap.create({
              data: {
                asnMapId: pendingAsn.asnMapId,
                externalAsnLineId: `pending:${outstandingLine.sourceLineId}`,
                sourceType: 'STOCK_TRANSFER_LINE',
                sourceLineId: outstandingLine.sourceLineId,
                productId: outstandingLine.productId,
                sku: outstandingLine.sku,
                expectedQty: outstandingLine.outstanding.qtyNumber,
                manualQtyBaseline: manualBaselineByLineId.get(outstandingLine.sourceLineId) ?? 0,
              },
            })
          }
        }

        const refreshedPendingAsn = await tx.wmsAsnMap.findUnique({
          where: { id: pendingAsn.asnMapId },
          select: {
            id: true,
            lines: {
              orderBy: [{ id: 'asc' }],
              select: {
                id: true,
                sourceLineId: true,
                productId: true,
                sku: true,
                expectedQty: true,
              },
            },
          },
        })

        if (!refreshedPendingAsn || refreshedPendingAsn.lines.length === 0) {
          // INTEGRITY ABORT, rolls back on purpose: the lines were written a moment ago
          // in this transaction, so an empty re-read means those writes did not land.
          throw new Error('This transfer has no outstanding quantity left to place on an ASN.')
        }

        const pendingLines = refreshedPendingAsn.lines.map((line) => {
          const outstandingLine = outstandingBySourceLineId.get(line.sourceLineId)
          if (!outstandingLine?.externalProductId) {
            // INTEGRITY ABORT, rolls back on purpose (o3d-zzgp r4): every outstanding line's link was
            // checked and RETURNED as a refusal above, so reaching this means the rows and the read disagree.
            throw new Error(`Outstanding SKU ${line.sku} is not linked to a Mintsoft product.`)
          }
          // The re-read is here to pick up the ids of rows created just above, so what
          // it says about the QUANTITY is checked against the branded reading rather
          // than substituted for it (o3d-zzgp round 2, Codex MEDIUM). A mismatch means
          // the write above did not land the figure the reservation is about to push.
          if (Number(line.expectedQty) !== outstandingLine.outstanding.qtyNumber) {
            // INTEGRITY ABORT, rolls back on purpose: the resize did not store what it wrote.
            throw new Error(
              `Mintsoft ASN line for transfer line ${line.sourceLineId} stored ${Number(line.expectedQty)} `
              + `where the outstanding quantity is ${outstandingLine.outstanding.qtyNumber}.`,
            )
          }

          return {
            asnLineMapId: line.id,
            sourceLineId: line.sourceLineId,
            productId: line.productId,
            sku: line.sku,
            outstanding: outstandingLine.outstanding,
            externalProductId: outstandingLine.externalProductId,
          } satisfies ReservedAsnLine
        })

        return {
          kind: 'pending',
          asnMapId: refreshedPendingAsn.id,
          transferId: transfer.id,
          warehouseCode: transfer.toWarehouse.code,
          externalWarehouseId: binding.externalWarehouseId,
          reference: transfer.reference,
          supplierReference: trimToNull(data.supplierReference) ?? transfer.reference,
          carrier: trimToNull(data.carrier),
          eta: etaIso,
          packagingType: data.packagingType ?? null,
          packageCount: data.packageCount ?? null,
          lines: pendingLines,
        } satisfies AsnReservation
      }

      if (outstandingLines.length === 0) {
        // RETURNED, not thrown: a retirement or a stale-claim demotion made above in
        // this transaction must commit (o3d-zzgp r4, Codex HIGH-1).
        return refuse('This transfer has no outstanding quantity left to place on an ASN.')
      }

      const unmappedLine = outstandingLines.find((line) => !line.externalProductId)
      if (unmappedLine) {
        return refuse(`Outstanding SKU ${unmappedLine.sku} is not linked to a Mintsoft product.`)
      }

      const asnMap = await tx.wmsAsnMap.create({
        data: {
          connector: 'mintsoft',
          externalAsnId: buildPendingExternalAsnId(),
          sourceType: 'STOCK_TRANSFER',
          sourceId: transfer.id,
          warehouseId: transfer.toWarehouseId,
          status: 'CREATE_PENDING',
          // q66in.4.6: the watchdog's overdue-ASN SLO anchors on the ETA.
          eta: etaIso ? new Date(etaIso) : null,
          lines: {
            create: outstandingLines.map((line) => ({
              externalAsnLineId: `pending:${line.sourceLineId}`,
              sourceType: 'STOCK_TRANSFER_LINE',
              sourceLineId: line.sourceLineId,
              productId: line.productId,
              sku: line.sku,
              expectedQty: line.outstanding.qtyNumber,
              manualQtyBaseline: manualBaselineByLineId.get(line.sourceLineId) ?? 0,
            })),
          },
        },
        select: {
          id: true,
          lines: {
            orderBy: [{ id: 'asc' }],
            select: {
              id: true,
              sourceLineId: true,
              productId: true,
              sku: true,
              expectedQty: true,
            },
          },
        },
      })

      return {
        kind: 'pending',
        asnMapId: asnMap.id,
        transferId: transfer.id,
        warehouseCode: transfer.toWarehouse.code,
        externalWarehouseId: binding.externalWarehouseId,
        reference: transfer.reference,
        supplierReference: trimToNull(data.supplierReference) ?? transfer.reference,
        carrier: trimToNull(data.carrier),
        eta: etaIso,
        packagingType: data.packagingType ?? null,
        packageCount: data.packageCount ?? null,
        // Paired by `sourceLineId`, not by array index: the rows come back ordered by
        // cuid while the outstanding lines are in transfer-line order, so the index
        // pairing was only ever right by accident (o3d-zzgp round 2). The branded
        // outstanding quantity travels with the pair.
        lines: asnMap.lines.map((line) => {
          const outstandingLine = outstandingBySourceLineId.get(line.sourceLineId)
          if (!outstandingLine?.externalProductId) {
            // INTEGRITY ABORT, rolls back on purpose (o3d-zzgp r4): every outstanding line's link was
            // checked and RETURNED as a refusal above, so reaching this means the rows and the read disagree.
            throw new Error(`Outstanding SKU ${line.sku} is not linked to a Mintsoft product.`)
          }
          return {
            asnLineMapId: line.id,
            sourceLineId: line.sourceLineId,
            productId: line.productId,
            sku: line.sku,
            outstanding: outstandingLine.outstanding,
            externalProductId: outstandingLine.externalProductId,
          } satisfies ReservedAsnLine
        }),
      } satisfies AsnReservation
    }, { maxWait: 5000, timeout: 30000 })
  }

  async function revalidatePendingReservation(
    reservation: Extract<AsnReservation, { kind: 'pending' }>,
  ): Promise<string | null> {
    return db.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM stock_transfers WHERE id = ${reservation.transferId} FOR UPDATE`

      const transfer = await tx.stockTransfer.findUnique({
        where: { id: reservation.transferId },
        select: {
          id: true,
          lines: {
            select: {
              id: true,
              qty: true,
              qtyReceived: true,
            },
          },
        },
      })

      if (!transfer) {
        return 'Transfer no longer exists.'
      }

      // o3d-zzgp: MUST use the same definition as `reserveAsn` above. If these two
      // disagree the revalidation refuses every create with "Outstanding quantities
      // changed after reservation" — and if both used `qty − qtyReceived` they agree
      // on the wrong number, which is how the over-sized ASN got through.
      const outstandingByTransferLineId = await loadTransferLineOutstandingQty(tx, transfer.lines)
      // Branded on both sides (o3d-zzgp round 2, Codex MEDIUM): this map holds the
      // readings this module produced, and the comparison below is
      // `outstandingQtyEquals`, so neither side of the check that gates a push to a
      // live warehouse can be a hand-computed number.
      const outstandingBySourceLineId = new Map<string, TransferLineOutstandingQty>()
      for (const line of transfer.lines) {
        const outstanding = requireOutstandingQty(outstandingByTransferLineId, line.id)
        if (hasOutstandingQty(outstanding)) {
          outstandingBySourceLineId.set(line.id, outstanding)
        }
      }

      if (outstandingBySourceLineId.size !== reservation.lines.length) {
        return 'Outstanding quantities changed after reservation.'
      }

      for (const reservedLine of reservation.lines) {
        const currentOutstanding = outstandingBySourceLineId.get(reservedLine.sourceLineId)
        if (!currentOutstanding || !outstandingQtyEquals(currentOutstanding, reservedLine.outstanding)) {
          return 'Outstanding quantities changed after reservation.'
        }
      }

      return null
    }, { maxWait: 5000, timeout: 15000 })
  }

  async function findExistingRemoteAsn(reservation: Extract<AsnReservation, { kind: 'pending' }>) {
    // o3d-bhvu: the COMPLETE list or a throw (which the catch below turns into a failed attempt that
    // creates nothing) — never a partial list read as "no such ASN", which would create a duplicate. Read
    // across the whole tenant (review M3): an ASN an earlier attempt created while the binding pointed at
    // another warehouse must still be found; findRecoverableMintsoftAsn then refuses it by name rather than
    // adopting it or creating a second one.
    const lookupStartedAt = new Date()
    const remoteAsns = await fetchMintsoftAsnsForDuplicateRecovery()
    const found = findRecoverableMintsoftAsn(remoteAsns, {
      reference: reservation.reference,
      externalWarehouseId: reservation.externalWarehouseId,
      // OUTPUT BOUNDARY: matching a remote ASN's quantities against the reservation (o3d-zzgp: the branded
      // outstanding reading becomes a plain number here, and only here).
      lines: reservation.lines.map((line) => ({ sourceLineId: line.sourceLineId, expectedQty: line.outstanding.qtyNumber })),
      // o3d-bhvu round 7 / o3d-54al: an ASN IMS has ALREADY MAPPED is a partial it recorded, not what a lost
      // create left behind, and that is the only thing that tells the two apart.
      mapKnowledge: await readMintsoftAsnMapKnowledge(remoteAsns),
      // Warehouse-made ASNs an operator ruled out for THIS source.
      foreignExternalAsnIds: await readMintsoftForeignAsnIds('STOCK_TRANSFER', String(parsedId.data)),
    })
    await resolveMintsoftAsnPushAttempts('STOCK_TRANSFER', String(parsedId.data), lookupStartedAt)
    return found
  }

  async function claimPendingAsnCreation(asnMapId: string): Promise<boolean> {
    const claimed = await db.wmsAsnMap.updateMany({
      where: {
        id: asnMapId,
        status: 'CREATE_PENDING',
        // o3d-papk: as in the purchase-order creator — a RETIRED reservation keeps status CREATE_PENDING and must
        // not be claimable.
        closedAt: null,
      },
      data: {
        status: 'CREATE_IN_FLIGHT',
        // Durable, never cleared: a stale in-flight row is demoted to CREATE_PENDING later, and a manual receipt must still
        // be refused for it (po-receipt-asn-guard) because the warehouse may already hold the ASN.
        remoteCreateAttemptedAt: new Date(),
      },
    })

    return claimed.count === 1
  }

  /**
   * o3d-zzgp round 2 (the same class as Codex HIGH-1, one route over). This runs when
   * the revalidation finds the outstanding quantities have moved since the reservation
   * — and an interleaving WMS alignment is WHAT MOVES THEM, by crediting
   * `qtyAccountedViaSnapshot` on the very rows this used to delete. So the reservation
   * is retired instead whenever it holds credit; the delete is kept for the ordinary
   * case, where the row holds nothing and leaving it would only get it re-used at the
   * wrong size.
   *
   * ROUND 3 (Codex HIGH): round 2 read the lines, decided, and deleted in THREE
   * separate autocommit statements with no transaction and no lock, so an alignment
   * committing between the read and the delete had its credit cascaded away — the
   * round-2 rule, checked and then not held. It now runs as one transaction that
   * takes `stock_transfers` → `wms_asn_maps` → `wms_asn_line_maps` before it reads
   * anything; proved against a real interleaving in
   * tests/concurrency/pending-asn-disposal-race.concurrent.test.ts.
   */
  async function discardPendingReservation(
    reservation: Extract<AsnReservation, { kind: 'pending' }>,
  ): Promise<void> {
    await db.$transaction(async (tx) => {
      await disposePendingTransferAsnReservation(tx, {
        transferId: reservation.transferId,
        asnMapId: reservation.asnMapId,
        // ONLY AN UNCLAIMED, OPEN reservation (o3d-papk, Codex round 2: carried over from the purchase-order creator,
        // where the defect was found; this creator has the same shape). See there.
        reservationWhere: {
          connector: 'mintsoft',
          status: 'CREATE_PENDING',
          closedAt: null,
          externalAsnId: {
            startsWith: pendingAsnPrefix,
          },
        },
      })
    }, { maxWait: 5000, timeout: 15000 })
  }

  async function finalizePendingAsn(
    reservation: Extract<AsnReservation, { kind: 'pending' }>,
    createdAsn: {
      externalAsnId: string
      status: string | null
      lines: Array<{
        externalLineId: string
        sourceLineId: string
        raw: Record<string, unknown> | null
      }>
    },
    kind: 'recovered' | 'created',
  ): Promise<FinalizedAsnOutcome> {
    // ROUND 8, BEFORE ANY WRITE: a status IMS cannot interpret refuses here, so nothing is recorded about
    // an ASN whose receipt state is unknown. `requireMintsoftWireAsnReceiptState` has no permissive
    // default, and (round 9) resolves Mintsoft's vocabulary only.
    const receiptState = requireMintsoftWireAsnReceiptState(createdAsn)
    const mappedLines = mapCreatedMintsoftAsnLines(reservation.lines, createdAsn.externalAsnId, createdAsn)

    return db.$transaction(async (tx) => {
      // STEP 2 THEN STEP 3 (o3d-zzgp r3). This used to lock the header alone. The
      // conflict branch below disposes of the reservation, and the disposal takes the
      // transfer lock before it reads any credit — taking it there, after this header
      // lock, would be the step-3-before-step-2 inversion the global order exists to
      // forbid. So the transfer comes first here, and the header second, as they do on
      // every other path that touches both.
      await lockStockTransfers(tx, [reservation.transferId])
      await lockWmsAsnMaps(tx, [reservation.asnMapId])

      const conflictingAsn = await tx.wmsAsnMap.findUnique({
        where: {
          connector_externalAsnId: {
            connector: 'mintsoft',
            externalAsnId: createdAsn.externalAsnId,
          },
        },
        select: {
          id: true,
          externalAsnId: true,
          status: true,
          lines: {
            select: { id: true },
          },
        },
      })

      // COMPARE-AND-SET (o3d-papk, Codex round 2: carried over from the purchase-order creator). Under the transfer and header locks, BEFORE any write: this
      // is still the reservation this request reserved (open, in the status its own step left it in, the same
      // lines carrying the same quantities). Otherwise fail closed, and say which remote ASN was left behind.
      await assertPendingAsnReservationStillOurs(tx, {
        parent: { kind: 'STOCK_TRANSFER', id: reservation.transferId },
        asnMapId: reservation.asnMapId,
        expectedStatus: kind === 'created' ? 'CREATE_IN_FLIGHT' : 'CREATE_PENDING',
        lines: reservation.lines.map((line) => ({ asnLineMapId: line.asnLineMapId, expectedQty: line.outstanding.qtyNumber })),
        remoteExternalAsnId: createdAsn.externalAsnId,
        alreadyRecorded: Boolean(conflictingAsn && conflictingAsn.id !== reservation.asnMapId),
      })

      if (conflictingAsn && conflictingAsn.id !== reservation.asnMapId) {
        // Same rule as everywhere else on this path: the superseded reservation may be
        // deleted only while it holds no credit. A concurrent alignment can have
        // credited it between the reservation and this point — its lines are
        // candidates for exactly as long as `closedAt` is null (o3d-zzgp round 2).
        // Decided under the transfer, header and line locks, in this transaction
        // (o3d-zzgp round 3).
        await disposePendingTransferAsnReservation(tx, {
          transferId: reservation.transferId,
          asnMapId: reservation.asnMapId,
        })

        return {
          kind: 'existing',
          asnMapId: conflictingAsn.id,
          externalAsnId: conflictingAsn.externalAsnId,
          status: conflictingAsn.status,
          lineCount: conflictingAsn.lines.length,
          warehouseCode: reservation.warehouseCode,
          // An ASN IMS ALREADY HELD a row for. Nothing remote was read about it here, so nothing is
          // claimed about its receipt: it keeps whatever reconciliation it already had, and the
          // `existing` arm never reached the replay/recheck block in the first place.
          receiptMayHaveHappened: false,
          remoteStatusName: null,
        } satisfies FinalizedAsnOutcome
      }

      await tx.wmsAsnMap.update({
        where: { id: reservation.asnMapId },
        data: {
          externalAsnId: createdAsn.externalAsnId,
          status: receiptState.wmsStatus,
          // NOT `new Date()` FOR A BOOKED-IN ASN (round 8). `closedAt` does not mean "the warehouse has
          // finished with it", it means the receipt is ACCOUNTED FOR: it removes the ASN from the
          // alignment's candidate query (`asn.closedAt IS NULL`), from the overdue-ASN watchdog and from
          // the post-maintenance recheck sweep. Setting it on the strength of the warehouse's status,
          // before any receipt has been applied, would close the very populations that would otherwise
          // catch the missing stock. The booked-in service sets it, from the quantities it really booked in.
          // INVARIANT: BOOKED_IN written here means "the warehouse says so", NOT "IMS has the receipt". It stays
          // in the incoming-stock arm while closedAt is null (lib/domain/wms/asn-awaiting-units.ts); keep it null.
          closedAt: null,
        },
      })

      for (const line of mappedLines) {
        await tx.wmsAsnLineMap.update({
          where: { id: line.asnLineMapId },
          data: {
            externalAsnLineId: line.externalAsnLineId,
          },
        })
      }

      await tx.wmsSyncLog.createMany({
        data: mappedLines.map((line) => ({
          jobId: job.id,
          sku: line.sku,
          productId: line.productId,
          action: kind === 'recovered' ? 'asn_line_reconciled' : 'asn_line_mapped',
          reason: kind === 'recovered'
            ? `Recovered transfer line ${line.sourceLineId} from existing Mintsoft ASN ${line.externalAsnId}`
            : `Mapped transfer line ${line.sourceLineId} into Mintsoft ASN ${line.externalAsnId}`,
          payload: toJsonValue({
            sourceLineId: line.sourceLineId,
            externalAsnLineId: line.externalAsnLineId,
            expectedQty: line.expectedQty,
            response: line.payload,
          }) as Prisma.InputJsonValue,
        })),
      })

      return {
        kind,
        asnMapId: reservation.asnMapId,
        externalAsnId: createdAsn.externalAsnId,
        status: receiptState.wmsStatus,
        lineCount: mappedLines.length,
        warehouseCode: reservation.warehouseCode,
        receiptMayHaveHappened: receiptState.receiptMayHaveHappened,
        remoteStatusName: receiptState.statusName,
      } satisfies FinalizedAsnOutcome
    }, { maxWait: 5000, timeout: 30000 })
  }

  // The row THIS request claimed, if it got that far. The catch below demotes only that row: it used to demote EVERY
  // in-flight pending row of the parent, so a request that failed for its own reasons (a revalidation mismatch) put
  // ANOTHER request's claimed row back to CREATE_PENDING while that request was still pushing it (o3d-papk round 2).
  let claimedAsnMapId: string | null = null

  try {
    const connector = getWmsConnector('mintsoft')
    const reserved = await reserveAsn()
    // Raised HERE, after the reservation transaction has committed, so a retirement it
    // made is kept (o3d-zzgp r4, Codex HIGH-1). The catch below records it as before.
    if (reserved.kind === 'refused') {
      throw new Error(reserved.error)
    }
    const reservation = reserved
    let outcome: FinalizedAsnOutcome
    let replayWarning: string | null = null

    if (reservation.kind === 'existing') {
      outcome = { ...reservation, receiptMayHaveHappened: false, remoteStatusName: null }
    } else {
      const recoveredAsn = await findExistingRemoteAsn(reservation)
      if (recoveredAsn) {
        outcome = await finalizePendingAsn(reservation, recoveredAsn, 'recovered')
      } else {
        const mismatch = await revalidatePendingReservation(reservation)
        if (mismatch) {
          await discardPendingReservation(reservation)
          throw new Error(`${mismatch} Please retry creating the Mintsoft ASN.`)
        }

        const claimed = await claimPendingAsnCreation(reservation.asnMapId)
        if (!claimed) {
          throw new Error('Mintsoft ASN creation is already in progress for this transfer.')
        }
        claimedAsnMapId = reservation.asnMapId

        const recheckedMismatch = await revalidatePendingReservation(reservation)
        if (recheckedMismatch) {
          await discardPendingReservation(reservation)
          throw new Error(`${recheckedMismatch} Please retry creating the Mintsoft ASN.`)
        }

        // THE DURABLE "A PUSH WAS SENT" RECORD, written before the push and failing closed (a throw here sends nothing): it outlives the
        // reservation (discard or retirement), unlike a row on `wms_asn_maps`, and is what stops an operator marking a warehouse ASN as
        // foreign while this push may have landed as it.
        await recordMintsoftAsnPushAttempt('STOCK_TRANSFER', String(parsedId.data))
        const createdAsn = await connector.createAsn({
          externalWarehouseId: reservation.externalWarehouseId,
          reference: reservation.reference,
          supplierReference: reservation.supplierReference,
          externalSupplierId,
          carrier: reservation.carrier,
          eta: reservation.eta,
          packagingType: reservation.packagingType,
          packageCount: reservation.packageCount,
          lines: reservation.lines.map((line) => ({
            sourceLineId: line.sourceLineId,
            externalProductId: line.externalProductId,
            sku: line.sku,
            // THE OUTPUT BOUNDARY, and the only `.qtyNumber` on this path: what a LIVE
            // warehouse is told to expect (o3d-zzgp).
            quantity: line.outstanding.qtyNumber,
          })),
        }, asnSeam.clearance)

        outcome = await finalizePendingAsn(reservation, createdAsn, 'created')
      }
    }

    await resolveMintsoftAsnPushAttempts('STOCK_TRANSFER', String(parsedId.data))

    await db.wmsSyncJob.update({
      where: { id: job.id },
      data: {
        status: 'SUCCEEDED',
        finishedAt: new Date(),
        totalChecked: outcome.lineCount,
        matched: outcome.lineCount,
        summary: {
          transferId: parsedId.data,
          asnMapId: outcome.asnMapId,
          externalAsnId: outcome.externalAsnId,
          status: outcome.status,
          existing: outcome.kind === 'existing',
          recovered: outcome.kind === 'recovered',
        } satisfies Prisma.InputJsonObject,
      },
    })

    if (outcome.kind === 'created' || outcome.kind === 'recovered') {
      await logActivity({
        entityType: 'SYNC',
        entityId: outcome.asnMapId,
        tag: 'sync',
        action: outcome.kind === 'recovered' ? 'mintsoft_asn_recovered' : 'mintsoft_asn_created',
        description: outcome.kind === 'recovered'
          ? `Recovered Mintsoft ASN ${outcome.externalAsnId} for transfer ${parsedId.data}`
          : `Created Mintsoft ASN ${outcome.externalAsnId} for transfer ${parsedId.data}`,
        metadata: {
          transferId: parsedId.data,
          externalAsnId: outcome.externalAsnId,
          warehouseCode: outcome.warehouseCode,
          lineCount: outcome.lineCount,
          callbackUrl,
          autoCallback,
        },
      })
      await recordWmsMutationEvent({
        connector: 'mintsoft', direction: 'OUTBOUND', action: 'asn_create', outcome: 'SUCCEEDED',
        entityType: 'ASN', entityId: outcome.asnMapId, externalId: outcome.externalAsnId, jobId: job.id,
        summary: `${outcome.kind === 'recovered' ? 'Recovered' : 'Created'} Mintsoft ASN ${outcome.externalAsnId} for transfer ${parsedId.data}`,
        after: {
          warehouseCode: outcome.warehouseCode,
          kind: outcome.kind,
          lineCount: outcome.lineCount,
          ...('lines' in reservation
            ? {
                reference: reservation.reference,
                eta: reservation.eta ?? null,
                carrier: reservation.carrier ?? null,
                lines: reservation.lines.map((line) => ({ sku: line.sku, quantity: line.outstanding.qtyNumber })),
              }
            : {}),
        },
      })

      if (outcome.receiptMayHaveHappened) {
        // ROUND 8: the warehouse says goods may already have been received against this ASN, so the
        // reconstruction of the trigger is what is owed — not a replay of rows a lost callback never wrote.
        replayWarning = await reconcileMintsoftAsnReceiptAfterMapping(outcome, { transferId: parsedId.data })
      } else {
        try {
          await replayMintsoftBookedInEventsForAsn(outcome.externalAsnId)
        } catch (error) {
          console.error(error)
          replayWarning = 'Mintsoft booked-in replay did not complete immediately; the webhook sweeper will retry pending events.'
          await logActivity({
            entityType: 'SYNC',
            entityId: outcome.asnMapId,
            tag: 'sync',
            action: 'mintsoft_asn_replay_deferred',
            level: 'WARNING',
            description: `Deferred booked-in replay for Mintsoft ASN ${outcome.externalAsnId}`,
            metadata: {
              transferId: parsedId.data,
              externalAsnId: outcome.externalAsnId,
              error: error instanceof Error ? error.message : 'Unknown replay error',
            },
          })
        }
      }
    }

    // o3d-gwh4: an `existing` row left BOOKED_IN with closedAt still NULL is the state a failed booked-in reconciliation leaves (the row is
    // kept mapped on purpose so no duplicate goes out). Pressing create again must RETRY that reconciliation, not report "already exists".
    // This never creates an ASN: it re-reads the ASN IMS already holds and re-drives the booked-in recheck for it.
    if (outcome.kind === 'existing' && outcome.status === 'BOOKED_IN') {
      replayWarning = await reconcileMintsoftAsnReceiptAfterMapping(
        { ...outcome, remoteStatusName: 'booked in' },
        { transferId: parsedId.data },
      )
    }

    revalidatePath('/stock-control/transfers')
    revalidatePath('/sync')

    return {
      success: true,
      externalAsnId: outcome.externalAsnId,
      message:
        outcome.kind === 'existing'
          ? `Mintsoft ASN ${outcome.externalAsnId} already exists for this transfer.${replayWarning ? ` ${replayWarning}` : ''}`
          : outcome.kind === 'recovered'
            ? `Recovered Mintsoft ASN ${outcome.externalAsnId}.${replayWarning ? ` ${replayWarning}` : ''}`
            : `Created Mintsoft ASN ${outcome.externalAsnId}.${replayWarning ? ` ${replayWarning}` : ''}`,
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Failed to create Mintsoft ASN.'
    // ROUND 6, CODEX HIGH 1: a create Mintsoft accepted but IMS could not verify leaves an ASN AT THE
    // WAREHOUSE that nothing here recorded. Its id is the operator's only handle on it, so it is retained
    // where it can be queried afterwards — the failed job's summary and an activity entry — rather than
    // only inside an error string. Nothing is adopted or retried on it here: the matcher in the connector
    // is what looks an existing ASN up, by the reference and the item source line ids.
    // o3d-0xspr: as in the purchase-order creator — the unreadable-status error carries an ASN that exists at
    // the warehouse and was not recorded.
    // o3d-papk (round 2): a finalize that failed closed carries the id of the ASN the warehouse DID create, for the same
    // reason — unless IMS already holds a record for it.
    const unrecordedExternalAsnId = error instanceof MintsoftAsnCreateVerificationError || error instanceof MintsoftAsnStatusUnreadableError
      ? error.externalAsnId
      : error instanceof PendingAsnFinalizationConflictError && !error.alreadyRecorded
        ? error.externalAsnId
        : null

    if (claimedAsnMapId) {
      await db.wmsAsnMap.updateMany({
        where: {
          id: claimedAsnMapId,
          connector: 'mintsoft',
          sourceType: 'STOCK_TRANSFER',
          sourceId: parsedId.data,
          status: 'CREATE_IN_FLIGHT',
          externalAsnId: {
            startsWith: pendingAsnPrefix,
          },
        },
        data: {
          status: 'CREATE_PENDING',
        },
      })
    }

    await db.wmsSyncJob.update({
      where: { id: job.id },
      data: {
        status: 'FAILED',
        finishedAt: new Date(),
        errors: 1,
        summary: {
          transferId: parsedId.data,
          error: message,
          ...(unrecordedExternalAsnId ? { unrecordedExternalAsnId } : {}),
        } satisfies Prisma.InputJsonObject,
      },
    })

    await recordUnverifiedMintsoftAsnCreate(job.id, unrecordedExternalAsnId, message, { transferId: parsedId.data })

    return {
      success: false,
      error: message,
      ...(markableAsnIdsFromError(error).length > 0 ? { markableAsnIds: markableAsnIdsFromError(error) } : {}),
    }
  }
}

const MintsoftReturnInboxStatusSchema = z.enum([
  'NEW',
  'UNDER_REVIEW',
  'QUARANTINED',
  'REFUNDED_ONLY',
  'REPLACED',
  'INSPECT',
  'DISMISSED',
])

export async function updateMintsoftReturnInboxStatus(
  id: unknown,
  status: unknown,
): Promise<{ success: boolean; error?: string }> {
  await requireMintsoftReturnsWriteAccess()

  const parsedId = MintsoftBindingDeleteSchema.safeParse(id)
  if (!parsedId.success) {
    return { success: false, error: getValidationErrorMessage(parsedId.error) }
  }

  const parsedStatus = MintsoftReturnInboxStatusSchema.safeParse(status)
  if (!parsedStatus.success) {
    return { success: false, error: getValidationErrorMessage(parsedStatus.error) }
  }

  const item = await db.wmsReturnsInbox.findFirst({
    where: {
      id: parsedId.data,
      connector: 'mintsoft',
    },
    select: {
      id: true,
      externalReturnId: true,
      status: true,
    },
  })
  if (!item) {
    return { success: false, error: 'Mintsoft return inbox item not found.' }
  }

  if (item.status === 'RESTOCKED') {
    return { success: false, error: 'This Mintsoft return has already been restocked.' }
  }

  const isResolvedStatus = ['QUARANTINED', 'REFUNDED_ONLY', 'REPLACED', 'INSPECT', 'DISMISSED']
    .includes(parsedStatus.data)

  // Compare-and-set: a restock that committed after the read above left the row RESTOCKED, and an
  // unconditional update by id would overwrite that and let a second restock through. Postgres re-checks
  // this predicate after waiting on the restock's row lock, so the loser matches nothing.
  const now = new Date()
  let written: { count: number }
  try {
    written = await db.$transaction(async (tx) => {
    const result = await tx.wmsReturnsInbox.updateMany({
      where: { id: item.id, connector: 'mintsoft', status: { not: 'RESTOCKED' } },
      data: {
        status: parsedStatus.data,
        resolvedAt: isResolvedStatus ? now : null,
        resolutionNote: !isResolvedStatus
          ? null
          : `Marked ${parsedStatus.data.toLowerCase().replace(/_/g, ' ')} from Mintsoft sync dashboard`,
      },
    })
    // The parcel ledger's fence reads the FIRST Replaced / Refunded only close, never cleared (a re-close or a trip through New must not move the row past a refund made in between). Stamped here, in the same transaction, with a null guard evaluated against the latest committed row, so two edits at the same moment cannot overwrite each other's first close.
    if (result.count > 0) await stampFirstClose(tx, item.id, parsedStatus.data, now)
    return result
    }, { maxWait: 5000, timeout: 15000 })
  } catch (error) {
    // A lock wait on a concurrent restock, or a busy pool, can outlast the transaction limits. It rolled back, so nothing changed: say so and let the operator retry.
    if (error instanceof Prisma.PrismaClientKnownRequestError && (error.code === 'P2028' || error.code === 'P2034')) {
      return { success: false, error: 'The return could not be updated because the database was busy. Nothing was changed; try again.' }
    }
    throw error
  }
  if (written.count === 0) {
    return { success: false, error: 'This Mintsoft return has already been restocked.' }
  }

  await logActivity({
    entityType: 'SYNC',
    entityId: item.id,
    tag: 'sync',
    action: 'mintsoft_return_inbox_updated',
    description: `Updated Mintsoft return ${item.externalReturnId} from ${item.status} to ${parsedStatus.data}`,
    metadata: {
      previousStatus: item.status,
      nextStatus: parsedStatus.data,
    },
  })

  revalidatePath('/sync')
  return { success: true }
}

export async function restockMintsoftReturnInboxItem(
  input: unknown,
): Promise<{ success: boolean; error?: string; message?: string }> {
  await requireMintsoftReturnsWriteAccess()

  const parsedInput = MintsoftReturnRestockInputSchema.safeParse(input)
  if (!parsedInput.success) {
    return { success: false, error: getValidationErrorMessage(parsedInput.error) }
  }

  const data = parsedInput.data
  let returnedProductIds: string[] = []
  let successMessage = 'Mintsoft return restocked.'
  let activityMetadata: WmsReturnRestockActivityMetadata | null = null

  // Pool read before the transaction: the ledger an arrival that clears a refund's Stock in Transit would post to.
  const receiptAccounting = await readReceiptAccounting()
  // Switch return_condition_check_enabled, read once before the transaction: with it on, the condition must agree with the warehouse.
  const conditionCheck = await readReturnConditionCheckEnabled(db)

  try {
    await db.$transaction(async (tx) => {
      const out = await restockWmsReturnInboxTx(tx, data, { receiptAccounting, conditionCheck, connector: 'mintsoft', connectorLabel: 'Mintsoft' })
      returnedProductIds = out.returnedProductIds
      successMessage = out.successMessage
      activityMetadata = out.activityMetadata
    })
  } catch (error) {
    if (error instanceof UnsellableAtThreePlRefusal) {
      const route = await loadWmsWriteOffRoute(db, [error.warehouseId]).catch((): WmsWriteOffRoute => ({ mode: 'UNKNOWN' }))
      return { success: false, error: wmsUnsellableReturnRefusal(route) }
    }
    if (error instanceof ReturnExpectationError && error.code === 'awaiting_refund_valuation') {
      return {
        success: false,
        error: 'This return is held: the refund it belongs to has not been valued yet (its accounting is still being staged). Nothing was restocked. Try again once the refund has been valued; nothing retries this automatically.',
      }
    }
    if (error instanceof ReturnExpectationError && (error.code === 'writeoff_journal_not_configured' || error.code === 'writeoff_journal_held' || error.code === 'writeoff_journal_refused' || error.code === 'writeoff_accounts_not_configured')) {
      return {
        success: false,
        error: 'This return closes a return document that has written-off units, and the cost-of-sales journal for them cannot be posted right now (the inventory adjustment journal is switched off or held, or the Cost of goods sold / Stock in Transit account is not mapped, or the accounting system refused it). Nothing was restocked. Clear that, then restock again.',
      }
    }
    return {
      success: false,
      error: error instanceof Error ? error.message : 'Failed to restock Mintsoft return.',
    }
  }

  if (returnedProductIds.length > 0) {
    try {
      const { enqueueStockSync } = await import('@/lib/shopping')
      await enqueueStockSync([...new Set(returnedProductIds)], 'IMS_CHANGE')
    } catch (syncError) {
      console.error(syncError)
    }
  }

  const metadata = activityMetadata as WmsReturnRestockActivityMetadata | null
  if (metadata) {
    await logActivity({
      entityType: 'SYNC',
      entityId: metadata.inboxId,
      tag: 'sync',
      action: 'mintsoft_return_restocked',
      description: `Restocked Mintsoft return ${metadata.externalReturnId} into warehouse ${metadata.warehouseCode}`,
      metadata,
    })
  }

  revalidatePath('/sync')
  return { success: true, message: successMessage }
}


export async function deleteMintsoftBinding(
  id: unknown,
): Promise<{ success: boolean; error?: string }> {
  await requireMintsoftWriteAccess()

  const parsedId = MintsoftBindingDeleteSchema.safeParse(id)
  if (!parsedId.success) {
    return { success: false, error: getValidationErrorMessage(parsedId.error) }
  }

  const binding = await db.externalWmsBinding.findFirst({
    where: { id: parsedId.data, connector: 'mintsoft' },
    select: {
      id: true,
      warehouseId: true,
    },
  })
  if (!binding) {
    return { success: false, error: 'Binding not found.' }
  }

  await createMintsoftBindingHandover(binding.id, 'manual:deactivate')
  await db.externalWmsBinding.update({
    where: { id: binding.id },
    data: {
      active: false,
      stockSyncMode: 'DISABLED',
      stockMasterSystem: 'IMS',
    },
  })

  await logActivity({
    entityType: 'SYNC',
    entityId: binding.id,
    tag: 'sync',
    action: 'mintsoft_binding_deactivated',
    description: 'Deactivated Mintsoft warehouse binding',
    metadata: { id: binding.id, warehouseId: binding.warehouseId },
  })

  revalidatePath('/sync')
  return { success: true }
}
