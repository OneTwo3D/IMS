/**
 * Canonical list of WMS/3PL connector ids. This is the single source of truth
 * the generic WMS boundary derives from — registry entries, plugin-enabled
 * checks, and module routing all read this list rather than hardcoding a
 * connector literal. Add a new id here (plus a registry entry, an
 * IntegrationPluginId + setting key, and per-connector cron/webhook ingress)
 * when a new WMS connector lands; core sales/PO/transfer/stock flows need no edits.
 *
 * ONE ENTRY TODAY. A second WMS was removed (PR #680 (WMS connector removal)); Mintsoft is the
 * only shipped WMS. A one-element tuple reads like a constant begging to be
 * inlined — it is not. Everything downstream (the registry, the create-replay
 * policy table, the plugin-enabled resolution order) derives from this list, and
 * `tests/wms-second-connector-seam.test.ts` registers a fictitious connector and
 * drives those generic paths through it precisely so the second-connector case
 * stays exercised while only one connector ships.
 */
export const WMS_CONNECTOR_IDS = ['mintsoft'] as const

export type WmsConnectorId = (typeof WMS_CONNECTOR_IDS)[number]

export function isWmsConnectorId(value: string | null | undefined): value is WmsConnectorId {
  return value != null && (WMS_CONNECTOR_IDS as readonly string[]).includes(value)
}

/**
 * Whether a connector's own create refuses a duplicate — a property of the REMOTE,
 * not of any sweep, and the only property that makes an automatic re-push safe.
 *
 * Declared here, on the connector contract, because it is a fact about the warehouse
 * API the connector wraps. The reasoning that consumes it — why a presence probe and
 * a lease expiry cannot substitute for it — lives with the policy functions in
 * lib/domain/wms/create-replay-policy.ts, which re-exports this type.
 */
export type WmsCreateReplayPolicy =
  /**
   * The REMOTE refuses a duplicate and the connector reconciles to the order that already exists.
   *
   * True of Mintsoft: `PUT /api/Order` answers `{Success:false, Message:'Order already exists'}`
   * for an order number it already holds, and `pushMintsoftOrder` then resolves the existing order
   * through a ClientId-scoped `Order/Search` and binds THAT id (proved by a read, so it does not
   * even need the ownership verification a fresh create does). A replay is therefore self-healing:
   * whichever request loses the race is refused, and the link ends up pointing at the one order the
   * warehouse holds. When the lookup cannot resolve exactly one row it THROWS rather than creating,
   * so the failure mode is a retry, never a duplicate.
   */
  | 'remote-refuses-duplicate'
  /**
   * The only dedupe is a lookup the CONNECTOR performs immediately before its own create, and the
   * two are separate operations. A preflight cannot see a request that is still on the wire, and
   * the create it guards is accepted regardless — so two winners create two warehouse orders under
   * one reference, and both get picked.
   *
   * A create whose outcome is unknown is therefore NEVER re-dispatched automatically on such a
   * connector. The park is the outcome, and the resolution is a person who can look at the WMS.
   *
   * NO SHIPPED CONNECTOR TAKES THIS VALUE TODAY. A removed push-primary WMS did (its order-create call did not enforce
   * a client-supplied order reference's uniqueness). The value stays because it is a real property
   * of real 3PL APIs and because every refusal path in the push sweep, the held-release rule and
   * the exception inbox is built on it; `tests/wms-second-connector-seam.test.ts` registers a
   * fictitious connector that takes it, so those paths keep being executed rather than merely
   * compiled.
   */
  | 'client-side-dedupe-only'

/**
 * THE OPERATIONS A WMS WRITE METHOD IS CLEARED FOR, AND THE CLEARANCE ITSELF.
 *
 * Every method of {@link WmsConnector} that writes to the warehouse takes a {@link WmsWriteClearance} as its LAST argument.
 * A clearance is a compile-time token with no runtime content, and the only place that mints one is
 * lib/connectors/wms/producer-seam.ts, as the `proceed` arm of the answer to "may IMS produce this operation now?". A caller
 * therefore cannot reach a write method without having asked, and cannot read the clearance off a shadowed answer: the
 * shadow arm has no `clearance`, so the type checker makes every caller handle the shadow before it can write. The
 * operation is part of the type, so a clearance for a comment cannot be used for a cancellation.
 *
 * The names are the ownership map's operation names for the warehouse destination
 * (lib/security/writer-ownership-map.ts); lib/connectors/wms/producer-seam.ts checks that at compile time.
 */
export type WmsWriteOperation =
  | 'order.create'
  | 'order.amend'
  | 'order.cancel'
  | 'order.hold'
  | 'order.comment'
  | 'product.upsert'
  | 'product.content'
  | 'product.delete'
  | 'product.bundle'
  | 'asn.create'
  | 'supplier.create'

declare const WMS_WRITE_CLEARANCE: unique symbol
export type WmsWriteClearance<Op extends WmsWriteOperation = WmsWriteOperation> = {
  readonly [WMS_WRITE_CLEARANCE]: Op
}

export type WmsConnectionSettings = {
  baseUrl: string
  apiKey: string
  webhookSecret: string
  orderLookupConnector: string | null
}

export type WmsWarehouseRef = {
  externalId: string
  name: string
}

/**
 * One SKU's stock as a WMS reports it, with the two meanings kept apart.
 *
 * `onHand` is PHYSICAL stock in the warehouse, INCLUDING units already allocated to open
 * orders. It is the only figure comparable with IMS `StockLevel.quantity` (which is on hand;
 * IMS tracks reservations separately in `reservedQty`), so every stock-sync / alignment /
 * discrepancy consumer reads `onHand`.
 *
 * `available` is on hand minus what the WMS has allocated to open orders; null when the WMS
 * does not report it. It is informational only: comparing it with IMS on hand double-counts
 * the reservations (IMS would be told it holds less than it physically does). Nothing may
 * fall back from `onHand` to `available`, or the reverse. A connector that cannot supply
 * on-hand must throw from `fetchStockLevels` rather than return `available` as `onHand`.
 */
export type WmsStockLine = {
  sku: string
  onHand: number
  available: number | null
  /** The WMS says this SKU is a bundle: its quantity is derived from its components, not stock of its own. */
  isBundle?: boolean
  raw: Record<string, unknown> | null
}

