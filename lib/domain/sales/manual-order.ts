/**
 * WHETHER A SALES ORDER WAS MADE BY HAND, for the ORDER EDIT paths that work VAT out (the full edit, the edit form and the invoice update the edit
 * queues). The address edit works out none and goes by the storefront link alone. A manual order's VAT rates are worked out by the IMS; a shop
 * order's come from the shop and are left as they are. A shop order is one a storefront import linked (`handLinked` false), or one a webshop checkout
 * made, which has no link at all. An order joined to a shop order by hand was made by hand. Both arguments are required, so that a reader cannot
 * leave one out of its query unnoticed.
 */
export function isManualOrder(order: { shoppingLinks: ReadonlyArray<{ handLinked: boolean | null }>; cartCheckout: { id: string } | null }): boolean {
  return order.cartCheckout === null && order.shoppingLinks.every((link) => link.handLinked === true)
}
