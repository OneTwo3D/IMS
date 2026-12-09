import { getMintsoftAccessToken, getMintsoftApiConfiguration } from './auth'
import { isMintsoftLoginForbidden, MINTSOFT_POLL_NEEDS_KEY_TEXT } from './auth-no-login'
import { BUNDLE_CLAIM_CHANGED_TEXT } from '../sync/bundle-create-outcome'
import type { WmsAsnInput, WmsAsnPackagingType, WmsAsnRef, WmsBundleDto, WmsBundleRef, WmsProductDeleteResult, WmsClearableProductField, WmsClearClaim, WmsProductClearOutcome, WmsProductDto, WmsProductRef, WmsReturnRecord, WmsStockLine, WmsUpsertProductOptions, WmsWarehouseRef } from '@/lib/connectors/wms/types'
import {
  readMintsoftAsnItemExpectedQuantity,
  readMintsoftAsnItemLineIdentity,
  requireMintsoftAsnIsTheOneRequested,
  type MintsoftAsnExpectation,
} from './asn-creation-rule'
import { readMintsoftAsnItemReceipt } from './asn-quantities'
import { readMintsoftAsnWireStatusField } from './asn-status'
import { classifyMintsoftRequest } from './read-allowlist'
import { MINTSOFT_ASN_SUPPLIER_FIELD } from '../suppliers/contract'
import { mintsoftEgressHold, mintsoftEgressRefusalText, mintsoftHopGate } from '../producer-egress'
import * as connectorTransport from '@/lib/security/connector-fetch'
import { isOutboundWriteHeldError } from '@/lib/security/outbound-write-grant'
import { outboundTextAfterEarlierSend } from '@/lib/security/outbound-write-hold-constants'
import { clampCustomsDescription } from '@/lib/trade/customs-description'
import {
  extractMintsoftArrayPayload,
  countMintsoftAsnWireItems,
  normalizeMintsoftAsn,
  normalizeMintsoftBundle,
  extractMintsoftObjectPayload,
  normalizeMintsoftProduct,
  normalizeMintsoftReturn,
  normalizeMintsoftStockLevels,
  normalizeMintsoftWarehouse,
} from './normalizers'
import { describeUpstreamBody } from '@/lib/observability/upstream-body'

export type MintsoftRequestResult<T> = {
  data: T | null
  error?: string
  status: number
  /**
   * Redirect hops followed to produce this response; null when unknown. A response that followed a redirect
   * proves nothing about the ORIGINAL request, so it is never used as proof that a request was not processed.
   */
  redirectsFollowed?: number | null
  /**
   * True when the outbound-write hold refused the request before it left IMS (error carries the hold's
   * text). Mintsoft did not see it, so it is neither a Mintsoft rejection nor a network fault.
   */
  held?: true
}

function buildMintsoftRequestUrl(path: string, baseUrl: string): URL {
  const normalizedBaseUrl = baseUrl.endsWith('/') ? baseUrl : `${baseUrl}/`
  const normalizedPath = path.replace(/^\/+/, '')
  return new URL(normalizedPath, normalizedBaseUrl)
}

function buildMintsoftRequestHeaders(baseUrl: string, init: RequestInit | undefined): HeadersInit {
  const url = buildMintsoftRequestUrl('/', baseUrl)
  const e2eSecret = process.env.E2E_ROUTE_SECRET?.trim()

  return {
    Accept: 'application/json',
    'Content-Type': 'application/json',
    ...(e2eSecret && url.pathname.startsWith('/api/e2e/mintsoft')
      ? { 'x-e2e-secret': e2eSecret }
      : {}),
    ...init?.headers,
  }
}

async function sendMintsoftRequest<T>(
  path: string,
  baseUrl: string,
  apiKey: string,
  init: RequestInit | undefined,
  clientId: string,
): Promise<MintsoftRequestResult<T>> {
  const response = await connectorTransport.connectorFetch(buildMintsoftRequestUrl(path, baseUrl), {
    ...init,
    headers: {
      ...buildMintsoftRequestHeaders(baseUrl, init),
      'ms-apikey': apiKey,
    },
    cache: 'no-store',
  }, {
    connectorName: 'Mintsoft',
    allowE2eLocalHttp: true,
    outboundWriteContext: { writeScopeId: clientId },
    // The producer hold on EVERY hop: Mintsoft mutates through GET, so an allowed read can redirect to a write-classified path
    // (GET /api/Order/5 -> /api/Order/5/Cancel). The legacy outbound grant is judged per hop by the transport; this judges the producer
    // hold per hop. A redirect hop means the earlier request was sent, so the text is the maybe-sent one, never a pure hold.
    hopGate: mintsoftHopGate,
  })

  // Hop provenance, or null when the transport does not provide it (a stand-in transport, a response that did not
  // come from connectorFetch): unknown is treated as NOT proof (see mintsoftRequest).
  const redirectsFollowed = typeof connectorTransport.connectorFetchRedirectsFollowed === 'function'
    ? connectorTransport.connectorFetchRedirectsFollowed(response)
    : null

  if (!response.ok) {
    return {
      data: null,
      error: `Mintsoft request failed with status ${response.status}`,
      status: response.status,
      redirectsFollowed,
    }
  }

  if (response.status === 204) {
    return {
      data: null,
      status: response.status,
      redirectsFollowed,
    }
  }

  return {
    data: (await response.json()) as T,
    status: response.status,
    redirectsFollowed,
  }
}

export async function mintsoftRequest<T>(
  path: string,
  init?: RequestInit,
): Promise<MintsoftRequestResult<T>> {
  // The last barrier of the producer-side hold: with enforcement on and Mintsoft not in its live phase, no WRITE leaves IMS,
  // whatever asked (an order create, amend or cancel, a comment, a product, a bundle, an ASN). It sits BEFORE the configuration
  // read and the key lookup, so a held write cannot even mint a key. Reads are never touched. Reported in the outbound-write
  // hold's own shape and text (`held: true`), so every queue that already treats a hold as "nothing sent, no attempt spent"
  // treats this the same way. Unenforced (the default), this is one pure environment read that answers "not held".
  const egressHold = mintsoftEgressHold()
  if (egressHold.held) {
    const pathname = path.split('?')[0] ?? path
    if (classifyMintsoftRequest(init?.method ?? 'GET', pathname).class === 'write') {
      return {
        data: null,
        error: mintsoftEgressRefusalText(egressHold, { method: (init?.method ?? 'GET').toUpperCase(), target: pathname }),
        status: 500,
        held: true,
      }
    }
  }
  const config = await getMintsoftApiConfiguration()
  if (!config.baseUrl) {
    return {
      data: null,
      error: 'Mintsoft connection is not configured',
      status: 400,
    }
  }

  // Set when a 401 was seen that does NOT prove the request unprocessed (see below).
  let earlierResponseUnproven = false
  try {
    const apiKey = await getMintsoftAccessToken()
    const firstAttempt = await sendMintsoftRequest<T>(path, config.baseUrl, apiKey, init, config.clientId ?? '')
    // ONLY AN HTTP 401 REACHES THE REFRESH STEP. A 401 is treated as proof the request was NOT processed only
    // under the settled rule below; every other outcome (403, 404, 409, 422, 5xx, a timeout, a transport error)
    // proves nothing, is returned as an ordinary failure, and never reaches the refresh step.
    //
    // THE RULE: a 401 is proof of non-processing ONLY if it came straight back from the ORIGINAL request with
    // ZERO redirect hops followed (Mintsoft refuses an unauthenticated request before its handler runs, so a
    // create that drew that 401 created nothing). A 401 after a followed redirect, or with an unknown hop count,
    // may have come from a later hop after an earlier one processed the request, so it is NOT proof.
    //
    // RESIDUAL, accepted by the owner's rule as an inter-system limit: a gateway or proxy in front of Mintsoft
    // that answers 401 AFTER the origin processed the request cannot be told apart from Mintsoft itself.
    const provenUnprocessed = firstAttempt.status === 401 && firstAttempt.redirectsFollowed === 0
    if (firstAttempt.status !== 401) {
      return firstAttempt
    }
    earlierResponseUnproven = !provenUnprocessed

    // o3d-092: in fixed-key mode a 401 means the operator's key is wrong or was
    // rotated out from under us by something else. There is nothing to refresh
    // — and re-authenticating would MINT A NEW TENANT KEY, breaking the
    // woocommerce-mintsoft-sync sweep and the shipping-label service that
    // share it. So surface the 401 instead of retrying: no invalidate (the
    // cached-token row is not what we authenticated with), no replay.
    if (config.authMode === 'api_key') {
      return {
        ...firstAttempt,
        error: firstAttempt.error
          ?? 'Mintsoft rejected the fixed API key (401). Not re-authenticating: that would '
            + 'regenerate the tenant API key and break the other Mintsoft integrations. '
            + 'Check that the configured key is current.',
      }
    }

    // AN UNPROVEN 401 ON A MUTATING REQUEST IS NEVER REFRESHED-AND-REPLAYED. If the 401 came after a followed
    // redirect (or with an unknown hop count) the original request may already have taken effect at an earlier
    // hop; replaying the same PUT/POST could duplicate it. Stop and report a maybe-sent outcome so the caller
    // parks/reconciles. A proven zero-hop 401 (nothing processed) may refresh and replay, and a READ (the
    // allow-list) may always refresh and replay, since repeating a read cannot duplicate anything.
    if (earlierResponseUnproven && classifyMintsoftRequest(init?.method ?? 'GET', path.split('?')[0] ?? path).class === 'write') {
      return {
        data: null,
        error: outboundTextAfterEarlierSend(
          'refusal (Mintsoft): the response was a 401 that came after a followed redirect or with unknown provenance, so it does not prove the request was not processed; IMS did not refresh the key and replay it.',
          'Mintsoft',
        ),
        status: 500,
      }
    }

    // A scheduled poll never renews the key (a login replaces the tenant's key): report the 401 and stop. The stored
    // key is left alone, so nothing is deleted behind the operator's back.
    if (isMintsoftLoginForbidden()) {
      return { ...firstAttempt, error: `${firstAttempt.error ?? 'Mintsoft rejected the API key (401).'} ${MINTSOFT_POLL_NEEDS_KEY_TEXT}` }
    }

    // The stored key is NOT deleted before the refresh. The refresh is POST /api/Auth, which the outbound-write hold refuses (and which
    // can fail on its own): deleting first left a held or failed refresh with no key at all, so even reads stopped. A refresh that
    // succeeds persists the new key over the old one; one that is refused or fails throws and leaves the stored key as it was.
    const refreshedApiKey = await getMintsoftAccessToken({ forceRefresh: true, refusedKey: apiKey })
    return sendMintsoftRequest<T>(path, config.baseUrl, refreshedApiKey, init, config.clientId ?? '')
  } catch (error) {
    if (isOutboundWriteHeldError(error) && error.nothingSent && earlierResponseUnproven) {
      // A hold on the key refresh that followed a 401 which is NOT proof of non-processing (it came after a
      // followed redirect, or its hop count is unknown): the original request may have taken effect.
      return { data: null, error: outboundTextAfterEarlierSend(error.message, 'Mintsoft'), status: 500 }
    }
    if (isOutboundWriteHeldError(error)) {
      return error.nothingSent
        ? { data: null, error: error.message, status: 500, held: true }
        : { data: null, error: error.message, status: 500 }
    }
    return {
      data: null,
      error: error instanceof Error ? error.message : 'Mintsoft request failed',
      status: 500,
    }
  }
}