export type WmsProductDto = {
  sku: string
  name: string
  customsDescription: string | null
  barcode: string | null
  /**
   * The manufacturer part number, written to the WMS's UPC field (the GTIN in `barcode` goes to EAN). ABSENT, not null,
   * unless the product identifier split is on (`product_identifier_split_enabled`): a key that is present changes the
   * payload hash, so it must not appear while the split is off.
   */
  mpn?: string | null
  commodityCode: string | null
  countryOfManufacture: string | null
  weightKg: number | null
  heightCm: number | null
  widthCm: number | null
  depthCm: number | null
  imageUrl: string | null
  /**
   * The IMS unit cost (GBP), sent to the WMS as the product's cost price. ABSENT, not null, unless the product parity setting is
   * on and IMS holds a cost: a key that is present changes the payload hash, so it must not
   * appear while the setting is off. Business-sensitive: never log it.
   */
  costPrice?: number | null
  raw?: Record<string, unknown> | null
}

/**
 * The customs fields an IMS-side clear may erase in a WMS. Deliberately has NO barcode / EAN / UPC member: identifiers are
 * never cleared, so no caller can even express it.
 */
export type WmsClearableProductField = 'customsDescription' | 'commodityCode' | 'countryOfManufacture'

/** What happened to the explicit clears of an UPDATE. A rejected clear never fails the update that carried it. */
export type WmsProductClearOutcome = {
  cleared: WmsClearableProductField[]
  /**
   * `answered`: Mintsoft RESPONDED and the clear did not take (Success:false, an HTTP error status, or a read-back showing the value) - counts toward the retry cap.
   * `unverifiable`: no answer or no proof (timeout, network error, failed read-back) - counts toward a separate, higher cap.
   * Neither: nothing reached Mintsoft (the outbound hold refused it) - spends nothing.
   */
  rejected: { field: WmsClearableProductField; message: string; answered?: boolean; unverifiable?: boolean }[]
  /**
   * Not sent: the lease taken immediately before the request was refused. Not a failure. Nothing is retried unless `retry` is
   * set (another run holds the lease: the clear is still wanted and the next run must offer it again).
   */
  skipped: { field: WmsClearableProductField; reason: string; retry?: boolean }[]
  /** Sent, but the clear stopped being wanted while the request was in flight (the field was refilled): the warehouse may now hold the emptied value, so the next run must send the refilled one. */
  superseded: { field: WmsClearableProductField; reason: string }[]
  /** Not sent: the WMS has no API way to clear this field. Never retried; an operator clears it by hand. */
  unsupported: WmsClearableProductField[]
}

/**
 * Taken around each clear request: runs `send` only while the caller can still stand behind the clear. The claim is a short
 * durable lease (no lock, no transaction is held across the request). `claimed: false` means the clear was not wanted (or is
 * owned by another run) and nothing was sent. `superseded` on a claimed result means the clear stopped being wanted while the
 * request was in flight: the request went out, but its result must not be treated as applied.
 */
export type WmsClearClaim = <T>(
  field: WmsClearableProductField,
  send: () => Promise<T>,
) => Promise<{ claimed: true; value: T; superseded?: string } | { claimed: false; reason: string; retry?: boolean }>

export type WmsProductRef = {
  externalId: string
  sku: string
  barcode: string | null
  raw: Record<string, unknown> | null
  /** Present only when the upsert asked for clears (see WmsUpsertProductOptions.clearFields). */
  clearOutcome?: WmsProductClearOutcome
}

export type WmsReturnRecord = {
  externalReturnId: string
  externalWarehouseId: string | null
  sku: string | null
  qty: number | null
  orderReference: string | null
  reason: string | null
  receivedAt: string | null
  raw: Record<string, unknown> | null
}

export type WmsAsnPackagingType = 'PARCEL' | 'PALLET' | 'CONTAINER'

export type WmsAsnLineInput = {
  sourceLineId: string
  externalProductId: string
  sku: string
  quantity: number
}

/**
 * NO CALLBACK URL TRAVELS ON AN ASN (o3d-vcw8, round 5). `callbackUrl` and `autoCallback` used to be part
 * of this input and were sent as `CallbackUrl`/`AutoCallback`. The string "Callback" appears ZERO times in
 * the whole Mintsoft API document, so there was never a field for them to travel in and no warehouse ever
 * received them; an input a connector cannot act on is a promise IMS cannot keep, so it is gone from the
 * contract rather than silently dropped inside one connector. Booked-in correlation is by `reference`
 * (`POReference`) plus `lines[].sourceLineId`, both proven to round-trip verbatim on 2026-09-24, read back
 * over the polling/sweep path — and, for the webhook, by the `externalAsnId` the payload carries.
 */
export type WmsAsnInput = {
  externalWarehouseId: string
  reference: string
  supplierReference?: string | null
  /**
   * The warehouse's own id for the ASN's supplier (Mintsoft: `NewASN.ProductSupplierId`), from the operator-confirmed mapping. ABSENT or
   * null sends no supplier field, so with no mapping (or `mintsoft_asn_supplier_required` off and no link) the payload is exactly what it was.
   */
  externalSupplierId?: string | null
  carrier?: string | null
  eta?: string | null
  packagingType?: WmsAsnPackagingType | null
  packageCount?: number | null
  lines: WmsAsnLineInput[]
}

/**
 * WHAT A WAREHOUSE HAS DONE WITH ONE ASN LINE'S GOODS — or a statement that it did not say.
 * o3d-btiw.
 *
 * WHY THIS IS A UNION AND NOT A NUMBER. Until this type existed, a normalized ASN line carried a
 * single `quantity: number | null`, and `null` meant BOTH "the warehouse reports nothing arrived"
 * and "IMS could not read what the warehouse reported". The booked-in processor spent the ambiguity
 * on the harmless-looking reading, `Math.max(0, Number(remoteLine?.quantity ?? 0))`, so an ASN whose
 * quantities IMS could not read applied nothing and reported itself PROCESSED — and, on a second
 * callback, reported the warehouse as having gone BACKWARDS. Unknown is not a quantity, and it must
 * not be representable as one.
 *
 * WHY THERE ARE TWO NUMBERS. Arriving at a warehouse and being booked into its stock are different
 * events, and warehouses report them separately (Mintsoft: `QuantityReceieved` vs `QuantityBooked`).
 * `bookedIntoStockQty` is the one IMS acts on — it is the event that moves the WMS's own stock, which
 * is the figure IMS's stock-sync alignment reconciles against. `arrivedAtWarehouseQty` is carried
 * BESIDE it rather than discarded, so "goods are at the warehouse that IMS has not booked" is a
 * number in the dry run, the receipt-review details and the processed-event log instead of a fact
 * only the WMS holds. See lib/connectors/mintsoft/api/asn-quantities.ts for the decision in full.
 */
