/**
 * False while a sale across a border cannot be invoiced: only domestic baskets and exports delivered duty unpaid are checked out. The order carries
 * what such a sale needs; its invoice does not yet.
 */
export const CROSS_BORDER_INVOICING_READY: boolean = false
