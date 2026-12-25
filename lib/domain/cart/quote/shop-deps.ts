import { createHash } from 'node:crypto'

import { fetchCalcuratesRates } from '@/lib/connectors/calcurates/rates-client'
import { fetchDutifyQuote } from '@/lib/connectors/dutify/landed-cost-client'
import { fetchWooDiscountRuleRows } from '@/lib/connectors/woocommerce/cart-reference'

import { calcuratesShippingProvider } from '../providers/calcurates-shipping'
import { consignmentKey, dutifyDutyProvider, type DutifyProviderDeps } from '../providers/dutify-duty'
import { shopState } from '../providers/shop-state'
import type { ShippingRequest } from '../providers/types'
import { wooCatalogueSource } from '../providers/woo-catalogue'
import { wooRolesSource } from '../providers/woo-reference'
import type { QuoteDeps } from './gather-facts'
import { liveQuoteDeps, type LiveQuoteSeams } from './live-deps'

/**
 * THE LIVE SOURCES OF THE SHOP'S BASKETS (docs/cart-engine.md, "Shared sources for baskets"): those of `liveQuoteDeps` without the daily call
 * budgets, with the catalogue, the discount rule rows and customers' roles remembered in this process and both providers behind a guard
 * (providers/provider-guard.ts). Rows are remembered, not parsed rules: those depend on the instant of the quote. Coupons, balances and the fee
 * settings are read for each quote. A comparison run and the staff test quote do not use this.
 */

/** Test seams: what is shared stands around these. */
export type ShopQuoteSeams = {
  catalogue?: QuoteDeps['catalogue']
  rows?: () => ReturnType<typeof fetchWooDiscountRuleRows>
  roles?: QuoteDeps['roles']
  shipping?: Parameters<typeof calcuratesShippingProvider>[1]
  duty?: DutifyProviderDeps
  stored?: LiveQuoteSeams['stored']
  now?: () => number
}

/** Everything a shipping request asks, but the instant it is priced at. */
const shippingKey = (req: ShippingRequest) => createHash('sha256').update(JSON.stringify({ ...req, pricedAt: undefined })).digest('hex')

export async function shopQuoteDeps(seams: ShopQuoteSeams = {}): Promise<QuoteDeps> {
  const state = shopState()
  const now = seams.now ?? Date.now
  const readCatalogue = seams.catalogue ?? wooCatalogueSource()
  const readRows = seams.rows ?? (() => fetchWooDiscountRuleRows())
  const readRoles = seams.roles ?? wooRolesSource()
  const rates = seams.shipping?.rates ?? fetchCalcuratesRates
  const askDuty = seams.duty?.quote ?? fetchDutifyQuote

  return liveQuoteDeps({ useDailyBudget: false }, {
    catalogue: () => state.catalogue.get('', readCatalogue, now),
    rows: () => state.rules.get('', readRows, now),
    roles: (customer) => (customer.kind === 'guest' ? readRoles(customer) : state.roles.get(customer.customerId, () => readRoles(customer), now)),
    // A provider of its own for every request: what an instance remembers never expires.
    shipping: (options) => ({
      options: (req) => state.shipping.ask(shippingKey(req), now, (send) => calcuratesShippingProvider(options, {
        ...seams.shipping,
        rates: (body, call) => send(() => rates(body, call)) as ReturnType<typeof rates>,
      }).options(req)),
    }),
    duty: (options) => ({
      quote: (req) => state.duty.ask(consignmentKey(req), now, (send) => dutifyDutyProvider(options, {
        ...seams.duty,
        quote: (payload, call) => send(() => askDuty(payload, call)),
      }).quote(req)),
    }),
    stored: seams.stored,
  })
}
