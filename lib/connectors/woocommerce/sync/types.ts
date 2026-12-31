/**
 * Full WooCommerce REST API v3 response types for sync operations.
 */

export type WcAddress = {
  first_name: string
  last_name: string
  company: string
  address_1: string
  address_2: string
  city: string
  state: string
  postcode: string
  country: string
  email?: string
  phone?: string
}

export type WcLineItem = {
  id: number
  name: string
  product_id: number
  variation_id: number
  quantity: number
  tax_class: string
  subtotal: string      // before discount (line total pre-coupon)
  subtotal_tax: string
  total: string         // after discount
  total_tax: string
  taxes: { id: number; total: string; subtotal: string }[]
  meta_data: WcMeta[]
  sku: string
  price: number
}

export type WcShippingLine = {
  id: number
  method_title: string
  method_id: string
  total: string
  total_tax: string
  taxes: { id: number; total: string }[]
  /** Present on REST v3; carries the storefront's courier key (`_o3d_courier_key`). */
  meta_data?: WcMeta[]
}

export type WcCouponLine = {
  id: number
  code: string
  discount: string      // discount amount
  discount_tax: string
  /**
   * Where WooCommerce records WHICH KIND of coupon this was: `coupon_info` (8.7+, a JSON string
   * `[id, code, discount_type, amount]`) or the legacy `coupon_data` (an object carrying
   * `discount_type`). Optional because older payloads and fixtures carry none; the classifier treats
   * an absent type as "unknown", never as "discount".
   */
  meta_data?: WcMeta[]
}

export type WcFeeLine = {
  id: number
  name: string
  tax_class?: string
  total: string
  total_tax: string
  taxes?: { id: number; total: string }[]
  /** Item meta. The wclc plugin marks its fee lines here (`_wclc_fee`, `_wclc_fee_kind`); absent on older payloads. */
  meta_data?: WcMeta[]
}

export type WcTaxLine = {
  id: number
  rate_code: string
  rate_id: number
  label: string
  compound: boolean
  tax_total: string
  shipping_tax_total: string
}

export type WcMeta = {
  id: number
  key: string
  value: unknown
}

export type WcRefundRef = {
  id: number
  reason: string
  total: string
}

export type WcFullOrder = {
  id: number
  /** The helper plugin's captured withdrawal request id, a TOP-LEVEL response field (never meta_data, so a round-tripping client cannot persist it). */
  _oti_wdraw_request_id?: number | string | null
  parent_id: number
  number: string
  order_key: string
  created_via: string
  version: string
  status: string
  currency: string
  /** The language the order was placed in (Polylang for WooCommerce), e.g. "de". */
  lang?: string
  date_created: string
  date_created_gmt: string
  date_modified: string
  date_modified_gmt: string
  discount_total: string
  discount_tax: string
  shipping_total: string
  shipping_tax: string
  cart_tax: string
  total: string
  total_tax: string
  prices_include_tax: boolean
  customer_id: number
  customer_ip_address: string
  customer_note: string
  billing: WcAddress
  shipping: WcAddress
  payment_method: string
  payment_method_title: string
  transaction_id: string
  date_paid: string | null
  date_paid_gmt: string | null
  date_completed: string | null
  date_completed_gmt: string | null
  cart_hash: string
  meta_data: WcMeta[]
  line_items: WcLineItem[]
  tax_lines: WcTaxLine[]
  shipping_lines: WcShippingLine[]
  fee_lines: WcFeeLine[]
  coupon_lines: WcCouponLine[]
  refunds: WcRefundRef[]
}

export type WcRefundLineItem = {
  id: number
  name: string
  product_id: number
  variation_id: number
  quantity: number // negative for refund
  tax_class: string
  subtotal: string
  subtotal_tax: string
  total: string
  total_tax: string
  sku: string
  meta_data: WcMeta[]
  refund_total: number
  /** The tax the refund returned on this item, per WooCommerce tax rate id. */
  taxes?: { id: number; total: string }[]
}

export type WcRefund = {
  id: number
  parent_id?: number
  date_created: string
  date_created_gmt: string
  amount: string
  reason: string
  refunded_by: number
  refunded_payment: boolean
  meta_data: WcMeta[]
  line_items: WcRefundLineItem[]
  shipping_lines?: WcShippingLine[]
  /** A refunded fee: WooCommerce reports its net and tax negative, like the other refund lines. */
  fee_lines?: { id?: number; name?: string; total?: string; total_tax?: string; taxes?: { id: number; total: string }[]; meta_data?: WcMeta[] }[]
}