export type WmsAsnLineReceipt =
  | {
      kind: 'reported'
      /** The quantity the warehouse has booked into its own stock. THE quantity IMS books in. */
      bookedIntoStockQty: number
      /**
       * The quantity the warehouse says physically arrived, when it reports that separately.
       * `null` means it did not report a readable one — NOT that nothing arrived.
       */
      arrivedAtWarehouseQty: number | null
      /** The remote field this reading came from, for the audit trail (e.g. `Mintsoft ASNItem.QuantityBooked`). */
      basis: string
    }
  | {
      kind: 'unreadable'
      /** Why, in words a reviewer can act on. Reaches the operator as a review warning. */
      detail: string
      /**
       * The arrived quantity IS STILL CARRIED when the booked one cannot be read, because it is then
       * the only number the warehouse served and the one a reviewer needs. Discarding it here was a
       * defect of the first cut of this type, caught by its own test: "the other quantity stays
       * visible" has to hold on the refusal path too, or the refusal is the quietest place in the
       * system. `null` means neither was readable.
       */
      arrivedAtWarehouseQty: number | null
    }

export type WmsAsnLineRef = {
  externalLineId: string
  sourceLineId: string
  externalProductId: string | null
  sku: string | null
  /**
   * What the ASN says SHOULD arrive (Mintsoft: `ASNItem.QuantityExpected`), or `null` when the WMS
   * served nothing readable. Deliberately NOT the same field as the receipt below: duplicate
   * recovery matches an ASN on its expectations, the booked-in path acts on its receipts, and one
   * `quantity` field serving both is how o3d-btiw happened.
   */
  expectedQty: number | null
  /** What the warehouse has actually done with the goods. See `WmsAsnLineReceipt`. */
  receipt: WmsAsnLineReceipt
  raw: Record<string, unknown> | null
}

export type WmsAsnRef = {
  externalAsnId: string
  status: string | null
  lines: WmsAsnLineRef[]
  raw: Record<string, unknown> | null
}

export type WmsUpsertProductOptions = {
  externalProductId?: string | null
  omitBarcode?: boolean
  /** Leave the WMS's UPC (MPN) field out of the write. Only meaningful, and only sent, when the identifier split is on. */
  omitMpn?: boolean
  /**
   * Customs fields to ERASE in the WMS, each sent as its own follow-up request after the update so a WMS refusal of one
   * clear cannot fail the update or the other clears. UPDATE only: ignored without an externalProductId (a create has
   * nothing to clear). Barcode/EAN/UPC are not clearable.
   */
  clearFields?: WmsClearableProductField[]
  /** Wraps each clear request so a clear planned earlier is re-verified immediately before it is sent. Absent: every clear is sent as planned. */
  clearClaim?: WmsClearClaim
  /** Read inside the claim, just before a clear request is built: the product's CURRENT payload, so the request never carries a stale planning snapshot. */
  freshProduct?: () => Promise<WmsProductDto>
}

/**
 * A content update for a product the WMS already holds: only the fields that CHANGED, each non-empty.
 * An empty value is not representable on purpose: content is never erased in a warehouse by an empty source.
 */
export type WmsProductContentUpdate = {
  externalProductId: string
  sku: string
  description?: string
  imageUrl?: string
}

/** `sent: false, held: true` is the outbound-write hold refusing BEFORE the request left IMS: nothing was sent. */
/** `warnings`: the write was applied but the WMS holds a slightly different value than was sent; an operator should see it. */
export type WmsProductContentResult = { sent: true; warnings?: readonly string[] } | { sent: false; held: true; message: string }

/**
 * The answer of {@link WmsConnector.deleteProduct}. `deleted: true` is the WMS confirming the removal. `deleted: false` with `held` is
 * the outbound-write hold refusing BEFORE the request left IMS; without it the WMS refused (for instance because the record is
 * linked to orders or bundles) and `message` says why. Either way nothing was removed.
 */
export type WmsProductDeleteResult = { deleted: true } | { deleted: false; held?: true; message: string }

/** One supplier as a warehouse holds it. Read-only data: IMS never overwrites an existing warehouse supplier. */
export type WmsSupplierRef = {
  externalId: string
  name: string
  code: string | null
  email: string | null
  vatNumber: string | null
  active: boolean
  raw: Record<string, unknown> | null
}

/** What IMS may send when it creates a supplier the warehouse does not have: the name and, when IMS holds them, contact basics. */
export type WmsSupplierCreateInput = {
  name: string
  email?: string | null
  contactName?: string | null
  phone?: string | null
}

/** `created: false, held: true` is the outbound-write hold refusing BEFORE the request left IMS: nothing was sent. */
export type WmsSupplierCreateResult =
  | { created: true; externalId: string }
  | { created: false; held?: true; message: string }

export type WmsBundleComponent = {
  externalProductId: string | null
  sku: string
  quantity: number
}

export type WmsBundleDto = {
  sku: string
  name: string
  packingInstructions: string | null
  components: WmsBundleComponent[]
}

export type WmsBundleRef = {
  externalBundleId: string
  sku: string
  name: string | null
  components: WmsBundleComponent[]
  /**
   * How many component entries the response carried that could not be read and were left out of
   * `components`. A bundle with any is INCOMPLETE: it must never be compared with IMS or bound.
   */
  unreadableComponentCount?: number
  raw: Record<string, unknown> | null
}

export type WmsConnectionCheck = {
  success: boolean
  error?: string
}

