import type { WmsAmbiguousCreateResolution, WmsMergedItemRemoval, WmsMergedSurvivorLookup, WmsAsnInput, WmsAsnRef, WmsBundleDto, WmsBundleRef, WmsConnectionCheck, WmsConnector, WmsOrderCancelResult, WmsOrderHoldResult, WmsExpectedOrder, WmsOrderItemRef, WmsOrderPart, WmsOrderPushInput, WmsOrderPushResult, WmsOrderStatus, WmsOrderUpdateResult, WmsProductContentResult, WmsProductContentUpdate, WmsProductDeleteResult, WmsProductDto, WmsProductRef, WmsReturnRecord, WmsStockLine, WmsSupplierCreateInput, WmsSupplierCreateResult, WmsSupplierRef, WmsUpsertProductOptions, WmsWarehouseRef } from '@/lib/connectors/wms/types'
import {
  getMintsoftApiConfiguration,
  isMintsoftConfigured,
  verifyMintsoftWebhookSignature,
} from './api/auth'
import { updateMintsoftProductContent } from './api/product-content'
import { createMintsoftAsn, createMintsoftBundle, deleteMintsoftProduct, fetchMintsoftAsnById, fetchMintsoftBundle, fetchMintsoftProduct, fetchMintsoftProductBySku, fetchMintsoftReturns, fetchMintsoftStockLevels, fetchMintsoftWarehouses, upsertMintsoftProduct } from './api/client'
import { fetchMintsoftOrderList, fetchMintsoftOrderStatus, fetchMintsoftOrderParts, fetchMintsoftPartItems, probeMintsoftOrderPresence } from './api/orders'
import { addMintsoftOrderComment, readMintsoftOrderItemRefs, readMintsoftOwnOrderItemRefs, cancelMintsoftOrder, holdMintsoftOrderForMerge, findMintsoftMergedSurvivor, pushMintsoftOrder, resolveMintsoftPushInput, removeMintsoftOrderItems, reconcileMintsoftAmbiguousCreate, probeMintsoftOrderAmendable, updateMintsoftOrder, verifyMintsoftPushedOrder } from './api/order-push'
import { createMintsoftSupplier, fetchMintsoftSuppliers } from './api/suppliers'
import { MintsoftAuthModeError, MINTSOFT_AUTH_MODES, parseMintsoftPositiveId } from './settings/schema'
import { getSettingValue } from '@/lib/settings-store'

const CONNECTOR = 'Mintsoft'

async function getRequiredMintsoftClientId(): Promise<number> {
  const clientId = parseMintsoftPositiveId(await getSettingValue('mintsoft_client_id'))
  if (clientId === null) {
    throw new Error(
      'Mintsoft per-order lookup requires mintsoft_client_id — refusing an unscoped cross-client request',
    )
  }
  return clientId
}

export class MintsoftConnector implements WmsConnector {
  readonly id = 'mintsoft' as const
  readonly name = CONNECTOR

  async isConfigured(): Promise<boolean> {
    return isMintsoftConfigured()
  }

  async validateConnection(): Promise<WmsConnectionCheck> {
    // Resolving `isConfigured()` reads the settings and can throw (a malformed auth mode, an unreadable row), and this method answers
    // with a result, never a rejection.
    let configured: boolean
    try {
      configured = await this.isConfigured()
    } catch (error) {
      // Neither message carries the stored value or the underlying error: a key pasted into the auth mode field, or a database
      // address, must not reach the screen.
      return {
        success: false,
        error: error instanceof MintsoftAuthModeError
          ? `Mintsoft auth mode is not recognised (expected ${MINTSOFT_AUTH_MODES.join(' or ')}). Correct the stored setting or MINTSOFT_AUTH_MODE.`
          : 'Mintsoft connection settings could not be read',
      }
    }
    if (!configured) {
      return {
        success: false,
        error: 'Mintsoft connection is not configured',
      }
    }

    try {
      await fetchMintsoftWarehouses()
      return { success: true }
    } catch (error) {
      return {
        success: false,
        error: error instanceof Error ? error.message : 'Mintsoft connection validation failed',
      }
    }
  }

  async fetchWarehouses(): Promise<WmsWarehouseRef[]> {
    return fetchMintsoftWarehouses()
  }

  async fetchStockLevels(externalWarehouseId: string): Promise<WmsStockLine[]> {
    return fetchMintsoftStockLevels(externalWarehouseId)
  }

