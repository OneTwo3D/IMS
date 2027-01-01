/** An amount in the order's currency, with its symbol. Browser-safe: no imports. */
export function formatSupplierMoney(value: number, currency: string): string {
  try {
    return new Intl.NumberFormat('en-GB', { style: 'currency', currency }).format(value)
  } catch {
    return `${currency} ${value.toFixed(2)}`
  }
}