export type WmsOrderTracking = {
  trackingNumber: string | null
  carrier: string | null
  despatchedAt: string | null
}

/**
 * Live order status for a storefront order as seen by the WMS. Read-only — used
 * to surface a status chip + deep link on the sales-order view.
 */
export type WmsOrderStatus = {
  /** The WMS's own internal order id (used for the deep link). */
  externalOrderId: string
  /** The WMS order number; may carry a merged marker (e.g. "5001+5002"). */
  externalOrderNumber: string
  /** Raw status as the WMS reports it (e.g. "DESPATCHED"). */
  status: string
  /** Human-readable status label. */
  statusLabel: string
  /** True when the WMS split the order into multiple parts. */
  isSplit: boolean
  /** Number of parts when split, else null. */
  partCount: number | null
  /** True when this order is a merge survivor of several storefront orders. */
  isMerged: boolean
  /** The storefront order numbers folded into a merged order. */
  mergedOrderNumbers: string[]
  /** Deep link to the order in the WMS web UI, if available. */
  deepLinkUrl: string | null
  tracking: WmsOrderTracking[]
  /**
   * The order's line items (SKU + whole-unit qty) as the WMS holds them, when the record the connector already read carries them
   * (no extra read is ever made for this). Undefined when it does not. For a despatched order these are the units that left; the dispatch
   * sweep compares them with the units IMS books (lib/fulfillment/despatch-quantity-check.ts). Not read for a split order (its parts' own
   * items are used) and not meaningful for a merged survivor (its lines mix several orders).
   */
  items?: Array<{ sku: string; qty: number }>
  /** Normalised "the goods have left the warehouse" flag — the connector decides the
   *  semantics from its own status names/tracking, so core dispatch reconciliation stays
   *  connector-agnostic. */
  dispatched: boolean
  /**
   * True when this record came from an AUTHORITATIVE per-order re-read rather than
   * straight off a bulk feed. Set by connectors whose bulk delta may re-read a row it
   * cannot trust (o3d-6j8). The sweep uses it to report how much of the run genuinely
   * avoided per-order I/O — without it, a delta where every row had to be re-read
   * would still report "served from the bulk delta", masking the slow path that the
   * engagement metric exists to expose (o3d-9vv).
   */
  authoritativeReread?: boolean
  /**
   * The WMS's own last-changed stamp for this order, as the WMS wrote it (Mintsoft `LastUpdated`), when the record carries one. Opaque: only ever compared for
   * EQUALITY (the despatched units a held despatch stored are re-applied only while this is unchanged). Absent: unknown, which never matches.
   */
  lastUpdated?: string | null
  raw?: Record<string, unknown> | null
}

/**
 * One part of a (possibly split) WMS order — e.g. a Mintsoft split part, or a per-shipment
 * record on a WMS that models fulfilment as shipments.
 * Used by the generic dispatch sweep to reconcile per-part despatch.
 */
export type WmsOrderPart = {
  /** The WMS's own id for this part (used to fetch its line items). */
  externalId: string
  /** 1-based part number within the split. */
  partNumber: number
  /** Raw per-part status as the WMS reports it. */
  status: string
  /** Normalised dispatched flag for this part (connector-decided). */
  dispatched: boolean
  tracking: WmsOrderTracking[]
  /** The WMS's last-changed stamp for this part (see WmsOrderStatus.lastUpdated). Compared for equality only. */
  lastUpdated?: string | null
}

export type WmsOrderAddress = {
  firstName: string
  lastName: string
  company: string
  address1: string
  address2: string
  town: string
  county: string
  postCode: string
  country: string
}

export type WmsOrderPushLine = {
  sku: string
  quantity: number
  unitPriceExVat: number
  unitPriceVat: number
  description: string | null
  /**
   * Set on an AMENDMENT's line that is a kit. A warehouse that explodes a kit into component rows when an order is created may refuse the kit SKU on an
   * existing order, and a kit add is not idempotent (the kit never shows on a read), so a connector never sends the kit: it works at component level.
   *   - `externalProductId`: the kit's product id at the warehouse, when IMS has one linked. The connector READS the warehouse's own recipe with it.
   *   - `components`: IMS's pinned recipe as SKUs (units ONE kit needs), used ONLY when no product id is linked.
   * Absent on a create (the kit SKU is sent as it always was) and on a plain line.
   */
  kit?: { components?: Array<{ sku: string; perUnit: number; externalProductId?: string }>; externalProductId?: string }
  /** The warehouse's product id of THIS line's SKU, when known (a kit component read from the warehouse's own recipe): sent with the SKU on an item add. */
  externalProductId?: string
}