  async fetchProduct(externalProductId: string): Promise<WmsProductRef | null> {
    return fetchMintsoftProduct(externalProductId)
  }

  async fetchProductBySku(sku: string): Promise<WmsProductRef | null> {
    return fetchMintsoftProductBySku(sku)
  }

  // The write methods of the WmsConnector contract take a producer-side clearance as their last argument (see WmsWriteClearance). It is a
  // compile-time token that this class does not need: every caller holds a WmsConnector and the type checker requires the clearance there.
  async upsertProduct(product: WmsProductDto, options?: WmsUpsertProductOptions): Promise<WmsProductRef> {
    return upsertMintsoftProduct(product, options)
  }

  async updateProductContent(update: WmsProductContentUpdate): Promise<WmsProductContentResult> {
    return updateMintsoftProductContent(update)
  }

  async deleteProduct(externalProductId: string): Promise<WmsProductDeleteResult> {
    return deleteMintsoftProduct(externalProductId)
  }

  async createAsn(input: WmsAsnInput): Promise<WmsAsnRef> {
    return createMintsoftAsn(input)
  }

  async listSuppliers(options?: { pauseMs?: number; sleep?: (ms: number) => Promise<void> }): Promise<WmsSupplierRef[]> {
    return fetchMintsoftSuppliers(options)
  }

  async createSupplier(input: WmsSupplierCreateInput): Promise<WmsSupplierCreateResult> {
    return createMintsoftSupplier(input)
  }

  async fetchAsnById(externalAsnId: string): Promise<WmsAsnRef | null> {
    return fetchMintsoftAsnById(externalAsnId)
  }

  async pollReturns(since: Date): Promise<WmsReturnRecord[]> {
    return fetchMintsoftReturns(since)
  }

  async createBundle(input: WmsBundleDto, options?: { beforeSend?: () => Promise<boolean> }): Promise<WmsBundleRef> {
    return createMintsoftBundle(input, options)
  }

  async fetchBundle(externalProductId: string): Promise<WmsBundleRef | null> {
    return fetchMintsoftBundle(externalProductId)
  }

  async fetchOrderStatus(orderNumber: string): Promise<WmsOrderStatus | null> {
    return fetchMintsoftOrderStatus(orderNumber, await getRequiredMintsoftClientId())
  }

  /**
   * Mintsoft compares `SinceLastUpdated` against `LastUpdated` in the tenant DATABASE'S timezone,
   * NOT UTC (verified live: the tenant runs Europe/London, so `LastUpdated` sits +1h under BST).
   *
   * It lives HERE, on the connector, because it is a fact about this warehouse — PR #680 (WMS connector removal)
   * round 4 (Codex HIGH 1) moved it off `DISPATCH_DELTA_DEFAULT_TIMEZONE` in the generic sweep, where
   * it was the default EVERY connector's delta fell back to. A second connector whose cursor is
   * compared in UTC (or in any other tenant zone) would have had its window shifted by an hour and
   * silently skipped whatever changed in the gap.
   *
   * Overridable per-tenant by the `mintsoft_api_timezone` setting row; `"UTC"` (or an invalid zone)
   * disables the conversion.
   */
  readonly deltaCursorTimeZone = 'Europe/London'

  async fetchOrderDelta(sinceIso: string): Promise<WmsOrderStatus[]> {
    // FAIL CLOSED: the delta MUST be scoped to our own ClientId. Mintsoft is a
    // shared 3PL tenant, so an unscoped Order/List returns every client's orders
    // — and matching a foreign row to a local link by order number alone could
    // mark OUR order shipped off a FOREIGN despatch. Without a valid
    // mintsoft_client_id we refuse (fetchMintsoftOrderList throws on a null
    // clientId); the sweep also gates on this so we normally never get here
    // unscoped. Channel/Warehouse are optional extra scoping filters.
    const [clientId, channelId, warehouseId] = await Promise.all([
      getSettingValue('mintsoft_client_id'),
      getSettingValue('mintsoft_channel_id'),
      getSettingValue('mintsoft_warehouse_id'),
    ])
    return fetchMintsoftOrderList({
      sinceLastUpdated: sinceIso,
      clientId: parseMintsoftPositiveId(clientId),
      channelId: parseMintsoftPositiveId(channelId) ?? undefined,
      warehouseId: parseMintsoftPositiveId(warehouseId) ?? undefined,
    })
  }