export async function fetchMintsoftWarehouses(): Promise<WmsWarehouseRef[]> {
  const result = await mintsoftRequest<unknown>('/api/Warehouse')
  if (result.error) {
    throw new Error(result.error)
  }

  return extractMintsoftArrayPayload(result.data)
    .map((item) => normalizeMintsoftWarehouse(item))
    .filter((item): item is WmsWarehouseRef => Boolean(item))
}

export async function fetchMintsoftStockLevels(externalWarehouseId: string): Promise<WmsStockLine[]> {
  const query = new URLSearchParams({ WarehouseId: externalWarehouseId.trim() })
  const result = await mintsoftRequest<unknown>(`/api/Product/StockLevels?${query.toString()}`)
  if (result.error) {
    throw new Error(result.error)
  }

  // Fails closed (throws) on a malformed body, an unreadable row, a row without TotalStockLevel
  // (on hand) or a duplicate SKU: see normalizeMintsoftStockLevels (o3d-4pzls).
  return normalizeMintsoftStockLevels(result.data)
}

export async function fetchMintsoftProduct(externalProductId: string): Promise<WmsProductRef | null> {
  const result = await mintsoftRequest<unknown>(`/api/Product/${encodeURIComponent(externalProductId.trim())}`)
  if (result.status === 404) return null
  if (result.error) {
    throw new Error(result.error)
  }

  return normalizeMintsoftProduct(result.data)
}

/** Parse the bare ProductId returned by /api/Product/LookupProductId (0 = not found). */
export function parseMintsoftProductId(data: unknown): number | null {
  if (typeof data === 'number') return Number.isInteger(data) && data > 0 ? data : null
  if (typeof data === 'string') {
    const parsed = Number(data.trim())
    return Number.isInteger(parsed) && parsed > 0 ? parsed : null
  }
  return null
}

export async function fetchMintsoftProductBySku(sku: string): Promise<WmsProductRef | null> {
  const normalizedSku = sku.trim()
  if (!normalizedSku) return null

  // Mintsoft has no GET /api/Product?SKU filter (the base /api/Product GET is by
  // id only). Resolve SKU → ProductId via the dedicated lookup endpoint, then
  // fetch the full product by id — per the official Swagger, GET
  // /api/Product/LookupProductId?SKU= returns a bare int ProductId (0 = absent).
  const lookup = await mintsoftRequest<unknown>(`/api/Product/LookupProductId?${new URLSearchParams({ SKU: normalizedSku }).toString()}`)
  if (lookup.status === 404) return null
  if (lookup.error) {
    throw new Error(lookup.error)
  }

  const productId = parseMintsoftProductId(lookup.data)
  if (productId == null) return null

  const product = await fetchMintsoftProduct(String(productId))
  if (!product) return null
  // Guard against a stale/alt-SKU mapping: only adopt the product when its echoed
  // SKU matches the requested base SKU (case-insensitively — Mintsoft may echo a
  // different case), or the product doesn't echo a SKU at all.
  if (product.sku && product.sku.toLowerCase() !== normalizedSku.toLowerCase()) return null
  return product
}

/** Page size and page cap for the returns read. Mintsoft's list endpoints cap Limit at 100 (live: 400 "Limit must be less than or equal to 100"). */
export const MINTSOFT_RETURNS_PAGE_LIMIT = 100
export const MINTSOFT_RETURNS_MAX_PAGES = 50

type MintsoftReturnsRequest = (path: string) => Promise<{ data?: unknown; error?: string | null }>

/**
 * Reads returns one page at a time (PageNo / Limit, like the other Mintsoft list calls) until a short page. A page longer than the
 * page size means the endpoint ignored paging and sent everything in one response: that is taken as the whole answer. A page that
 * repeats the previous page's first record also means paging is ignored: stop instead of looping. Hitting the page cap logs a
 * warning, because later returns are then not read in this run.
 */
export async function readMintsoftReturnsPaged(request: MintsoftReturnsRequest, since: Date): Promise<WmsReturnRecord[]> {
  const out: WmsReturnRecord[] = []
  const seen = new Set<string>()
  let previousFirstId: string | null = null
  for (let pageNo = 1; pageNo <= MINTSOFT_RETURNS_MAX_PAGES; pageNo += 1) {
    const query = new URLSearchParams({ since: since.toISOString(), PageNo: String(pageNo), Limit: String(MINTSOFT_RETURNS_PAGE_LIMIT) })
    const result = await request(`/api/Returns?${query.toString()}`)
    if (result.error) throw new Error(result.error)
    const page = extractMintsoftArrayPayload(result.data)
      .map((item) => normalizeMintsoftReturn(item))
      .filter((item): item is WmsReturnRecord => Boolean(item))
    const firstId = page[0]?.externalReturnId ?? null
    if (pageNo > 1 && firstId !== null && firstId === previousFirstId) return out
    previousFirstId = firstId
    for (const record of page) {
      if (seen.has(record.externalReturnId)) continue
      seen.add(record.externalReturnId)
      out.push(record)
    }
    if (page.length !== MINTSOFT_RETURNS_PAGE_LIMIT) return out
  }
  console.warn(`[mintsoft returns] page cap reached (${MINTSOFT_RETURNS_MAX_PAGES} pages of ${MINTSOFT_RETURNS_PAGE_LIMIT}): returns beyond ${out.length} were not read this run`)
  return out
}

export async function fetchMintsoftReturns(since: Date): Promise<WmsReturnRecord[]> {
  return readMintsoftReturnsPaged((path) => mintsoftRequest<unknown>(path), since)
}

/**
 * How Mintsoft is told to ERASE a customs field. CONTRACT STATUS: tested live 2026-11-18 on one product (restored identical
 * afterwards). `POST /api/Product` blanks CommodityCode with `{ Code: '' }` (verified). CustomsDescription (`''` or null) and every
 * CountryOfManufacture form tried answer `Success: true, "Product Successfully Updated! Nothing to update/add"` and change
 * nothing, so those two are `unsupported`: never POSTed, and an operator clears them in Mintsoft by hand. Each supported
 * clear is sent as its own request, so a rejection is contained and reported rather than failing the update. There is no
 * barcode entry, on purpose.
 */
export type MintsoftClearWire =
  | { key: string; value: '' | { Code: '' }; verified: boolean; unsupported?: undefined }
  | { key: string; unsupported: true; verified: false; value?: undefined }