/** A storefront/IMS order to create in the WMS for fulfilment (Phase 8 push). */
export type WmsOrderPushInput = {
  orderNumber: string
  /** Stable external reference the WMS stores to match the order back (IMS order id). */
  externalReference: string
  externalWarehouseId: string
  currency: string
  shippingAddress: WmsOrderAddress
  email: string | null
  phone: string | null
  /** Customer VAT/IOSS number for customs declarations; null when not provided. */
  vatNumber: string | null
  /**
   * TRUE ONLY WHEN the order's EU VAT stamp is IOSS (absent otherwise). The IOSS number itself is NOT carried here: it is the shop's one
   * number, resolved from the CURRENT `shop_ioss_number` setting at create time, so a change or clear never leaves a queued order with a
   * stale copy. Whether a connector sends it is the connector's own setting (Mintsoft: `mintsoft_send_ioss_number`, default off).
   */
  iossStamped?: boolean
  /** Set by the connector at create time from the current shop setting (never by the sweep). Absent unless the connector decided to send it. */
  iossNumber?: string | null
  comments: string | null
  /** Carrier/service name passed through for the WMS to resolve; null = WMS default. */
  courierService: string | null
  /**
   * Further names a courier map is consulted against, in order, after `courierService`
   * (the combined "{method_id}:{method_title}", the bare title, the method id; empty entries are skipped).
   */
  courierServiceAlternates?: string[]
  /**
   * Set only when `courierService` is the language-independent courier key: the "{method_id}:{method_title}" form
   * the order would be pushed with without it, for the single retry after the warehouse refuses the key.
   */
  courierServiceLegacy?: string | null
  /**
   * Set on an AMENDMENT of an order whose create fell back to the configured default courier: there is no courier name to
   * send, the courier is the default CourierServiceId, and an amendment must not go out without one.
   */
  courierPlaceholder?: boolean
  /**
   * Set on an AMENDMENT whose link does not know which courier form the existing WMS order has (the create answered "already
   * exists", or the link predates the form being recorded). The amendment then selects the courier like a fresh create,
   * including its retry rules, and reports the form that succeeded.
   */
  courierFormUnknown?: boolean
  /**
   * Set on an AMENDMENT that changes the order's header only (address, courier, notes): the lines are sent as the warehouse order already holds them, so the
   * connector must not reconcile the warehouse order's items (it could restore a quantity or re-add a line removed there) and returns no item snapshot.
   */
  headerOnly?: boolean
  /**
   * Set on an AMENDMENT whose header the warehouse order already took while its items were held back: the digest returned then as `headerDigest`. A connector that supports it posts no
   * header when the header it builds now has the same digest (it only reconciles the items); any other header is posted again.
   */
  skipHeaderIfDigest?: string
  totalVat: number
  shippingExVat: number
  shippingVat: number
  /**
   * The shipping VAT derived from the stored order (its tax minus the tax of every line), when that is positive. NEVER sent as it stands: a connector
   * sends it as `shippingVat` only behind its own setting (Mintsoft: `mintsoft_send_shipping_vat`, default off), so `shippingVat` stays 0 until then.
   */
  shippingVatDerived?: number
  /**
   * Set by a connector's `resolvePushInput`: the connector's settings have been applied to this input (Mintsoft: the shipping VAT), so the send MUST use it
   * as it stands and not read the settings again. One resolution feeds the total guard, the audit and the wire, so they cannot diverge.
   */
  settingsResolved?: true
  discountExVat: number
  discountVat: number
  lines: WmsOrderPushLine[]
}

/**
 * One line of a warehouse order as the warehouse itself numbers it: its own line id, the SKU and the whole-unit quantity it held
 * when read. IMS stores these for the orders it pushes so it can find exactly one order's lines again after the warehouse has
 * merged that order into another.
 */
export type WmsOrderItemRef = {
  externalItemId: string
  sku: string
  quantity: number
}

type WmsOrderPushResultBase = {
  /**
   * The warehouse order's lines, read back right after the create. Absent when the read-back failed or the warehouse does not
   * number its lines: that is never a failure of the push, and IMS then stores nothing for the order.
   */
  items?: WmsOrderItemRef[]
  externalOrderId: string
  externalOrderNumber: string | null
  status: string
  /** True when the order's shipping service didn't resolve and the WMS fell back to a
   *  default courier — the warehouse should verify the courier before despatch. */
  courierFallback?: boolean
  /**
   * Which CourierService form the create ended with: NAME (the name sent first), LEGACY (the "{method_id}:{method_title}"
   * form, after the courier key was refused) or PLACEHOLDER (the configured default courier). Persisted so a later
   * amendment reuses it rather than re-sending a form the WMS refused. `courierFormName` is the first name tried.
   */
  courierForm?: 'NAME' | 'LEGACY' | 'PLACEHOLDER'
  courierFormName?: string | null
}

/**
 * A push whose id came from a read that ALREADY PROVED OWNERSHIP — Mintsoft's dedupe path asserts
 * the ClientId on the row it selects, for instance. Nothing further is owed, so the link goes
 * straight to SYNCED.
 *
 * PR #680 (WMS connector removal) round 2 (Codex HIGH 4): `needsVerification` is pinned to `false` here, rather
 * than merely omitted, so this type is NOT satisfied by a push that might assert doubt. That is what
 * lets `WmsRegistrableConnector` refuse the combination described below.
 */
export type WmsOrderPushProvenResult = WmsOrderPushResultBase & {
  needsVerification?: false
}

/**
 * o3d-bjc.8: this id was MINTED by a create we did not read back, so it is bound on the connector's
 * word alone. The link is persisted PENDING_VERIFY and a later sweep proves ownership with a scoped
 * read — it must never be re-pushed, because the order already exists in the warehouse.
 */
export type WmsOrderPushUnverifiedResult = WmsOrderPushResultBase & {
  needsVerification: true
}

/**
 * THE COMBINATION THIS TYPE USED TO PERMIT (PR #680 (WMS connector removal) round 2, Codex HIGH 4).
 *
 * `needsVerification?: boolean` and `verifyPushedOrder?` were INDEPENDENTLY optional, so a connector
 * could say "I minted this id and cannot prove it is ours" while offering no way to ever prove it.
 * The push sweep resolved that combination to SYNCED — and SYNCED is what the update, hold, cancel
 * and dispatch passes act on. IMS would then amend, cancel or mark shipped an order under an id the
 * connector had explicitly disclaimed; against a real warehouse that is somebody else's order.
 *
 * It is not enough to detect it. A connector asserting a doubt it cannot resolve is asking for a
 * state that does not exist, so the contract now refuses to express it: see
 * `WmsRegistrableConnector` in ./registry.ts, which a connector cannot be registered without
 * satisfying. The sweep keeps a runtime fail-safe as well, because a connector reached through a
 * cast (or written in JavaScript) can still produce the shape at runtime — but the fail-safe is a
 * second line, not the fix.
 */
export type WmsOrderPushResult = WmsOrderPushProvenResult | WmsOrderPushUnverifiedResult

/**
 * WHICH ORDER A WRITE TO AN EXISTING WAREHOUSE ORDER IS MEANT FOR: the number IMS recorded for it (null when IMS has none). A connector
 * must verify the warehouse's own record against it (identity gate) before it writes, and refuse an order it cannot prove is this one.
 */
export type WmsExpectedOrder = { orderNumber: string | null }

export type WmsOrderCancelResult = {
  cancelled: boolean
  /** WMS status observed; a non-cancellable order is left as-is. ALREADY_CANCELLED: the WMS order was cancelled before this call (not a cancellation this call made). */
  status: string
  /**
   * Set with status MERGED_SURVIVOR: the order the call named IS a merged order (it also holds other orders' goods), so it was NOT
   * cancelled. This is the warehouse's own number for it. The caller re-points the link as merged and removes only its own lines.
   */
  mergedSurvivorNumber?: string
  // Status IDENTITY_MISMATCH / IDENTITY_UNVERIFIABLE (also carried in `mergedSurvivorNumber` as the number seen): the warehouse order could not be
  // proved to be this order, so NOTHING was written.
}

