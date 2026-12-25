/**
 * Storefront-mapped IMS tax rates must be ACTIVE on the rig.
 *
 * The WooCommerce importer refuses to post an invoice for an order that moved money under a
 * rate whose IMS mapping points at an INACTIVE rate (wc_invoice_tax_does_not_reconcile), so one
 * inactive mapped rate - e.g. "Zero Rated VAT" - silently holds every such order's sales invoice.
 *
 * Pure (no db, no network) so it is unit-testable. Used by preflight (report) and by
 * scripts/provision-xero-demo.ts (activate, e2e database only).
 */

export type MappedRateRow = {
  id: string
  name: string
  active: boolean
  accountingTaxType: string | null
  /** Set when a re-key replaced this rate; such a rate is never switched on. */
  replacedById?: string | null
}

/** Problem line for preflight: names every inactive mapped rate, or null when there are none. */
export function inactiveMappedRateProblem(names: string[]): string | null {
  if (!names.length) return null
  return (
    `${names.length} IMS tax rate(s) that a WooCommerce tax rate is mapped to are INACTIVE: ` +
    `${names.map((n) => `"${n}"`).join(', ')}. The importer holds the sales invoice of any order that moved ` +
    `money under such a rate (wc_invoice_tax_does_not_reconcile). Run scripts/provision-xero-demo.ts ` +
    `from the e2e instance (it activates mapped rates that carry a live Demo tax type), or activate the ` +
    `rate by hand with the correct accounting tax type.`
  )
}

export type ActivationPlan = {
  /** Inactive mapped rates safe to switch on: a tax type that the live org reports ACTIVE. */
  activate: MappedRateRow[]
  /** Inactive mapped rates that must NOT be switched on, with the reason. */
  blocked: Array<{ rate: MappedRateRow; reason: string }>
}

/**
 * Decide which inactive mapped rates the provisioner may activate. A rate is only activated when
 * its accounting_tax_type is set AND the live org reports that type ACTIVE - activating one with
 * no/stale type would trade a held invoice for an invoice posted with the wrong or no TaxType.
 */
export function planMappedRateActivation(rows: MappedRateRow[], liveActiveTaxTypes: ReadonlySet<string>): ActivationPlan {
  const plan: ActivationPlan = { activate: [], blocked: [] }
  for (const rate of rows) {
    if (rate.active) continue
    if (rate.replacedById) {
      plan.blocked.push({ rate, reason: `replaced by ${rate.replacedById}; re-point the storefront mapping at the replacement rate` })
      continue
    }
    const type = rate.accountingTaxType?.trim() ?? ''
    if (!type) {
      plan.blocked.push({ rate, reason: 'no accounting_tax_type (run --remap-only, or choose one by hand)' })
    } else if (!liveActiveTaxTypes.has(type)) {
      plan.blocked.push({ rate, reason: `accounting_tax_type ${type} is not an ACTIVE tax rate in the live Xero org` })
    } else {
      plan.activate.push(rate)
    }
  }
  return plan
}
