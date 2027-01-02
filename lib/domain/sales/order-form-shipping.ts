// Import-free: the sales order form (a client component) and the server's unchanged-edit check use this.

/**
 * The shipping figure the order form shows for a saved order: the stored net figure, grossed up by the order's rate (to the cent) when the stored amounts include VAT.
 * A net figure is shown as stored: rounding it would change the order's shipping on a save that changed nothing (a shop order can hold more than two decimals).
 * `amountsIncludeVat`, not `pricesIncludeVat`: a shop order's flag says how the shop displays prices, while its stored prices are net.
 */
export function orderFormShipping(order: { shippingForeign: number; taxRatePercent: number | null; amountsIncludeVat: boolean }): number {
  const vat = order.taxRatePercent ?? 0
  if (!(order.amountsIncludeVat && vat > 0)) return order.shippingForeign
  return Math.round(order.shippingForeign * (1 + vat) * 100) / 100
}
