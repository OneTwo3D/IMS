/**
 * THE SIGNED TRANSPORT OF THE PRODUCT IMPORT'S READS (lib/domain/product-master/import/read.ts): the helper plugin's three product master routes, plugin 1.8.0 or later.
 *
 * NO SHOP DATA IS CHANGED: each request is a GET through `helperRead` (cart-reference.ts), signed like the cart reference reads and held to HELPER_READ_ALLOWLIST (aelia-rates.ts); nothing here has
 * a method or a body. The plugin notes each signed read's one-time number in the shop's options table for a short time.
 */

import type { ProductMasterTransport } from '@/lib/domain/product-master/import/read'
import { PRODUCT_MASTER_GROUPS_PATH, PRODUCT_MASTER_PRODUCT_PATH, PRODUCT_MASTER_TERMS_PATH } from './aelia-rates'
import { helperRead, type CartReferenceDeps } from './cart-reference'

/** A page of groups or terms reads the whole list on the shop's side; a product reads little but may carry long texts. */
const PAGE_TIMEOUT_MS = 60_000
const PRODUCT_TIMEOUT_MS = 30_000

export function signedProductMasterTransport(deps: CartReferenceDeps = {}): ProductMasterTransport {
  const asking = { ...deps, markTransient: true }
  return (request) =>
    request.route === 'product'
      ? helperRead(`${PRODUCT_MASTER_PRODUCT_PATH}/${request.externalId}`, {}, asking, PRODUCT_TIMEOUT_MS)
      : helperRead(request.route === 'terms' ? PRODUCT_MASTER_TERMS_PATH : PRODUCT_MASTER_GROUPS_PATH, { page: String(request.page) }, asking, PAGE_TIMEOUT_MS)
}