/**
 * The answer to a MERGE HOLD request (see `holdOrder`). Only `held: true` means the warehouse now holds the order awaiting a person's confirmation.
 * A request that FAILED (transport, timeout, an unreadable answer) is not an answer: `holdOrder` THROWS, so a caller can never read it as a refusal.
 */
export type WmsOrderHoldResult = {
  held: boolean
  /** HELD; or why nothing was held: NOT_FOUND, IDENTITY_MISMATCH / IDENTITY_UNVERIFIABLE (the order cannot be proved to be this order), MERGED_SURVIVOR (already merged), ALREADY_CANCELLED, NOT_HOLDABLE (past NEW), REFUSED (the warehouse said no; see `message`). */
  status: 'HELD' | 'NOT_FOUND' | 'IDENTITY_MISMATCH' | 'IDENTITY_UNVERIFIABLE' | 'MERGED_SURVIVOR' | 'ALREADY_CANCELLED' | 'NOT_HOLDABLE' | 'REFUSED'
  mergedSurvivorNumber?: string
  message?: string
}

export type WmsOrderUpdateResult = {
  /** False when the WMS order is past NEW and can no longer be amended. */
  updated: boolean
  status: string
  /**
   * The courier form the amendment ended on, returned only when it is news for the link: the link's form was unknown, or a
   * retry moved it. Persisted so later amendments reuse it. `courierFormName` is the first name tried.
   */
  courierForm?: 'NAME' | 'LEGACY' | 'PLACEHOLDER'
  courierFormName?: string | null
  /** Set with status MERGED_SURVIVOR: the order is itself a merged order, so NOTHING was amended; this is the warehouse's number for it. */
  mergedSurvivorNumber?: string
  /** Set with status ORDER_NUMBER_MISMATCH: the order is NOT flagged merged but no longer carries the number IMS pushed (this is what it carries now); nothing was amended. */
  observedOrderNumber?: string
  /** True when the amendment ended on the configured default courier: the warehouse should confirm the courier. */
  courierFallback?: boolean
  /** The warehouse order's lines as they stand after the amendment (a re-read), so the stored line ids stay current. Absent when unread. */
  items?: WmsOrderItemRef[]
  /** True only when the warehouse order's item set was actually brought in line with the order (false or absent: the item reconcile was skipped, e.g. a non-whole quantity, or the amendment was header-only). */
  itemsReconciled?: boolean
  /** Set (with `updated: true`) when the header change was applied but the order's ITEMS were deliberately left untouched because the warehouse cannot take them yet; the reason, for the operator. */
  itemsNotApplied?: string
  /** Digest of the header this amendment built (see `WmsOrderPushInput.skipHeaderIfDigest`). */
  headerDigest?: string
  /** False when the header was NOT posted because it matched `skipHeaderIfDigest`; absent or true otherwise. */
  headerPosted?: boolean
}

/**
 * The answer of {@link WmsConnector.removeOrderItems}: taking ONE order's lines out of a merged warehouse order.
 *
 *   REMOVED          every wanted line was deleted, each proved gone by a re-read, and every other line proved unchanged.
 *   ONLY_LINES_LEFT  nothing was written: the merged order holds nothing but these lines, so the caller cancels it normally.
 *   REFUSED          the removal stopped. `removed` is exactly what was deleted (and proved gone) before it stopped and `remaining`
 *                    is what is still on the warehouse order; both empty/full when nothing was written. `reason` says why.
 */
export type WmsMergedItemRemoval =
  | { kind: 'REMOVED'; removed: WmsOrderItemRef[] }
  | { kind: 'ONLY_LINES_LEFT' }
  | { kind: 'REFUSED'; reason: string; removed: WmsOrderItemRef[]; remaining: WmsOrderItemRef[] }

/**
 * The contract every WMS/3PL connector implements. Core flows depend on THIS and
 * never on a connector module.
 *
 * Generic over the id so a connector can be written for an id this build does not
 * ship — which is the only way `tests/wms-second-connector-seam.test.ts` can register
 * a fictitious warehouse and drive the generic layer through it. Production code uses
 * the default (`WmsConnector` = `WmsConnector<WmsConnectorId>`) and is unaffected.
 *
 * OPTIONAL METHODS ARE A CAPABILITY NEGOTIATION, NOT A TODO LIST. A connector that
 * cannot do something omits the method, and the generic layer must degrade — skip the
 * bulk delta, report "unsupported" for split parts, refuse a push — rather than
 * assume. That degradation is what the seam test exercises, because with one shipped
 * connector implementing nearly everything, no other test can reach those branches.
 */
/** The answer of {@link WmsConnector.findMergedSurvivor}. */
export type WmsMergedSurvivorLookup =
  | { kind: 'FOUND'; externalOrderId: string; externalOrderNumber: string }
  | { kind: 'ABSENT' }
  | { kind: 'INCONCLUSIVE'; reason: string }

/** The answer of {@link WmsConnector.reconcileAmbiguousCreate}. */
export type WmsAmbiguousCreateResolution =
  | { kind: 'ADOPT'; externalOrderId: string; externalOrderNumber: string }
  | { kind: 'NONE' }
  | { kind: 'UNRESOLVED'; reason: string }

export interface WmsConnector<Id extends string = WmsConnectorId> {
  readonly id: Id
  readonly name: string

