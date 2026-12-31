/**
 * One thing that differs on a tax rate, in words a shop owner reads. Import-free: client components use it.
 *
 * `xero`     IMS says `now`, Xero says `other`.
 * `eu-setup` the rate has `now`; the EU tax set-up says it should have `other`.
 * `eu-off`   the same, while the EU set-up has not been switched on: summed up in one line, never listed rate by rate.
 */
export type TaxRateDifference = {
  kind: 'xero' | 'eu-setup' | 'eu-off'
  what: string
  now: string
  other: string
  /** True only where an invoice on this rate would carry Xero's percentage instead of the one IMS holds. */
  changesInvoiceVat?: boolean
}

export function parseTaxRateDifferences(raw: unknown): TaxRateDifference[] {
  if (!Array.isArray(raw)) return []
  return raw.filter((d): d is TaxRateDifference => {
    const x = d as Partial<TaxRateDifference> | null
    return !!x && (x.kind === 'xero' || x.kind === 'eu-setup' || x.kind === 'eu-off')
      && typeof x.what === 'string' && typeof x.now === 'string' && typeof x.other === 'string'
  })
}

/** Appends the differences not already there: two checks can report the same one on one rate. */
export function addTaxRateDifferences(to: TaxRateDifference[], more: readonly TaxRateDifference[]): void {
  for (const d of more) {
    if (!to.some((t) => t.kind === d.kind && t.what === d.what && t.now === d.now && t.other === d.other)) to.push(d)
  }
}
