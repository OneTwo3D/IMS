/**
 * THE ONE QUESTION "IS THIS ORDER A WOOCOMMERCE-IMPORTED ORDER?" for every reader that decides a VAT / price basis or an invoice-number source.
 *
 * A shopping link with `handLinked = true` joins a hand-made IMS order to a WooCommerce order the import refused. That order is the operator's own: its prices are
 * stored the way the manual form stores them (gross when "prices include VAT"), IMS mints its own invoice number, and nothing in the WooCommerce import's
 * conventions (net amounts, the order tax being the sum of its components, a Xeroom-supplied number) applies to it. Reading it as an imported order
 * mis-reads gross prices as net. Every such reader goes through this predicate and the link rows it reads must select `handLinked`.
 */
export type ShoppingLinkBasis = { connector: string; handLinked: boolean | null }

/** A link that makes its order a WooCommerce-IMPORTED order: the woocommerce connector and not joined by hand. */
export function isImportedWooLink(link: ShoppingLinkBasis): boolean {
  return link.connector === 'woocommerce' && link.handLinked !== true
}

/** True when any of the order's links is an imported-WooCommerce link. */
export function hasImportedWooLink(links: ReadonlyArray<ShoppingLinkBasis> | null | undefined): boolean {
  return !!links?.some(isImportedWooLink)
}

/** The connectors of the links that were NOT joined by hand: what `invoiceNumberIsExternallySupplied` must be given. */
export function nonHandLinkedConnectors(links: ReadonlyArray<ShoppingLinkBasis> | null | undefined): string[] {
  return (links ?? []).filter((link) => link.handLinked !== true).map((link) => link.connector)
}
