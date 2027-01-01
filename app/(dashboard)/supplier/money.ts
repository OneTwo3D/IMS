import { formatIntlMoney } from '@/lib/money-symbol'

/** An amount in the order's currency, with its symbol. Browser-safe. */
export function formatSupplierMoney(value: number, currency: string): string {
  try {
    return formatIntlMoney(new Intl.NumberFormat('en-GB', { style: 'currency', currency }), value)
  } catch {
    return `${currency} ${value.toFixed(2)}`
  }
}