  async probeOrderPresence(orderNumber: string): Promise<'FOUND' | 'MISSING' | 'AMBIGUOUS'> {
    return probeMintsoftOrderPresence(orderNumber, await getRequiredMintsoftClientId())
  }

  async fetchOrderParts(orderNumber: string): Promise<WmsOrderPart[]> {
    return fetchMintsoftOrderParts(orderNumber, await getRequiredMintsoftClientId())
  }

  async fetchOrderPartItems(externalPartId: string): Promise<Array<{ sku: string; qty: number }>> {
    return fetchMintsoftPartItems(externalPartId, await getRequiredMintsoftClientId())
  }

  async resolvePushInput(input: WmsOrderPushInput): Promise<WmsOrderPushInput> {
    return resolveMintsoftPushInput(input)
  }

  async pushOrder(input: WmsOrderPushInput): Promise<WmsOrderPushResult> {
    return pushMintsoftOrder(input)
  }

  /** o3d-bjc.8: prove a minted id is ours. A READ; it mutates nothing. */
  async verifyPushedOrder(
    externalOrderId: string,
    reference: { orderNumber: string | null; externalReference: string | null },
  ): Promise<'ours' | 'foreign' | 'unknown'> {
    return verifyMintsoftPushedOrder(externalOrderId, reference)
  }

  /** A READ. Resolves a create whose outcome was never recorded; mutates nothing. */
  async reconcileAmbiguousCreate(reference: { orderNumber: string; externalReference: string }): Promise<WmsAmbiguousCreateResolution> {
    return reconcileMintsoftAmbiguousCreate(reference)
  }

  /** A READ. Was this order merged into another? Mutates nothing. */
  async findMergedSurvivor(orderNumber: string): Promise<WmsMergedSurvivorLookup> {
    return findMintsoftMergedSurvivor(orderNumber)
  }

  async updateOrder(externalOrderId: string, input: WmsOrderPushInput): Promise<WmsOrderUpdateResult> {
    return updateMintsoftOrder(externalOrderId, input)
  }

  /** A READ, the amend gate without the write: may this warehouse order still be amended? Mutates nothing. */
  async probeOrderAmendable(externalOrderId: string, expectedOrderNumber: string | null) {
    return probeMintsoftOrderAmendable(externalOrderId, expectedOrderNumber)
  }

  async fetchOrderItemRefs(externalOrderId: string): Promise<WmsOrderItemRef[]> {
    return readMintsoftOrderItemRefs(externalOrderId)
  }

  async fetchOwnOrderItemRefs(externalOrderId: string): Promise<WmsOrderItemRef[] | null> {
    return readMintsoftOwnOrderItemRefs(externalOrderId)
  }

  async cancelOrder(externalOrderId: string, expected: WmsExpectedOrder): Promise<WmsOrderCancelResult> {
    return cancelMintsoftOrder(externalOrderId, { expectedOrderNumber: expected.orderNumber })
  }

  /** A WRITE (GET MarkAwaitingConfirmation): a merge hold. No release verb exists on purpose. */
  async holdOrder(externalOrderId: string, expected: WmsExpectedOrder): Promise<WmsOrderHoldResult> {
    return holdMintsoftOrderForMerge(externalOrderId, { expectedOrderNumber: expected.orderNumber })
  }

  async cancelMergedOrder(externalOrderId: string, expected: WmsExpectedOrder, items: WmsOrderItemRef[]): Promise<WmsOrderCancelResult> {
    return cancelMintsoftOrder(externalOrderId, { expectedOrderNumber: expected.orderNumber, onlyLines: items })
  }

  async removeOrderItems(externalOrderId: string, expected: WmsExpectedOrder, items: WmsOrderItemRef[]): Promise<WmsMergedItemRemoval> {
    return removeMintsoftOrderItems(externalOrderId, expected.orderNumber, items)
  }

  async addOrderComment(externalOrderId: string, comment: string): Promise<void> {
    return addMintsoftOrderComment(externalOrderId, comment)
  }

  async verifyWebhookSignature(
    rawBody: string,
    signatureHeader: string | null,
    options?: { timestamp?: string | null },
  ): Promise<boolean> {
    const { webhookSecret } = await getMintsoftApiConfiguration()
    if (!webhookSecret) return false
    return verifyMintsoftWebhookSignature(rawBody, signatureHeader, webhookSecret, {
      timestamp: options?.timestamp,
    })
  }
}

