/**
 * What the tax banner says, from the drift snapshot: real differences against Xero, rates that do not fit the
 * EU set-up, the set-up not being switched on, and shop tax rates that are not linked for it.
 */
import type { TaxRateDifference } from './tax-rate-difference'

/** The drift item that belongs to no rate: the shop's tax-rate links (see the accounting connector's scheme check). */
export const SHOP_TAX_LINK_ITEM_ID = 'eu-vat-declared-mappings'

export type TaxDriftRow = { rate: string; what: string; now: string; other: string }

export type TaxDriftView = {
  xero: TaxDriftRow[]
  /** How many rates the `xero` rows belong to. */
  xeroRateCount: number
  /** Rates whose invoices would carry Xero's percentage. */
  invoiceVatRates: string[]
  euSetup: TaxDriftRow[]
  euSetupRateCount: number
  euSetupOff: boolean
  shopLinks: boolean
  /** Rates flagged by a check that ran before differences were recorded. */
  unexplained: string[]
  empty: boolean
}

export function buildTaxDriftView(
  byTaxRateId: Record<string, { taxRateId: string; name: string; differences?: TaxRateDifference[] }>,
): TaxDriftView {
  const xero: TaxDriftRow[] = []
  const euSetup: TaxDriftRow[] = []
  const invoiceVatRates = new Set<string>()
  const xeroRates = new Set<string>()
  const euRates = new Set<string>()
  const unexplained: string[] = []
  let euSetupOff = false
  let shopLinks = false
  for (const entry of Object.values(byTaxRateId)) {
    if (entry.taxRateId === SHOP_TAX_LINK_ITEM_ID) { shopLinks = true; continue }
    const differences = entry.differences ?? []
    if (differences.length === 0) { unexplained.push(entry.name); continue }
    for (const d of differences) {
      if (d.kind === 'eu-off') { euSetupOff = true; continue }
      const row = { rate: entry.name, what: d.what, now: d.now, other: d.other }
      if (d.kind === 'xero') { xero.push(row); xeroRates.add(entry.taxRateId) }
      else { euSetup.push(row); euRates.add(entry.taxRateId) }
      if (d.changesInvoiceVat) invoiceVatRates.add(entry.name)
    }
  }
  return {
    xero,
    xeroRateCount: xeroRates.size,
    invoiceVatRates: [...invoiceVatRates],
    euSetup,
    euSetupRateCount: euRates.size,
    euSetupOff,
    shopLinks,
    unexplained,
    empty: xero.length === 0 && euSetup.length === 0 && !euSetupOff && !shopLinks && unexplained.length === 0,
  }
}
