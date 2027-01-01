/**
 * Whether a sale across a border is checked out: its invoice is treated as an imported order's is. While false, only domestic baskets and exports
 * delivered duty unpaid are (`checkoutSupport`). The type is wide so that the false case still compiles and is tested.
 */
export const CROSS_BORDER_INVOICING_READY: boolean = true