export const MINTSOFT_CLEAR_WIRE: Readonly<Record<WmsClearableProductField, MintsoftClearWire>> = {
  // Live test 2026-11-18: POST /api/Product with { CustomsDescription: '' } or null answers Success=true "Nothing to update/add" and changes nothing.
  customsDescription: { key: 'CustomsDescription', unsupported: true, verified: false },
  // Live test 2026-11-18: { CommodityCode: { Code: '' } } blanks the code.
  commodityCode: { key: 'CommodityCode', value: { Code: '' }, verified: true },
  // Live test 2026-11-18: every CountryOfManufacture form tried answers "Nothing to update/add" and changes nothing.
  countryOfManufacture: { key: 'CountryOfManufacture', unsupported: true, verified: false },
}

/** True when Mintsoft has an API way to clear the field. An unsupported field is never POSTed. */
export function mintsoftCanClear(field: WmsClearableProductField): boolean {
  return MINTSOFT_CLEAR_WIRE[field]?.unsupported !== true
}

/** Mintsoft answers Success=true with this message when a POST changed nothing: for a clear that is "not applied". */
export function isMintsoftNothingToUpdate(message: unknown): boolean {
  return typeof message === 'string' && /nothing to update/i.test(message)
}

/**
 * True when the product read back from Mintsoft shows the field empty. The only proof a clear worked: a POST that returned
 * no error proves nothing while the wire format is unverified.
 */
export function mintsoftFieldIsEmpty(raw: Record<string, unknown> | null | undefined, field: WmsClearableProductField): boolean {
  if (!raw) return false
  const emptyCode = (value: unknown): boolean => {
    if (value == null) return true
    if (typeof value === 'string') return value.trim() === ''
    if (typeof value === 'object') {
      const code = (value as Record<string, unknown>).Code ?? (value as Record<string, unknown>).code
      return code == null || (typeof code === 'string' && code.trim() === '')
    }
    return false
  }
  if (field === 'customsDescription') return emptyCode(raw.CustomsDescription)
  if (field === 'commodityCode') return emptyCode(raw.CommodityCode)
  const id = raw.CountryOfManufactureId
  return emptyCode(raw.CountryOfManufacture) && (id == null || id === 0 || id === '0')
}

/** The value Mintsoft holds for a clearable field, as text; null when the field is empty or the record was not read. */
export function mintsoftFieldValue(raw: Record<string, unknown> | null | undefined, field: WmsClearableProductField): string | null {
  if (!raw || mintsoftFieldIsEmpty(raw, field)) return null
  const value = field === 'customsDescription' ? raw.CustomsDescription : field === 'commodityCode' ? raw.CommodityCode : raw.CountryOfManufacture
  if (typeof value === 'string') return value.trim() || null
  if (value && typeof value === 'object') {
    const code = (value as Record<string, unknown>).Code ?? (value as Record<string, unknown>).code
    if (typeof code === 'string' && code.trim()) return code.trim()
  }
  return null
}

/**
 * The follow-up request that erases one customs field of an existing product. It carries the same body the update does
 * (so it can never be read as a partial replace that blanks other fields; barcode only when non-empty and not omitted)
 * with the one cleared field set explicitly.
 */
export function buildMintsoftProductClearRequest(
  product: WmsProductDto,
  field: WmsClearableProductField,
  options: WmsUpsertProductOptions,
): { path: string; method: 'POST'; body: string } {
  const externalProductId = options.externalProductId?.trim()
  if (!externalProductId) throw new Error('A Mintsoft clear needs an existing product id')
  const wire = MINTSOFT_CLEAR_WIRE[field]
  if (!wire) throw new Error(`${String(field)} cannot be cleared in Mintsoft`)
  if (wire.unsupported) throw new Error(`${String(field)} cannot be cleared through the Mintsoft API`)
  const payload = buildMintsoftProductPayload(product, options.omitBarcode ?? false, options.omitMpn ?? false)
  const id = /^\d+$/.test(externalProductId) ? Number.parseInt(externalProductId, 10) : externalProductId
  return { path: '/api/Product', method: 'POST', body: JSON.stringify({ ID: id, ...payload, [wire.key]: wire.value }) }
}

function buildMintsoftProductPayload(product: WmsProductDto, omitBarcode: boolean, omitMpn: boolean): Record<string, unknown> {
  const payload: Record<string, unknown> = {
    SKU: product.sku,
    Name: product.name,
  }

  const customsDescription = clampCustomsDescription(product.customsDescription)
  if (customsDescription) payload.CustomsDescription = customsDescription
  if (!omitBarcode && product.barcode) payload.EAN = product.barcode
  // The MPN goes to UPC. `product.mpn` is only ever set by the identifier split (flag on), so with the flag off this
  // line never fires and the payload is exactly what it was.
  if (!omitMpn && product.mpn) payload.UPC = product.mpn
  if (product.weightKg != null) payload.Weight = product.weightKg
  if (product.heightCm != null) payload.Height = product.heightCm
  if (product.widthCm != null) payload.Width = product.widthCm
  if (product.depthCm != null) payload.Depth = product.depthCm
  if (product.imageUrl) payload.ImageURL = product.imageUrl
  // Only ever present under the product parity setting (the DTO has no costPrice key otherwise), so with it off this never fires.
  if (product.costPrice != null) payload.CostPrice = product.costPrice
  if (product.commodityCode) payload.CommodityCode = { Code: product.commodityCode }
  if (product.countryOfManufacture) payload.CountryOfManufacture = { Code: product.countryOfManufacture }

  return payload
}

/**
 * The seven names `GET /api/ASN/GoodsInTypes` serves (read live 2026-09-24). `NewASN.GoodsInType` is
 * REQUIRED even though the swagger does not mark it so: a create without it comes back HTTP 200 with
 * `Success: false, Message: "Invalid GoodsInType:  See ASN/GoodsInTypes for valid types"` (o3d-vcw8).
 */
export const MINTSOFT_GOODS_IN_TYPES = [
  'TwentyFtContainer',
  'FortyFtContainer',
  'Pallet',
  'Carton',
  'FortyFtContainerHC',
  'FortyFiveFtContainer',
  'FortyFiveFtContainerHC',
] as const

export type MintsoftGoodsInType = typeof MINTSOFT_GOODS_IN_TYPES[number]

/**
 * IMS's packaging type as one of Mintsoft's goods-in types. Keyed by the whole union, so adding a packaging
 * type is a type error here rather than a `Success: false` at the warehouse. `Carton` is the fallback for a
 * reservation that names none: it is what 216 of this tenant's 223 ASNs use, and an ASN must carry one.
 */
const MINTSOFT_GOODS_IN_TYPE_BY_PACKAGING: Record<WmsAsnPackagingType, MintsoftGoodsInType> = {
  PARCEL: 'Carton',
  PALLET: 'Pallet',
  CONTAINER: 'TwentyFtContainer',
}

export function mintsoftGoodsInType(packagingType: WmsAsnPackagingType | null | undefined): MintsoftGoodsInType {
  return (packagingType ? MINTSOFT_GOODS_IN_TYPE_BY_PACKAGING[packagingType] : undefined) ?? 'Carton'
}

/**
 * `NewASN`, THE BODY MINTSOFT ACTUALLY ACCEPTS (o3d-vcw8, proven live 2026-09-24 by one owner-sanctioned
 * create — ASN 6117, read back and deleted). What IMS used to send — `Reference`, `Lines`, `ETA`, `Carrier`,
 * `PackagingType`, `PackageCount`, `CallbackUrl`, `AutoCallback` — is not this model; none of those names
 * exists on `NewASN`, so an accepted create would have stored an ASN with no reference and no items.
 *
 * `ClientId` IS NOT SENT, though `NewASN` declares it: our key is a client user and Mintsoft answers
 * "Client Users cannot specify a ClientId when creating an ASN!". Mintsoft sets it on the created row.
 *
 * `Quantity` IS THE PACKAGE COUNT, NOT A QUANTITY OF GOODS. The header quantity equalled the item sum on
 * only 3 of this tenant's 223 ASNs; on the ASN this contract was proven with, `Quantity: 1` with one item
 * of `QuantityExpected: 1` and `GoodsInType: "Carton"` came back as one carton. Units live on `Items[]`.
 *
 * `Carrier` and `SupplierReference` have NO home on `NewASN`, so they are preserved as labelled
 * `SupplierNotes` rather than dropped silently (the alternative o3d-vcw8 sanctions).
 */
