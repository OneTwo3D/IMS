/** Money and days as the return case screens show them. Client-safe. */
import { formatDateTime } from '@/lib/format-datetime'
import { formatIntlMoney } from '@/lib/money-symbol'

export function caseMoneyText(amount: string | number | null, currency: string): string {
  if (amount === null) return '-'
  return formatIntlMoney(new Intl.NumberFormat('en-GB', { style: 'currency', currency }), Number(amount))
}

export function caseDay(value: Date | string, timeZone: string): string {
  return formatDateTime(value, { day: 'numeric', month: 'short', year: 'numeric' }, timeZone)
}

export function caseTime(value: Date | string, timeZone: string): string {
  return formatDateTime(value, { day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' }, timeZone)
}
