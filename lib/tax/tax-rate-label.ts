/** How a VAT rate is named on the sales order screens. Import-free: client components use it. */

export function taxPercentText(rate: number): string {
  return `${Number((rate * 100).toFixed(2))}%`
}

/** The rate's name, with its percentage appended only when the name does not already state that percentage. */
export function taxRateLabel(name: string, rate: number): string {
  const percent = taxPercentText(rate)
  const stated = new RegExp(`(^|[^0-9.,])${percent.replace('.', '[.,]')}`)
  return stated.test(name) ? name : `${name} (${percent})`
}