function buildMintsoftAsnPayload(input: WmsAsnInput): Record<string, unknown> {
  const supplierNotes = [
    input.supplierReference?.trim() ? `Supplier reference: ${input.supplierReference.trim()}` : null,
    input.carrier?.trim() ? `Carrier: ${input.carrier.trim()}` : null,
  ].filter((note): note is string => Boolean(note)).join('\n')

  const payload: Record<string, unknown> = {
    WarehouseId: /^\d+$/.test(input.externalWarehouseId) ? Number.parseInt(input.externalWarehouseId, 10) : input.externalWarehouseId,
    POReference: input.reference,
    GoodsInType: mintsoftGoodsInType(input.packagingType),
    Quantity: Number.isInteger(input.packageCount) && (input.packageCount ?? 0) > 0 ? input.packageCount : 1,
    Items: input.lines.map((line) => ({
      SourceLineId: line.sourceLineId,
      ProductId: /^\d+$/.test(line.externalProductId) ? Number.parseInt(line.externalProductId, 10) : line.externalProductId,
      SKU: line.sku,
      Quantity: line.quantity,
    })),
  }
  if (supplierNotes) payload.SupplierNotes = supplierNotes
  // The mapped Mintsoft supplier (UNVERIFIED against the live tenant: see suppliers/contract.ts). Absent unless an operator confirmed a mapping, so
  // an unmapped ASN is byte-identical to what it was before suppliers existed.
  const supplierId = input.externalSupplierId?.trim()
  if (supplierId) payload[MINTSOFT_ASN_SUPPLIER_FIELD] = /^\d+$/.test(supplierId) ? Number.parseInt(supplierId, 10) : supplierId
  if (input.eta) payload.EstimatedDelivery = input.eta
  return payload
}

export class MintsoftAsnCreateRejectedError extends Error {
  constructor(message: string | null, raw: unknown) {
    super(
      `Mintsoft refused the ASN create: ${(message && describeUpstreamBody(message, { max: 300 })) || 'it answered without Success or an ASN id'}. `
      + 'Mintsoft answers a REFUSED create with HTTP 200 and Success: false, so nothing was created and no '
      + `ASN id exists to record (it replied ${describeUpstreamBody(raw, { max: 400 }) || 'nothing'}).`,
    )
    this.name = 'MintsoftAsnCreateRejectedError'
  }
}

export class MintsoftAsnCreateVerificationError extends Error {
  /**
   * THE ID IS RETAINED, NOT JUST PRINTED (round 6, Codex HIGH 1). The ASN exists at the live warehouse and
   * IMS recorded nothing, so the id is the only handle an operator has. Both creators read it off this
   * error and write it onto the failed sync job and an activity entry, where it can be queried later — a
   * message in a log line is not a record.
   */
  readonly externalAsnId: string

  constructor(externalAsnId: string, detail: string) {
    super(
      `Mintsoft reported ASN ${externalAsnId} created, but reading it back does not confirm what was sent: `
      + `${detail}. The ASN EXISTS at the warehouse and IMS has not recorded it, so nothing is being retried `
      + 'blindly: a retry looks it up by POReference and the item SourceLineIds first, and only an operator '
      + `can remove it (DELETE /api/ASN/${externalAsnId} is Mintsoft's only removal — there is no cancel).`,
    )
    this.name = 'MintsoftAsnCreateVerificationError'
    this.externalAsnId = externalAsnId
  }
}

/**
 * A QUANTITY MINTSOFT CANNOT STORE IS REFUSED BEFORE THE PUT, NOT AFTER IT (round 6, Codex HIGH 1).
 * `NewASNItem.Quantity` and `ASNItem.QuantityExpected` are int32, and IMS quantities can be fractional. A
 * fractional quantity sent to Mintsoft comes back rounded, which the read-back below refuses — correctly,
 * but by then the ASN exists at the warehouse and only an operator can delete it. There is nothing to be
 * gained by discovering that afterwards, so the create never leaves the box.
 */
export class MintsoftAsnQuantityNotRepresentableError extends Error {
  constructor(sourceLineId: string, quantity: number) {
    super(
      `Mintsoft cannot store the quantity ${quantity} that line ${sourceLineId} expects: an ASN item quantity `
      + 'is a whole number (int32) in Mintsoft, so this would be created at the warehouse as some other '
      + 'quantity and could never be reconciled with the reservation. NOTHING WAS SENT and no ASN was '
      + 'created: adjust the outstanding quantity to a whole number, then retry.',
    )
    this.name = 'MintsoftAsnQuantityNotRepresentableError'
  }
}

const MINTSOFT_INT32_MAX = 2147483647

/** Every `Items[].Quantity` Mintsoft could not store, refused before the request is built. */
function requireMintsoftCanStoreAsnQuantities(input: WmsAsnInput): void {
  for (const line of input.lines) {
    if (!Number.isFinite(line.quantity) || !Number.isInteger(line.quantity) || Math.abs(line.quantity) > MINTSOFT_INT32_MAX) {
      throw new MintsoftAsnQuantityNotRepresentableError(line.sourceLineId, line.quantity)
    }
  }
}

/** What the create asked for, in the form the shared rule compares a remote ASN against. */
export function mintsoftAsnExpectationFromCreateInput(input: WmsAsnInput): MintsoftAsnExpectation {
  return {
    reference: input.reference,
    externalWarehouseId: input.externalWarehouseId,
    lines: input.lines.map((line) => ({ sourceLineId: line.sourceLineId, expectedQty: line.quantity })),
  }
}

/**
 * EVERY MINTSOFT ASN CREATE FAILURE IS AN HTTP 200 (o3d-vcw8, three live attempts: two `Success: false`
 * with `ID: 0`, one `Success: true` with `ID: 6117`). The reply is a `ToolkitResult`, never an ASN, so
 * trusting the status code recorded a phantom ASN id of 0 as if an inbound delivery had been booked.
 * Success is `Success === true` AND `ID > 0`, and nothing else.
 */
export function readMintsoftAsnCreateResultId(data: unknown): number {
  const record = data && typeof data === 'object' && !Array.isArray(data) ? data as Record<string, unknown> : null
  const message = typeof record?.Message === 'string' ? record.Message : null
  const id = typeof record?.ID === 'number' && Number.isFinite(record.ID) ? record.ID : null
  if (record?.Success !== true || id == null || !Number.isInteger(id) || id <= 0) {
    throw new MintsoftAsnCreateRejectedError(message, data)
  }
  return id
}

/**
 * POST-CREATE VERIFICATION (o3d-vcw8; o3d-bhvu round 4 named this the real answer to duplicate recovery's
 * completeness residual). The `ToolkitResult` carries an id and nothing else, so the ASN is read back — and
 * the read-back is CHECKED, not just parsed, against the SAME rule the pre-create matcher uses
 * (`asn-creation-rule.ts`): the `POReference`, the EXACT item set, every `QuantityExpected` and the
 * `WarehouseId` must be what was sent.
 *
 * ROUND 6, CODEX HIGH 1 — IT USED TO CHECK THE REFERENCE AND THE PRESENCE OF EACH `SourceLineId` ONLY. A
 * read-back at another warehouse, with an extra item, or with a different `QuantityExpected` — including
 * Mintsoft's int32 store turning a fractional quantity into a whole one — passed, and the caller then
 * recorded the RESERVATION's own quantities against that ASN and marked the job succeeded. IMS would have
 * shown an inbound delivery that the warehouse is not expecting, and nothing would ever have said so.
 * A difference refuses instead, naming the ASN id (which the error retains) so it can be reconciled.
 */
export function requireCreatedMintsoftAsnMatchesRequest(created: WmsAsnRef, input: WmsAsnInput): WmsAsnRef {
  return requireMintsoftAsnIsTheOneRequested(
    created,
    mintsoftAsnExpectationFromCreateInput(input),
    (detail) => new MintsoftAsnCreateVerificationError(created.externalAsnId, detail),
  )
}

export function buildMintsoftProductUpsertRequest(
  product: WmsProductDto,
  options?: WmsUpsertProductOptions,
): {
  path: string
  method: 'PUT' | 'POST'
  body: string
} {
  const externalProductId = options?.externalProductId?.trim() || null
  const omitBarcode = options?.omitBarcode ?? false
  const omitMpn = options?.omitMpn ?? false
  const payload = buildMintsoftProductPayload(product, omitBarcode, omitMpn)

  if (externalProductId) {
    const parsedExternalProductId = /^\d+$/.test(externalProductId)
      ? Number.parseInt(externalProductId, 10)
      : externalProductId
    return {
      path: '/api/Product',
      method: 'POST',
      body: JSON.stringify({
        ID: parsedExternalProductId,
        ...payload,
      }),
    }
  }

  return {
    path: '/api/Product',
    method: 'PUT',
    body: JSON.stringify(payload),
  }
}

/**
 * `PUT /api/ASN` — there is no `POST /api/ASN` (the swagger defines the create as PUT and `POST /api/ASN/{id}`
 * as the UPDATE route; live `GET /api/ASN` is 405, the path being write-only). o3d-vcw8.
 */
export function buildMintsoftAsnCreateRequest(
  input: WmsAsnInput,
): {
  path: string
  method: 'PUT'
  body: string
} {
  requireMintsoftCanStoreAsnQuantities(input)
  return {
    path: '/api/ASN',
    method: 'PUT',
    body: JSON.stringify(buildMintsoftAsnPayload(input)),
  }
}

export function buildMintsoftAsnFetchByIdRequest(externalAsnId: string): {
  path: string
  method: 'GET'
} {
  const normalized = externalAsnId.trim()
  if (!normalized) {
    throw new Error('externalAsnId is required')
  }

  return {
    path: `/api/ASN/${encodeURIComponent(normalized)}`,
    method: 'GET',
  }
}