export type WcFullProduct = {
  id: number
  name: string
  slug: string
  permalink: string
  date_created: string
  date_modified: string
  date_modified_gmt?: string
  type: string // simple, grouped, external, variable
  status: string // draft, pending, private, publish
  featured: boolean
  catalog_visibility: string
  description: string
  short_description: string
  sku: string
  price: string
  regular_price: string
  sale_price: string
  on_sale: boolean
  purchasable: boolean
  total_sales: number
  virtual: boolean
  downloadable: boolean
  tax_status: string
  tax_class: string
  manage_stock: boolean
  stock_quantity: number | null
  stock_status: string // instock, outofstock, onbackorder
  backorders: string
  weight: string
  dimensions: { length: string; width: string; height: string }
  categories: { id: number; name: string; slug: string }[]
  tags: { id: number; name: string; slug: string }[]
  images: { id: number; src: string; name: string; alt: string; date_modified_gmt?: string }[]
  attributes: { id: number; name: string; slug?: string; position: number; visible: boolean; variation: boolean; options: string[] }[]
  variations: number[]
  meta_data: WcMeta[]
  parent_id: number
  global_unique_id?: string  // WC 9.2+ native GTIN/EAN/UPC/ISBN field
  customs_commodity_code?: string  // WC 11.3 native customs fields
  customs_country_of_origin?: string  // ISO 3166-1 alpha-2
  customs_description?: string  // <= 35 chars, plain text
  lang?: unknown  // Polylang: the language of this product ("en"); absent on a shop without translations
}

export type WcVariation = {
  id: number
  sku: string
  status: string
  description: string
  price: string
  regular_price: string
  sale_price: string
  on_sale: boolean
  manage_stock: boolean
  stock_quantity: number | null
  stock_status: string
  weight: string
  dimensions: { length: string; width: string; height: string }
  /** wc/v3 variations carry one picture as `image` (null/absent when none); `images` is not sent. */
  image?: { id: number; src: string; name: string; alt: string; date_modified_gmt?: string } | null
  images?: { id: number; src: string; name: string; alt: string; date_modified_gmt?: string }[]
  date_modified_gmt?: string
  attributes: { id: number; name: string; option: string }[]
  meta_data: WcMeta[]
  parent_id: number
  global_unique_id?: string
  customs_commodity_code?: string  // in view context a variation inherits its parent's value
  customs_country_of_origin?: string
  customs_description?: string
}

export type WcTrackingItem = {
  tracking_provider: string
  tracking_number: string
  date_shipped: string
  custom_tracking_provider?: string
  custom_tracking_link?: string
}

export type SyncResult = {
  synced: number
  skipped: number
  errors: string[]
  /** Things that went wrong AFTER the run's real work committed (they never hold a cursor and never fail the run): for example the drain of deferred order comparisons. */
  warnings?: string[]
}

export type StockSyncResult = SyncResult & {
  /** Products with stocked warehouses that are candidates for sync. */
  candidates: number
  /** Candidates whose externalProductId is known (either pre-stored or resolved this run). */
  matched: number
  /** Candidates whose SKU was not found in WooCommerce. */
  unmatched: number
  /** Whether any batch POST to WC actually succeeded. */
  pushed: boolean
  /** Short message explaining the outcome (for UI display). */
  message: string
  /** Up to 10 SKUs that could not be matched in WC — shown to operators. */
  unmatchedSkuSample: string[]
  /**
   * The run was refused before any work started (stock sync disabled in
   * settings, missing credentials, or no syncToStore warehouses). Distinct
   * from a benign "nothing to push" no-op: an operator-requested push that
   * aborts must surface as a failure, and a queued job must be retained.
   */
  aborted?: boolean
  /**
   * A credentials rebind aborted the push part-way: how many pushes were never attempted, and the notice for it. Carried on the result,
   * NOT only as the last entry of `errors`, because a reader that truncates `errors` (the manual sync screen shows 20) would drop it.
   * Distinct from `aborted` (a refusal before any work started, "nothing was pushed").
   */
  abortedRemaining?: number
  abortNotice?: string
  /**
   * The producer-side hold kept this push as a shadow instead of sending it. Always accompanies `aborted`. NOT a failure to
   * retry, NOT queued, NOT pushed: nothing was sent and nothing is waiting.
   */
  shadowed?: boolean
  /**
   * Set only on a run given a `chunk` window in which EVERY candidate reached a completed outcome (not on a refusal, an outage,
   * a mid-run abort, or any failed SKU lookup, preflight page, cleared stale mapping or failed push entry): the window was handled, and `nextCursor` is the id to resume after, or null when the window was the last one.
   */
  chunk?: { nextCursor: string | null; totalCandidates: number }
  /**
   * The outbound-write hold (no grant, or a grant for another store) refuses WooCommerce writes from this process, so the push
   * stopped before it read anything. Always accompanies `aborted`. Nothing was sent. NOT a reconciliation: callers must not stamp it.
   */
  held?: boolean
  /**
   * The `wc_stock_sync_enabled` setting is off, so the push was refused before it started. Always accompanies `aborted`. Nothing was sent.
   * A queued job that meets it is kept without spending an attempt: an operator's switch is not a failure of the work.
   */
  settingDisabled?: boolean
  /** Variable parents skipped this pass because their variation list could not be read completely (reported, not a window error). */
  skippedParents?: string[]
}