export {
  DEFAULT_MINTSOFT_CONNECTION_LABEL,
  extractMintsoftAuthToken,
  getMintsoftAccessToken,
  getMintsoftApiConfiguration,
  getMintsoftConnectionRecord,
  clearCachedMintsoftTokenForFixedKeyMode,
  withMintsoftAuthModeTransition,
  invalidateMintsoftAccessToken,
  isMintsoftConfigured,
  isMintsoftFixedKeyMode,
  MINTSOFT_AUTH_TOKEN_KEY,
  normalizeMintsoftBaseUrl,
  testMintsoftConnectionSettings,
  testMintsoftFixedApiKey,
  validateMintsoftBaseUrl,
  verifyMintsoftWebhookSignature,
} from './api/auth'
export {
  buildMintsoftAsnFetchByIdRequest,
  buildMintsoftAsnCreateRequest,
  buildMintsoftBundleCreateRequest,
  createMintsoftAsn,
  createMintsoftBundle,
  fetchMintsoftAsnById,
  fetchMintsoftAsnListRows,
  fetchMintsoftAsns,
  fetchMintsoftAsnsForDuplicateRecovery,
  MINTSOFT_ASN_LIST_RECENT_WINDOW_DAYS,
  mintsoftAsnListRecentWindowSince,
  MintsoftAsnListIncompleteError,
  MintsoftAsnCreateRejectedError,
  MintsoftAsnCreateVerificationError,
  MintsoftAsnQuantityNotRepresentableError,
  mintsoftAsnExpectationFromCreateInput,
  fetchMintsoftBundle,
  fetchMintsoftProduct,
  fetchMintsoftProductBySku,
  fetchMintsoftReturns,
  fetchMintsoftStockLevels,
  fetchMintsoftWarehouses,
  mintsoftRequest,
  upsertMintsoftProduct,
} from './api/client'
export {
  decideMintsoftAsnCreation,
  findRecoverableMintsoftAsn,
  MintsoftAsnRecoveryAmbiguousMatchError,
  MintsoftAsnRecoveryLineIdentityUnreadableError,
  MintsoftAsnRecoveryLineSetOverlapError,
  MintsoftAsnRecoveryMapUnreadableError,
  MintsoftAsnRecoveryQuantityConflictError,
  MintsoftAsnRecoveryQuantityRoundedError,
  MintsoftAsnRecoveryQuantityUnreadableError,
  MintsoftAsnRecoveryWarehouseMismatchError,
  type MintsoftAsnRecoveryCriteria,
} from './api/asn-recovery'
export {
  compareMintsoftAsnAgainstExpectation,
  describeMintsoftAsnDifference,
  isProofThatMintsoftAsnIsNotThisOne,
  readMintsoftAsnMapState,
  requireMintsoftAsnCreationVerdict,
  MINTSOFT_ASN_DIFFERENCE_KINDS,
  type MintsoftAsnCreationVerdict,
  type MintsoftAsnDifference,
  type MintsoftAsnExpectation,
  type MintsoftAsnMapKnowledge,
  type MintsoftAsnMapState,
} from './api/asn-creation-rule'
export { fetchMintsoftOrderList, fetchMintsoftOrderStatus, normalizeMintsoftOrderRow } from './api/orders'
export { cancelMintsoftOrder, pushMintsoftOrder, updateMintsoftOrder } from './api/order-push'
export {
  normalizeMintsoftAsn,
  normalizeMintsoftAsnLine,
  normalizeMintsoftBundle,
  normalizeMintsoftBundleItem,
  extractMintsoftArrayPayload,
  extractMintsoftObjectPayload,
  normalizeMintsoftProduct,
  normalizeMintsoftProductListItem,
  normalizeMintsoftReturn,
  normalizeMintsoftStockLevels,
  normalizeMintsoftStockLine,
  normalizeMintsoftWarehouse,
} from './api/normalizers'
export {
  getMintsoftSettings,
  MINTSOFT_AUTH_MODES,
  MINTSOFT_DEFAULT_ADMIN_ORDER_URL_TEMPLATE,
  mintsoftDeltaScopeChanged,
  mintsoftDeltaScopeToken,
  MINTSOFT_SETTING_KEYS,
  MintsoftAuthModeError,
  parseMintsoftAuthMode,
  parseMintsoftPositiveId,
  resolveMintsoftAuthMode,
  type MintsoftAuthMode,
  type MintsoftDeltaScope,
  type MintsoftSettings,
} from './settings/schema'