export async function upsertMintsoftProduct(
  product: WmsProductDto,
  options?: WmsUpsertProductOptions,
): Promise<WmsProductRef> {
  const externalProductId = options?.externalProductId?.trim() || null
  const request = buildMintsoftProductUpsertRequest(product, options)
  const result = await mintsoftRequest<unknown>(request.path, {
    method: request.method,
    body: request.body,
  })

  if (result.error) {
    throw new Error(result.error)
  }

  const clearOutcome = externalProductId && options?.clearFields?.length
    ? await sendMintsoftProductClears(product, options.clearFields, { ...options, externalProductId })
    : undefined

  const normalized = normalizeMintsoftProduct(result.data)
  if (!normalized) {
    const fetched = externalProductId
      ? await fetchMintsoftProduct(externalProductId)
      : await fetchMintsoftProductBySku(product.sku)
    if (!fetched) {
      throw new Error('Mintsoft product upsert succeeded but no product details were returned')
    }
    return clearOutcome ? { ...fetched, clearOutcome } : fetched
  }

  return clearOutcome ? { ...normalized, clearOutcome } : normalized
}

/** What the clear sender talks to Mintsoft through; the defaults are the real client, a test passes its own. */
export type MintsoftClearTransport = {
  post: (path: string, init: { method: 'POST'; body: string }) => Promise<{ data: unknown; error?: string | null; held?: boolean }>
  readBack: (externalProductId: string) => Promise<Record<string, unknown> | null>
}

/** Mintsoft RESPONDED to the clear request and refused it (Success:false or an HTTP error status). */
class MintsoftClearAnsweredError extends Error {}
/** The outbound hold stopped the request before it left IMS. */
class MintsoftClearHeldError extends Error {}

/** Longest a single clear request may run (must stay well under the clear lease of 10 minutes). */
export const MINTSOFT_CLEAR_REQUEST_TIMEOUT_MS = 120_000

const MINTSOFT_CLEAR_TRANSPORT: MintsoftClearTransport = {
  // A clear request is bounded well inside the 10 minute clear lease, so a lease can never expire under a request still in flight.
  post: (path, init) => mintsoftRequest<unknown>(path, { ...init, signal: AbortSignal.timeout(MINTSOFT_CLEAR_REQUEST_TIMEOUT_MS) }),
  readBack: async (externalProductId) => (await fetchMintsoftProduct(externalProductId))?.raw ?? null,
}

/**
 * One request per field, each caught: a refusal of one clear must not fail the update that already succeeded. A field Mintsoft
 * cannot clear is reported `unsupported` and never POSTed. Each request runs inside the caller's claim, which re-verifies the
 * clear is still wanted (a refill between planning and sending skips it).
 */
export async function sendMintsoftProductClears(
  product: WmsProductDto,
  fields: WmsClearableProductField[],
  options: WmsUpsertProductOptions,
  transport: MintsoftClearTransport = MINTSOFT_CLEAR_TRANSPORT,
): Promise<WmsProductClearOutcome> {
  const outcome: WmsProductClearOutcome = { cleared: [], rejected: [], skipped: [], superseded: [], unsupported: [] }
  const sent: WmsClearableProductField[] = []
  // Fields whose request answered "Nothing to update/add": no proof either way, so the read-back below decides.
  const nothingToUpdate = new Set<WmsClearableProductField>()
  for (const field of new Set(fields)) {
    if (!mintsoftCanClear(field)) {
      outcome.unsupported.push(field)
      continue
    }
    const post = async (): Promise<void> => {
      // Built from a fresh read when the caller supplies one (it runs inside the claim, after the lease is held).
      const request = buildMintsoftProductClearRequest(options.freshProduct ? await options.freshProduct() : product, field, options)
      const result = await transport.post(request.path, { method: request.method, body: request.body })
      if ((result as { held?: boolean }).held) throw new MintsoftClearHeldError(result.error ?? 'The outbound-write hold refused the request.')
      // "failed with status N" is how the client words an HTTP response that was an error status: Mintsoft answered. Anything else
      // (timeout, abort, connection error) proves nothing about whether it did.
      if (result.error) throw (/with status \d{3}/.test(result.error) ? new MintsoftClearAnsweredError(result.error) : new Error(result.error))
      const body = result.data as { Success?: unknown; Message?: unknown } | null
      if (body && typeof body === 'object') {
        if (body.Success === false) {
          throw new MintsoftClearAnsweredError(typeof body.Message === 'string' && body.Message ? body.Message : 'Mintsoft refused the clear')
        }
        // Success with "Nothing to update/add" is Mintsoft saying it changed nothing. That is also what it says when the field is
        // already empty, so it is neither a failure nor proof: the read-back below counts the clear only if the field IS empty.
        if (isMintsoftNothingToUpdate(body.Message)) nothingToUpdate.add(field)
      }
    }
    try {
      const claimed: Awaited<ReturnType<WmsClearClaim>> = options.clearClaim ? await options.clearClaim(field, post) : (await post(), { claimed: true as const, value: undefined })
      if (!claimed.claimed) {
        outcome.skipped.push({ field, reason: claimed.reason, ...(claimed.retry ? { retry: true } : {}) })
        continue
      }
      if (claimed.superseded) {
        outcome.superseded.push({ field, reason: claimed.superseded })
        continue
      }
      sent.push(field)
    } catch (error) {
      outcome.rejected.push({
        field,
        message: error instanceof Error ? error.message : 'Mintsoft clear failed',
        ...(error instanceof MintsoftClearAnsweredError ? { answered: true } : error instanceof MintsoftClearHeldError ? {} : { unverifiable: true }),
      })
    }
  }
  if (sent.length === 0) return outcome
  // A POST without an error does not prove the clear worked: read the product back and count a field cleared only when
  // Mintsoft shows it empty.
  let raw: Record<string, unknown> | null = null
  let readBackError: string | null = null
  try {
    raw = await transport.readBack(options.externalProductId as string)
  } catch (error) {
    // Carried into every sent field's rejection below: an unverifiable clear is a retryable failure, never a silent success.
    readBackError = error instanceof Error ? error.message : 'Mintsoft read-back failed'
  }
  for (const field of sent) {
    if (raw && mintsoftFieldIsEmpty(raw, field)) outcome.cleared.push(field)
    else outcome.rejected.push({ field, ...(raw ? { answered: true } : { unverifiable: true }), message: raw ? (nothingToUpdate.has(field) ? 'clear not applied (Mintsoft reported nothing to update)' : 'clear not applied') : `clear not applied (could not read the product back to verify${readBackError ? `: ${readBackError}` : ''})` })
  }
  return outcome
}

/**
 * `DELETE /api/Product/{id}`: removes a product record. Mintsoft answers `{ Success, Message }`; a refusal (the record is linked to
 * orders or bundles) is `Success: false` and is returned, never thrown, so the caller records it and deletes nothing else.
 */
export async function deleteMintsoftProduct(externalProductId: string): Promise<WmsProductDeleteResult> {
  const id = externalProductId.trim()
  if (!/^\d+$/.test(id)) return { deleted: false, message: 'The Mintsoft product id is not a number; nothing was sent.' }
  const result = await mintsoftRequest<unknown>(`/api/Product/${id}`, { method: 'DELETE' })
  if (result.held) return { deleted: false, held: true, message: result.error ?? 'The outbound-write hold refused the request.' }
  if (result.error) throw new Error(result.error)
  const body = result.data as { Success?: unknown; Message?: unknown } | null
  if (body && typeof body === 'object' && body.Success === true) return { deleted: true }
  return { deleted: false, message: typeof body?.Message === 'string' && body.Message ? body.Message : 'Mintsoft did not confirm the deletion.' }
}

export async function createMintsoftAsn(input: WmsAsnInput): Promise<WmsAsnRef> {
  const request = buildMintsoftAsnCreateRequest(input)
  const result = await mintsoftRequest<unknown>(request.path, {
    method: request.method,
    body: request.body,
  })

  if (result.error) {
    throw new Error(result.error)
  }

  // NEVER `result.status`: a rejected create is an HTTP 200 (o3d-vcw8). The verdict is in the body.
  const externalAsnId = String(readMintsoftAsnCreateResultId(result.data))
  const created = await fetchMintsoftAsnById(externalAsnId)
  if (!created) {
    throw new MintsoftAsnCreateVerificationError(externalAsnId, 'reading it back returned nothing IMS can map to lines')
  }

  return requireCreatedMintsoftAsnMatchesRequest(created, input)
}

function buildMintsoftBundlePayload(input: WmsBundleDto): Record<string, unknown> {
  return {
    SKU: input.sku,
    Name: input.name,
    PackingInstructions: input.packingInstructions ?? null,
    Components: input.components.map((component) => ({
      SKU: component.sku,
      Quantity: component.quantity,
      ...(component.externalProductId
        ? {
            ProductId: /^\d+$/.test(component.externalProductId)
              ? Number.parseInt(component.externalProductId, 10)
              : component.externalProductId,
          }
        : {}),
    })),
  }
}

