/**
 * The invoicing state vocabulary, import-free so a client component (the sales order list filter, the order page badge) can use it
 * without pulling the derivation, which reads the database. The derivation lives in invoicing-state.ts.
 */
export const INVOICING_STATES = ['NOT_INVOICED', 'PARTIALLY_INVOICED', 'FULLY_INVOICED'] as const
export type InvoicingState = (typeof INVOICING_STATES)[number]

export const INVOICING_STATE_LABELS: Record<InvoicingState, string> = {
  NOT_INVOICED: 'Not invoiced',
  PARTIALLY_INVOICED: 'Partially invoiced',
  FULLY_INVOICED: 'Fully invoiced',
}
