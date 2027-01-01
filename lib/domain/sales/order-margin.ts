/**
 * The margin shown for one sales order, on the list and the order page: on GOODS SALES EXCLUDING VAT, after discounts. Shipping,
 * duty and fee lines (also those collected under IOSS, VOEC or DDP), gift cards and VAT are not revenue. This is the basis of
 * the front page and reports (order-figures.ts) and of the new-order form's estimate. Refunds are not taken off this
 * per-order figure; the order page lists them beneath it.
 */
import { orderSplit, type FigureOrder } from '@/lib/domain/sales/order-figures'

export function orderMarginPercent(order: FigureOrder, cogsBase: number | null): number | null {
  if (cogsBase === null) return null
  const revenue = Number(orderSplit(order).goods)
  return revenue > 0 ? ((revenue - cogsBase) / revenue) * 100 : null
}