export function buildMintsoftBundleCreateRequest(
  input: WmsBundleDto,
): { path: string; method: 'PUT'; body: string } {
  return {
    path: '/api/Product/Bundle',
    method: 'PUT',
    body: JSON.stringify(buildMintsoftBundlePayload(input)),
  }
}

export async function createMintsoftBundle(input: WmsBundleDto, options?: { beforeSend?: () => Promise<boolean> }): Promise<WmsBundleRef> {
  const request = buildMintsoftBundleCreateRequest(input)
  // The fence: the caller re-verifies its claim in one conditional update, as close to the send as this function can
  // put it, and a false answer means nothing is sent.
  if (options?.beforeSend && !(await options.beforeSend())) throw new Error(BUNDLE_CLAIM_CHANGED_TEXT)
  const result = await mintsoftRequest<unknown>(request.path, {
    method: request.method,
    body: request.body,
  })

  if (result.error) {
    throw new Error(result.error)
  }

  const newProductResult = extractMintsoftObjectPayload(result.data)
  const productIdValue = newProductResult
    ? (newProductResult.ProductId ?? newProductResult.productId ?? newProductResult.ID ?? newProductResult.Id ?? newProductResult.id)
    : null
  const productId = typeof productIdValue === 'number'
    ? String(productIdValue)
    : typeof productIdValue === 'string' && productIdValue.trim()
      ? productIdValue.trim()
      : null

  if (!productId) {
    throw new Error('Mintsoft bundle create succeeded but no product id was returned')
  }

  const fetched = await fetchMintsoftBundle(productId)
  if (!fetched) {
    return {
      externalBundleId: productId,
      sku: input.sku,
      name: input.name,
      components: input.components,
      raw: newProductResult,
    }
  }
  return fetched
}

export type MintsoftBundleLookup =
  | { kind: 'found'; bundle: WmsBundleRef }
  /** Mintsoft answered, readably, that this product has no bundle (a 404, or a 200 carrying nothing). */
  | { kind: 'absent' }
  /** A 200 that is neither a bundle nor empty: no verdict. */
  | { kind: 'unreadable' }

/**
 * A lookup that tells "Mintsoft says there is no bundle" from "Mintsoft said something IMS cannot read".
 * fetchMintsoftBundle folds both into null, which is fine for a sync that merely tries again, and not fine for
 * the one decision that releases a possibly-sent create. Throws on a failed request.
 */
export async function lookupMintsoftBundle(externalProductId: string): Promise<MintsoftBundleLookup> {
  const normalized = externalProductId.trim()
  if (!normalized) return { kind: 'unreadable' }
  const result = await mintsoftRequest<unknown>(`/api/Product/${encodeURIComponent(normalized)}/Bundle`)
  if (result.status === 404) return { kind: 'absent' }
  if (result.error) throw new Error(result.error)
  const data = result.data
  const empty = data === null || data === undefined || data === ''
    || (Array.isArray(data) && data.length === 0)
    || (typeof data === 'object' && !Array.isArray(data) && Object.keys(data as object).length === 0)
  if (empty) return { kind: 'absent' }
  const bundle = normalizeMintsoftBundle(data)
  if (!bundle) return { kind: 'unreadable' }
  return { kind: 'found', bundle: { ...bundle, externalBundleId: bundle.externalBundleId || normalized } }
}

export async function fetchMintsoftBundle(externalProductId: string): Promise<WmsBundleRef | null> {
  const normalized = externalProductId.trim()
  if (!normalized) return null

  const result = await mintsoftRequest<unknown>(`/api/Product/${encodeURIComponent(normalized)}/Bundle`)
  if (result.status === 404) return null
  if (result.error) {
    throw new Error(result.error)
  }

  const bundle = normalizeMintsoftBundle(result.data)
  if (!bundle) return null

  return {
    ...bundle,
    externalBundleId: bundle.externalBundleId || normalized,
  }
}

/**
 * THE MINTSOFT ASN LIST, AS THE LIVE API ACTUALLY SERVES IT (o3d-bhvu).
 *
 * Established with read-only GETs against the live tenant (ClientId 89) on 2026-09-18, and against
 * the published contract at GET /swagger/docs/v1:
 *   - `GET /api/ASN` is 405. `/api/ASN` carries only PUT (create) in the swagger; the list is
 *     `GET /api/ASN/List`. This function used to GET `/api/ASN`, so it threw on every call.
 *   - `/api/ASN/List` PAGES. Unparameterised it returned exactly 100 rows of 220; `PageNo=1,2,3`
 *     with `Limit=100` returned 100, 100 and 20. `Limit=101` and `Limit=500` are HTTP 400, so the
 *     page size is CLAMPED here, never configured (the Order/List lesson: a larger value fails
 *     silently into a fallback). `PageNo=0` is a 500 and a page past the end is `[]`.
 *   - Rows are ordered neither by ID nor by LastUpdated, so a page boundary is not a stable cursor.
 *   - `Items` is `null` unless `IncludeASNItems=true`.
 *   - There is NO filter by our reference (the parameters are ASNStatusId, ClientId, PageNo, Limit,
 *     WarehouseId, SinceLastUpdated, BookedIn*Interval, IncludeASNItems), and an unparseable
 *     SinceLastUpdated is silently IGNORED rather than rejected — so no filter here may be trusted
 *     to narrow correctly. WarehouseId does narrow (live: 16 rows for warehouse 6, 100+ for 5) and is
 *     offered to callers, but duplicate recovery deliberately does not use it (review M3, see
 *     fetchMintsoftAsnsForDuplicateRecovery).
 *
 * SO THIS EITHER RETURNS THE WHOLE LIST OR THROWS. A caller deciding "no such ASN exists, so create one"
 * must be able to rely on absence meaning absence; a partial list would make it create a DUPLICATE at a
 * live warehouse. A scan is accepted only when ALL of these hold, and every other outcome is a refusal:
 *
 *   (1) every page before the terminating one returned EXACTLY `Limit` rows (more is refused outright);
 *   (2) the terminating short page is PROVEN to be the end, by asking for the page after it and requiring
 *       it to be empty (round 4, Codex HIGH 2). A short page used to be *assumed* to be the end. Any
 *       truncation that is DETERMINISTIC — a server that answers page 1 with 23 rows every time — then
 *       looks exactly like a complete list, and looks the same on every re-scan, so no amount of re-reading
 *       can see it. Live Mintsoft answers a page past the end with `[]` (`PageNo=99999` → `200 []`), so the
 *       question is cheap and its answer is unambiguous;
 *   (3) no ASN ID appeared twice within the scan;
 *   (4) two consecutive scans returned exactly the same set of ASN IDs;
 *   (5) an INDEPENDENT read of the recently-updated window (`SinceLastUpdated`, taken BEFORE the full
 *       scans) is contained in the accepted set. See `fetchMintsoftAsnListRows`.
 *
 * WHY (3) AND (4) TOGETHER EXCLUDE A ROW THAT MOVED ACROSS A PAGE BOUNDARY. Pages are windows over an
 * ordering of the whole current set, so the collected count is `(pages−1)·Limit + |last page|`, which by
 * (1) and (2) is the set size at the moment the last page was served. If the scan collected that many
 * DISTINCT rows (3) and yet omitted one that existed, then by counting it must have collected some row that
 * no longer existed then — i.e. an ASN deleted mid-scan. Mintsoft's delete is a hard delete with no ID
 * reuse (proven live 2026-09-24: `DELETE /api/ASN/6117` then `GET /api/ASN/6117` → 404), so that deleted row
 * cannot appear in the NEXT scan, and (4) would fail. Two agreeing, repeat-free, end-proven scans therefore
 * omit nothing — GIVEN the paging model.
 *
 * WHAT IS STILL ASSUMED, PLAINLY. That model itself: that `PageNo`/`Limit` are a window over a permutation
 * of the whole current set, and not, say, a keyset walk that can skip a row identically every time. No
 * client-side check can establish it from this API — there is no total count, no cursor, no ordering
 * parameter, and no filter by our own reference — which is why (5) exists (a read whose result fits in one
 * page has no page boundary to be lost at) and why the real answer is post-create verification keyed on
 * `POReference` + `Items[].SourceLineId`, both now proven to round-trip (o3d-vcw8). Until that lands, this
 * reader FAILS CLOSED: every refusal here aborts the creation attempt, so no ASN is created — and, because
 * the scan is tenant-wide, none can be created for any reservation — until the condition clears.
 */
export const MINTSOFT_ASN_LIST_PAGE_LIMIT = 100
/** 50 pages of 100 = 5,000 ASNs per scan. Past that the scan refuses rather than truncates. */
export const MINTSOFT_ASN_LIST_MAX_PAGES = 50
/** Scans attempted to get two consecutive identical ones before giving up. */
export const MINTSOFT_ASN_LIST_SCAN_ATTEMPTS = 3
/**
 * How far back the independent `SinceLastUpdated` read looks. It exists to cover the rows duplicate
 * recovery is actually hunting — an ASN a recent earlier attempt created — and live it is small (9 of 220
 * ASNs were updated in the 17 days before 2026-09-18), so it is normally one page and therefore has no page
 * boundary a row could be lost at.
 */
