/** What a notification says. Document numbers, counts, an order's value and a bell notification's title only: the text passes through Google. */
import { toDecimal, type DecimalInput } from '@/lib/domain/math/decimal'
import { formatMoney } from '@/lib/utils'

const TITLE_MAX_LENGTH = 150

export function clipTitle(title: string): string {
  const text = title.replace(/\s+/g, ' ').trim()
  return text.length > TITLE_MAX_LENGTH ? `${text.slice(0, TITLE_MAX_LENGTH - 1)}…` : text
}

/** A page of the IMS: starts with exactly one "/". A fragment (#...) is dropped first; anything else that is not such a page is left out. */
export function safePath(path: string | null | undefined): string | null {
  const page = path?.split('#', 1)[0]
  return page && /^\/(?![/\\])[A-Za-z0-9\-._~/?=&%]{0,300}$/.test(page) ? page : null
}

/**
 * The order's grand total as the sales order page shows it (SalesOrder.totalForeign, in the order's currency, screen money
 * style). Empty when there is no usable figure: an unknown value is never shown as zero, a stored zero is shown.
 */
export function orderValueText(total: DecimalInput | null | undefined, currencySymbol: string): string {
  if (total === null || total === undefined || total === '') return ''
  try {
    const value = toDecimal(total)
    if (!value.isFinite() || (value.isNegative() && !value.isZero())) return ''
    return formatMoney(Number(value.toFixed(2)), currencySymbol)
  } catch {
    return ''
  }
}

/** The number a person knows the order by. A hand-made order's external number is free text, so only a shop's is used. */
export function orderLabel(order: { id: string; orderNumber: string | null; externalOrderNumber: string | null }, fromStorefront: boolean): string {
  return order.orderNumber ?? (fromStorefront ? order.externalOrderNumber : null) ?? order.id.slice(0, 8)
}

export function purchaseOrderLabel(reference: string): string {
  return /^PO\b/i.test(reference) ? reference : `PO ${reference}`
}