  isConfigured(): Promise<boolean>
  validateConnection(): Promise<WmsConnectionCheck>
  fetchWarehouses(): Promise<WmsWarehouseRef[]>
  /** Per-SKU stock for a warehouse. Each line carries `onHand` and `available` separately; throws (never guesses) when the WMS response cannot supply a trustworthy `onHand`. */
  fetchStockLevels(externalWarehouseId: string): Promise<WmsStockLine[]>
  fetchProduct(externalProductId: string): Promise<WmsProductRef | null>
  fetchProductBySku(sku: string): Promise<WmsProductRef | null>
  upsertProduct(product: WmsProductDto, options: WmsUpsertProductOptions | undefined, clearance: WmsWriteClearance<'product.upsert'>): Promise<WmsProductRef>
  /** Update a linked product's content (description, short description, picture). Absent: the WMS takes no content. */
  updateProductContent?(update: WmsProductContentUpdate, clearance: WmsWriteClearance<'product.content'>): Promise<WmsProductContentResult>
  /** Delete a product record in the WMS. DESTRUCTIVE: a caller deletes only on proof that its replacements exist. Absent: the WMS cannot. */
  deleteProduct?(externalProductId: string, clearance: WmsWriteClearance<'product.delete'>): Promise<WmsProductDeleteResult>
  createAsn(input: WmsAsnInput, clearance: WmsWriteClearance<'asn.create'>): Promise<WmsAsnRef>
  /** Every supplier the warehouse holds, read-only. Throws (never returns a partial list) when the list cannot be proven complete. Absent: the WMS has no supplier list. */
  listSuppliers?(options?: { pauseMs?: number; sleep?: (ms: number) => Promise<void> }): Promise<WmsSupplierRef[]>
  /** Create a NEW supplier in the WMS. Never updates one. Absent: the WMS cannot. */
  createSupplier?(input: WmsSupplierCreateInput, clearance: WmsWriteClearance<'supplier.create'>): Promise<WmsSupplierCreateResult>
  fetchAsnById?(externalAsnId: string): Promise<WmsAsnRef | null>
  pollReturns(since: Date): Promise<WmsReturnRecord[]>
  /**
   * `beforeSend` is awaited immediately before the create request is handed to the WMS; resolving false means the
   * caller no longer holds its claim, and the connector must throw (nothing sent) instead of sending.
   */
  createBundle?(input: WmsBundleDto, options: { beforeSend?: () => Promise<boolean> } | undefined, clearance: WmsWriteClearance<'product.bundle'>): Promise<WmsBundleRef>
  fetchBundle?(externalProductId: string): Promise<WmsBundleRef | null>
  /** Resolve the live order status for a storefront order number, if supported. */
  fetchOrderStatus?(orderNumber: string): Promise<WmsOrderStatus | null>
  /**
   * Bulk delta: every order changed since `sinceIso` (already expressed in the
   * WMS tenant's timezone), for the dispatch sweep's Order/List hot-path. One
   * (paginated) call replaces N per-order status polls. Optional — a WMS with
   * no bulk-delta endpoint omits it and the sweep per-order polls as before, a
   * degradation the second-connector seam test exercises directly.
   * Implementations MUST throw (never return a partial list) on a
   * truncated/failed delta so the caller can fail safe to the per-order poll. */
  fetchOrderDelta?(sinceIso: string): Promise<WmsOrderStatus[]>
  /**
   * THE ZONE `fetchOrderDelta`'s CURSOR IS A WALL-CLOCK TIME IN — a fact about the WAREHOUSE,
   * which is why it lives on the connector and nowhere else (PR #680 (WMS connector removal) round 4, Codex
   * HIGH 1).
   *
   * The cursor is not an instant on the wire: it is a `YYYY-MM-DDTHH:MM:SS` string the warehouse
   * compares against its own `LastUpdated`, in whatever zone that warehouse keeps. Get the zone
   * wrong and the window is SHIFTED BY HOURS — and a window that starts late does not error, it
   * returns fewer rows. The orders in the gap are simply never read, the sweep reports a clean
   * pass, and the watermark advances past them. Silent non-fulfilment, exactly like the shared
   * watermark this connector namespace replaced.
   *
   * So it is REQUIRED of any connector that has a delta: `WmsRegistrableConnector` refuses to
   * register `fetchOrderDelta` without it, and the dispatch sweep carries no default of its own
   * to fall back on. A tenant may still override it with the connector's own
   * `<id>_api_timezone` setting row; there is no cross-connector fallback, and never a shipped
   * connector's zone standing in for an unconfigured one.
   *
   * `'UTC'` is a legitimate value and means "no conversion".
   */
  deltaCursorTimeZone?: string
  /**
   * Tri-state order-presence probe for reconciliation (q66in.4.4). Distinct from
   * fetchOrderStatus, whose null CONFLATES "definitively absent" with
   * "ambiguous match" (e.g. several merged candidates) — a reconcile that reads
   * ambiguity as deletion would offer a re-push that DUPLICATES the WMS order.
   * MISSING must mean the WMS verifiably has no trace of the order.
   */
  probeOrderPresence?(orderNumber: string): Promise<'FOUND' | 'MISSING' | 'AMBIGUOUS'>
  /** All parts of a (possibly split) order, each with its own status/tracking/dispatched
   *  flag — for per-part dispatch reconciliation. */
  fetchOrderParts?(orderNumber: string): Promise<WmsOrderPart[]>
  /** Line items (SKU + whole-unit qty) of a single order/part. */
  fetchOrderPartItems?(externalPartId: string): Promise<Array<{ sku: string; qty: number }>>
  /** Push (create) an order into the WMS for fulfilment; idempotent on re-push. */
  /**
   * The input as this connector will send it, with its own settings applied (e.g. a derived figure it only sends behind a switch). The sweep runs the total guard and
   * records the audit intent on THIS result, so what is checked and recorded is what goes on the wire. Absent: the input is sent as built. Read-only; sends nothing.
   */
  resolvePushInput?(input: WmsOrderPushInput): Promise<WmsOrderPushInput>
  pushOrder?(input: WmsOrderPushInput, clearance: WmsWriteClearance<'order.create'>): Promise<WmsOrderPushResult>
  /**
   * o3d-bjc.8: prove that a minted id really is ours, without mutating anything.
   *
   * `reference` is OUR record of the order — never anything the create response
   * said. Tenant agreement alone only means "we may touch this row"; identity
   * agreement is what says "this row IS the order we created".
   *
   *   'ours'    — a scoped read found it, under our tenant AND our reference.
   *   'foreign' — it exists and is NOT ours. Quarantine; never re-push (the
   *               order we created is still out there under some id).
   *   'unknown' — we could not tell (transient failure, or nothing found yet).
   *               Stay PENDING_VERIFY and try again; guessing either way is how
   *               a real warehouse order gets duplicated or orphaned.
   */
  verifyPushedOrder?(
    externalOrderId: string,
    reference: { orderNumber: string | null; externalReference: string | null },
  ): Promise<'ours' | 'foreign' | 'unknown'>
  /**
   * Resolve a create whose outcome was never recorded, by READING the warehouse (no write, ever).
   *
   * `reference` is OUR record of the order. The answer binds an id only when the warehouse's own record
   * carries THIS order's stable external reference:
   *   'ADOPT'      - exactly one order, provably ours. The caller links it (still to be proved by
   *                  verifyPushedOrder before anything is amended, cancelled or dispatched).
   *   'NONE'       - the warehouse holds nothing under the reference; the caller's ordinary flow decides.
   *   'UNRESOLVED' - something is there that is NOT provably this order (a number-only match, several
   *                  matches, a merged survivor). Nothing is bound; `reason` is for the operator.
   */
  reconcileAmbiguousCreate?(
    reference: { orderNumber: string; externalReference: string },
  ): Promise<WmsAmbiguousCreateResolution>
  /**
   * READ-ONLY. When a hold or cancel finds the WMS order gone (a 404), ask whether it was MERGED into another order: the order
   * with this number as one part of a combined number AND flagged as a merge. Exactly one such order is returned; anything else
   * (none, several, an incomplete search page) is null, and the caller treats the order as simply not found.
   */
  findMergedSurvivor?(orderNumber: string): Promise<WmsMergedSurvivorLookup>
  /**
   * READ-ONLY. The lines of a warehouse order as the warehouse itself numbers them (id, SKU, whole quantity), read strictly: it THROWS
   * rather than answering fewer lines when the response is unreadable. Used to PROVE a merge (the candidate survivor must hold every
   * recorded line id of the order) before a link is re-pointed at it.
   */
  fetchOrderItemRefs?(externalOrderId: string): Promise<WmsOrderItemRef[]>
  /**
   * READ-ONLY. The same lines, but only when the warehouse order is provably this client's own and NOT flagged as a merge of several orders: a merged order answers null
   * (its lines are other orders' too, so none may be recorded as this order's). Used to record what an adopted warehouse order holds.
   */
  fetchOwnOrderItemRefs?(externalOrderId: string): Promise<WmsOrderItemRef[] | null>
  /**
   * READ-ONLY. The amend gate without the amendment: can this warehouse order still be amended (it exists, is this order, is not merged, is still NEW)? Used before IMS commits a change the warehouse order would have to take.
   * Throws when the warehouse cannot be read; the caller treats that as unknown, never as amendable.
   */
  probeOrderAmendable?(externalOrderId: string, expectedOrderNumber: string | null): Promise<{ amendable: true } | { amendable: false; status: string }>
  /** Amend an already-pushed WMS order; a no-op (updated=false) if past NEW. */
  updateOrder?(externalOrderId: string, input: WmsOrderPushInput, clearance: WmsWriteClearance<'order.amend'>): Promise<WmsOrderUpdateResult>
  /** Cancel a WMS order by its external id; a no-op (success) if past NEW. */
  cancelOrder?(externalOrderId: string, expected: WmsExpectedOrder, clearance: WmsWriteClearance<'order.cancel' | 'order.hold'>): Promise<WmsOrderCancelResult>
  /**
   * Hold a warehouse order for a person to MERGE it (awaiting confirmation), keeping it alive. Only for merge holds; the withdrawal hold is the cancel-based
   * `cancelOrder` and is unchanged. There is deliberately NO release counterpart: a merge hold is confirmed by a person in the warehouse's own system.
   * Throws when the outcome is unknown (transport failure); answers `held: false` only for a definite refusal or a gate that proved the hold wrong.
   */
  holdOrder?(externalOrderId: string, expected: WmsExpectedOrder, clearance: WmsWriteClearance<'order.hold'>): Promise<WmsOrderHoldResult>
  /**
   * Cancel a MERGED order, but only while it still holds EXACTLY `items` (the lines of the order being cancelled; the connector re-reads
   * them immediately before the cancel and answers status MERGED_LINES_CHANGED, cancelling nothing, when they differ). `cancelOrder` refuses a merged order (status MERGED_SURVIVOR) because it holds other orders' goods.
   */
  cancelMergedOrder?(externalOrderId: string, expected: WmsExpectedOrder, items: WmsOrderItemRef[], clearance: WmsWriteClearance<'order.cancel'>): Promise<WmsOrderCancelResult>
  /**
   * Take the given lines (one IMS order's, by the warehouse's own line ids) out of a MERGED warehouse order, and nothing else. Only
   * while the warehouse order can still be changed; every line is checked (present, same SKU, same quantity) BEFORE anything is
   * deleted, each delete is proved by a re-read, and the other lines are proved unchanged. Never cancels the order itself: when
   * these are the only lines left it answers ONLY_LINES_LEFT and writes nothing.
   */
  removeOrderItems?(externalOrderId: string, expected: WmsExpectedOrder, items: WmsOrderItemRef[], clearance: WmsWriteClearance<'order.cancel'>): Promise<WmsMergedItemRemoval>
  /** Post a note onto the WMS order. KEPT FOR THE CONTRACT ONLY: IMS calls it nowhere (the warehouse's staff do not read order comments; IMS raises an
   *  operator task instead, lib/domain/wms/operator-tasks.ts), and tests/wms-no-order-comment-writes.test.ts is red if a call is reintroduced. */
  addOrderComment?(externalOrderId: string, comment: string, clearance: WmsWriteClearance<'order.comment'>): Promise<void>
  /**
   * The texts of the comments already on a warehouse order (a read-only fetch). Throws when the comments cannot be read (never answers an empty
   * list for "unknown"). Optional. IMS no longer posts comments (it raises operator tasks), so the order-push sweep does not use this.
   */
  readOrderComments?(externalOrderId: string): Promise<string[]>
  verifyWebhookSignature?(
    rawBody: string,
    signatureHeader: string | null,
    options?: { timestamp?: string | null },
  ): Promise<boolean> | boolean
}