export const MINTSOFT_ASN_LIST_RECENT_WINDOW_DAYS = 30

/** Thrown when the ASN list cannot be established as complete. Callers must treat it as "unknown", never "empty". */
export class MintsoftAsnListIncompleteError extends Error {
  constructor(message: string) {
    super(`Cannot establish the complete Mintsoft ASN list: ${message}`)
    this.name = 'MintsoftAsnListIncompleteError'
  }
}

export type MintsoftAsnListOptions = {
  /** Mintsoft's numeric warehouse ID. Anything else is ignored and the whole tenant is scanned. */
  warehouseId?: string | null
  /** The HTTP boundary; tests substitute it. */
  request?: (path: string) => Promise<MintsoftRequestResult<unknown>>
}

export function buildMintsoftAsnListRequest(pageNo: number, options?: MintsoftAsnListScanShape): {
  path: string
  method: 'GET'
} {
  if (!Number.isInteger(pageNo) || pageNo < 1) throw new Error(`Mintsoft ASN List pages start at 1, got ${pageNo}`)
  const query = new URLSearchParams({
    PageNo: String(pageNo),
    Limit: String(MINTSOFT_ASN_LIST_PAGE_LIMIT),
  })
  // The window read needs IDs only, and every parameter it sends is one proven live in combination with
  // PageNo/Limit; IncludeASNItems is left off it rather than assumed to combine.
  if (options?.includeItems !== false) query.set('IncludeASNItems', 'true')
  const warehouseId = options?.warehouseId?.trim()
  if (warehouseId && /^\d+$/.test(warehouseId)) query.set('WarehouseId', warehouseId)
  const sinceLastUpdated = options?.sinceLastUpdated?.trim()
  if (sinceLastUpdated) query.set('SinceLastUpdated', sinceLastUpdated)
  return { path: `/api/ASN/List?${query.toString()}`, method: 'GET' }
}

/** Everything that shapes one scan's requests. `sinceLastUpdated` is a date Mintsoft parses, e.g. 2026-09-01. */
type MintsoftAsnListScanShape = {
  warehouseId?: string | null
  sinceLastUpdated?: string | null
  includeItems?: boolean
}

/** The start of the independent recently-updated window, in the `YYYY-MM-DD` form live Mintsoft accepts. */
export function mintsoftAsnListRecentWindowSince(now: Date = new Date()): string {
  const since = new Date(now.getTime() - MINTSOFT_ASN_LIST_RECENT_WINDOW_DAYS * 24 * 60 * 60 * 1000)
  return since.toISOString().slice(0, 10)
}

function mintsoftAsnListRowId(row: unknown): string {
  const record = row && typeof row === 'object' && !Array.isArray(row) ? row as Record<string, unknown> : null
  const id = record?.ID
  if (typeof id === 'number' && Number.isInteger(id)) return String(id)
  if (typeof id === 'string' && /^\d+$/.test(id.trim())) return id.trim()
  throw new MintsoftAsnListIncompleteError('a row has no ASN ID, so it cannot be told apart from the others')
}

type MintsoftAsnListScan = { rows: Array<Record<string, unknown>>; ids: string[]; repeated: boolean }

/**
 * A SHORT PAGE IS A CLAIM, AND THIS IS THE CHECK (round 4, Codex HIGH 2). Asking for the page after it and
 * requiring `[]` is the only way from this client to tell "that was the end" from "that was cut short",
 * and it is the only incompleteness that survives re-scanning, because a deterministic truncation repeats.
 */
async function requireEndOfMintsoftAsnList(
  request: (path: string) => Promise<MintsoftRequestResult<unknown>>,
  shortPageNo: number,
  shortPageLength: number,
  options: MintsoftAsnListOptions & MintsoftAsnListScanShape,
): Promise<void> {
  const nextPageNo = shortPageNo + 1
  const preamble = `page ${shortPageNo} returned ${shortPageLength} rows of ${MINTSOFT_ASN_LIST_PAGE_LIMIT}, which is the end of the list only if page ${nextPageNo} is empty`
  const result = await request(buildMintsoftAsnListRequest(nextPageNo, options).path)
  if (result.error) throw new MintsoftAsnListIncompleteError(`${preamble} — and it failed (${result.status}): ${result.error}`)
  if (!Array.isArray(result.data)) throw new MintsoftAsnListIncompleteError(`${preamble} — and it was not an array`)
  if (result.data.length > 0) {
    throw new MintsoftAsnListIncompleteError(
      `${preamble} — and it still served ${result.data.length} rows, so the short page was a TRUNCATION, not the end. `
      + 'Refusing to read this as the whole list: no ASN will be created until it reads back completely',
    )
  }
}

async function scanMintsoftAsnList(options: MintsoftAsnListOptions & MintsoftAsnListScanShape): Promise<MintsoftAsnListScan> {
  const request = options.request ?? ((path: string) => mintsoftRequest<unknown>(path))
  const rows: Array<Record<string, unknown>> = []
  const ids: string[] = []
  const seen = new Set<string>()
  let repeated = false
  for (let pageNo = 1; pageNo <= MINTSOFT_ASN_LIST_MAX_PAGES; pageNo += 1) {
    const result = await request(buildMintsoftAsnListRequest(pageNo, options).path)
    if (result.error) throw new MintsoftAsnListIncompleteError(`page ${pageNo} failed (${result.status}): ${result.error}`)
    if (!Array.isArray(result.data)) throw new MintsoftAsnListIncompleteError(`page ${pageNo} was not an array`)
    const page = result.data
    if (page.length > MINTSOFT_ASN_LIST_PAGE_LIMIT) {
      throw new MintsoftAsnListIncompleteError(`page ${pageNo} returned ${page.length} rows for a limit of ${MINTSOFT_ASN_LIST_PAGE_LIMIT}`)
    }
    for (const row of page) {
      const id = mintsoftAsnListRowId(row)
      if (seen.has(id)) repeated = true
      seen.add(id)
      ids.push(id)
      rows.push(row as Record<string, unknown>)
    }
    if (page.length < MINTSOFT_ASN_LIST_PAGE_LIMIT) {
      await requireEndOfMintsoftAsnList(request, pageNo, page.length, options)
      return { rows, ids, repeated }
    }
  }
  throw new MintsoftAsnListIncompleteError(
    `more than ${MINTSOFT_ASN_LIST_MAX_PAGES} pages of ${MINTSOFT_ASN_LIST_PAGE_LIMIT}; refusing to treat a truncated list as complete`,
  )
}

/** Every ASN row the list serves (with Items), or a MintsoftAsnListIncompleteError. Never a partial list. */
export async function fetchMintsoftAsnListRows(options: MintsoftAsnListOptions = {}): Promise<Array<Record<string, unknown>>> {
  // THE INDEPENDENT READ, AND IT GOES FIRST (round 4, Codex HIGH 2). Re-reading the same paged request
  // cannot see an omission that repeats; a DIFFERENTLY FILTERED request can, because the rows it returns
  // normally fit in one page and a single page has no boundary to lose a row at. It is taken before the
  // full scans so that an ASN created after it cannot make the check refuse a scan that is in fact whole;
  // the same warehouse scope is used, so it can never contain a row the full scan correctly excludes.
  const recent = await scanMintsoftAsnList({ ...options, sinceLastUpdated: mintsoftAsnListRecentWindowSince(), includeItems: false })
  let previous: MintsoftAsnListScan | null = null
  for (let attempt = 1; attempt <= MINTSOFT_ASN_LIST_SCAN_ATTEMPTS; attempt += 1) {
    const scan = await scanMintsoftAsnList(options)
    if (previous && !previous.repeated && !scan.repeated && sameIdSet(previous.ids, scan.ids)) {
      requireRecentWindowIsCovered(recent.ids, scan.ids)
      return scan.rows
    }
    previous = scan
  }
  throw new MintsoftAsnListIncompleteError(
    `the list changed between ${MINTSOFT_ASN_LIST_SCAN_ATTEMPTS} consecutive scans, so no scan can be shown to be complete`,
  )
}

/**
 * The window read is evidence of PRESENCE only: an ASN it served exists, whatever the full scan did. A row
 * it repeated or an ASN it missed says nothing (it is not the list this returns), so neither is a refusal —
 * this check can only ever refuse, never widen what is accepted.
 */
function requireRecentWindowIsCovered(recentIds: readonly string[], acceptedIds: readonly string[]): void {
  const accepted = new Set(acceptedIds)
  const missing = [...new Set(recentIds)].filter((id) => !accepted.has(id))
  if (missing.length === 0) return
  throw new MintsoftAsnListIncompleteError(
    `the recently-updated read served ASN ${missing.join(', ')}, which two agreeing full scans never did, so the `
    + 'full scan is incomplete however consistent it looks. Refusing to read it as the whole list: an ASN it '
    + 'cannot show is one an earlier attempt may have created, and no ASN will be created until the two reads agree',
  )
}

function sameIdSet(left: string[], right: string[]): boolean {
  if (left.length !== right.length) return false
  const a = [...left].sort()
  const b = [...right].sort()
  return a.every((value, index) => value === b[index])
}

/**
 * The ASN list normalized as the booked-in path reads an ASN (`normalizeMintsoftAsn`, the same normalizer
 * as `GET /api/ASN/{id}`). The MINTSOFT_USE_BULK_ASN_LOOKUP rollback path of the booked-in processor.
 */
export async function fetchMintsoftAsns(options: MintsoftAsnListOptions = {}): Promise<WmsAsnRef[]> {
  return (await fetchMintsoftAsnListRows(options))
    .map((item) => normalizeMintsoftAsn(item))
    .filter((item): item is WmsAsnRef => Boolean(item))
}

/**
 * THE ASNs A CREATOR MUST CHECK BEFORE IT CREATES ONE — duplicate recovery (o3d-bhvu).
 *
 * Each row carries what the creators match on: `raw.POReference` (Mintsoft stores the reference there;
 * there is no `Reference` field in its ASN model) and one line per item with its `SourceLineId` and its
 * EXPECTED quantity (`QuantityExpected`). The expected quantity is deliberately not `normalizeMintsoftAsn`'s
 * `quantity`, which the booked-in path reads as RECEIVED.
 *
 * A row whose `Items` is not an array is REFUSED rather than skipped: the list was asked for items, so a
 * row without them is one this caller cannot rule out as its own, and skipping it would be the partial
 * scan this function exists to prevent.
 */
export async function fetchMintsoftAsnsForDuplicateRecovery(options: Omit<MintsoftAsnListOptions, 'warehouseId'> = {}): Promise<WmsAsnRef[]> {
  // TENANT-WIDE, NOT SCOPED TO THE RESERVATION'S WAREHOUSE (review of o3d-bhvu, M3). A push whose
  // response was lost, then a rebind of the warehouse, then a retry: a scan scoped to the NEW warehouse
  // cannot see the ASN the first attempt created at the old one, so the retry creates a second.
  // Unscoped, the earlier ASN is found and findRecoverableMintsoftAsn refuses the mismatch by name.
  // Cost today: 220 ASNs = 3 pages x 2 consistent scans = 6 GETs per creation attempt.
  const rows = await fetchMintsoftAsnListRows({ ...options, warehouseId: null })
  return rows.map((row) => normalizeMintsoftAsnListRowForRecovery(row))
}

export function normalizeMintsoftAsnListRowForRecovery(row: Record<string, unknown>): WmsAsnRef {
  const externalAsnId = mintsoftAsnListRowId(row)
  if (!Array.isArray(row.Items)) {
    throw new MintsoftAsnListIncompleteError(`ASN ${externalAsnId} came back without its items`)
  }
  const lines = (row.Items as unknown[]).flatMap((item) => {
    const record = item && typeof item === 'object' && !Array.isArray(item) ? item as Record<string, unknown> : null
    if (!record) return []
    // ONE rule for what an item's line identity is, shared with the matcher (round 5, Codex HIGH 2): an
    // item we cannot key is dropped here exactly as before — and, for a row carrying the reservation's
    // POReference, findRecoverableMintsoftAsn refuses the whole decision rather than reading the missing
    // line as "somebody else's ASN". An item with a DETERMINATE identity that is not ours (a numeric
    // SourceLineId, i.e. another integration's) is dropped and counted by remoteItemCount (review L-a).
    const identity = readMintsoftAsnItemLineIdentity(record)
    if (identity.kind !== 'identified') return []
    const sourceLineId = identity.sourceLineId
    const externalLineId = record.ID == null || String(record.ID).trim() === '' ? null : String(record.ID)
    if (!externalLineId) {
      // IT CARRIES OUR LINE ID, SO IT IS OURS (round 4, the shape of Codex HIGH 1). Dropping it would leave
      // the row with fewer lines than items, hasSameLineIdentity would call the ASN somebody else's, and the
      // creator would push a SECOND ASN for a line this one already covers. An item we cannot key is a read
      // we cannot complete, not a row to skip.
      throw new MintsoftAsnListIncompleteError(
        `ASN ${externalAsnId} has an item carrying source line ${sourceLineId} but no item ID of its own, so `
        + 'this ASN cannot be told apart from one an earlier attempt created. Nothing will be created for it '
        + 'until the item reads back with its ID',
      )
    }
    // UNREADABLE IS null, AND null IS NEVER A QUANTITY (round 4, Codex HIGH 1). NaN and Infinity are
    // `typeof 'number'`, so they were reaching the matcher as quantities that match nothing — which the
    // matcher then read as "a different ASN, go ahead and create one". findRecoverableMintsoftAsn refuses
    // on null instead (MintsoftAsnRecoveryQuantityUnreadableError). ONE reader for it, shared with the
    // rule the matcher and the post-create read-back both go through (round 6).
    const expected = readMintsoftAsnItemExpectedQuantity(record)
    return [{
      externalLineId,
      sourceLineId,
      externalProductId: record.ProductId == null ? null : String(record.ProductId),
      sku: typeof record.SKU === 'string' ? record.SKU : null,
      expectedQty: expected,
      // o3d-btiw: A LIST ROW IS A WmsAsnLineRef LIKE ANY OTHER, AND IT MUST FAIL CLOSED. The receipt
      // goes through the same reader as the by-id normalizer, so a list row that carries no
      // `QuantityBooked` — which is what `GET /api/ASN/List` serves when IncludeASNItems is on but
      // the item is abridged — comes back `unreadable` rather than as a quantity of zero. A zero
      // here would be a claim that nothing has been booked in, and the recovery path would record a
      // COMPLETE ASN as owing its whole receipt (or, with the delta guard, as owing nothing at all).
      // Whether Mintsoft serves the field on a list item is not something the caller has to know.
      receipt: readMintsoftAsnItemReceipt(record),
      raw: record,
    }]
  })
  // ROUND 8, CODEX HIGH: the status IS READ. It used to be `status: null`, and the creators' normalizer
  // turned that into OPEN — so a COMPLETE ASN recovered after a lost create was recorded as an ASN still
  // to arrive and its receipt was never reconciled. `null` here now means Mintsoft served nothing about a
  // status at all, which `interpretMintsoftWireAsnStatus` answers with `unknown` and the creators refuse;
  // it is no longer a synonym for "open". ROUND 9: the reader resolves MINTSOFT'S vocabulary and nothing
  // else, and a row whose status fields do not resolve or do not AGREE comes back carrying a marked,
  // deliberately unresolvable string instead of a name, so the refusal can say which fields disagreed.
  // One reader, shared with the by-id normalizer.
  return { externalAsnId, status: readMintsoftAsnWireStatusField(row), lines, raw: row }
}

export async function fetchMintsoftAsnById(externalAsnId: string): Promise<WmsAsnRef | null> {
  const request = buildMintsoftAsnFetchByIdRequest(externalAsnId)

  const result = await mintsoftRequest<unknown>(request.path, { method: request.method })
  return normalizeMintsoftAsnFetchByIdResult(externalAsnId, result)
}

/**
 * The by-id read with its three answers kept apart, for the close-short fence: `absent` is ONLY an HTTP 404; a 200 the normaliser cannot
 * read (unrecognised wrapper, no usable item) is `unreadable`, never "gone". A transport/auth/5xx failure throws. `itemsDropped` says the
 * body carried more items than normalised (one lacked its id), so a missing line cannot be called absent.
 */
export async function fetchMintsoftAsnByIdState(externalAsnId: string): Promise<
  { kind: 'found'; asn: WmsAsnRef; itemsDropped: boolean } | { kind: 'absent' } | { kind: 'unreadable' }
> {
  const request = buildMintsoftAsnFetchByIdRequest(externalAsnId)
  const result = await mintsoftRequest<unknown>(request.path, { method: request.method })
  return classifyMintsoftAsnFetchByIdResult(externalAsnId, result)
}

export function classifyMintsoftAsnFetchByIdResult(
  externalAsnId: string,
  result: MintsoftRequestResult<unknown>,
): { kind: 'found'; asn: WmsAsnRef; itemsDropped: boolean } | { kind: 'absent' } | { kind: 'unreadable' } {
  if (result.status === 404) return { kind: 'absent' }
  if (result.error) throw new Error(result.error)
  const asn = normalizeMintsoftAsn(result.data, { externalAsnIdFallback: externalAsnId.trim() })
  if (!asn) return { kind: 'unreadable' }
  return { kind: 'found', asn, itemsDropped: countMintsoftAsnWireItems(result.data) > asn.lines.length }
}

export function normalizeMintsoftAsnFetchByIdResult(
  externalAsnId: string,
  result: MintsoftRequestResult<unknown>,
): WmsAsnRef | null {
  const normalizedExternalAsnId = externalAsnId.trim()
  if (!normalizedExternalAsnId) {
    throw new Error('externalAsnId is required')
  }

  if (result.status === 404) return null
  if (result.error) {
    throw new Error(result.error)
  }

  const normalized = normalizeMintsoftAsn(result.data, {
    externalAsnIdFallback: normalizedExternalAsnId,
  })
  if (!normalized) return null

  return normalized
}
