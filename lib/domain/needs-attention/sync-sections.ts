/**
 * The sections of /sync that a "Needs attention" count lives in. No imports: client components use this.
 *
 * The same token is the element id and the `show` query parameter. The page reads the parameter to open
 * the right tab, filter the list and scroll to the element. Not a `#` hash: the server render cannot see
 * one, changing only the hash re-renders nothing, and phone push links refuse it.
 */
export const SYNC_SECTIONS = {
  failedAccounting: 'accounting-failed',
  receiptReviews: 'receipt-reviews',
  stockDiscrepancies: 'stock-discrepancies',
} as const

export type SyncSection = (typeof SYNC_SECTIONS)[keyof typeof SYNC_SECTIONS]

/** The active connector id per kind, or null when none is enabled. */
export type SyncConnectors = { accounting: string | null; wms: string | null }

export const SECTION_CONNECTOR_KIND: Record<SyncSection, keyof SyncConnectors> = {
  'accounting-failed': 'accounting',
  'receipt-reviews': 'wms',
  'stock-discrepancies': 'wms',
}

export function syncSectionHref(connectorId: string, section: SyncSection): string {
  return `/sync?connector=${encodeURIComponent(connectorId)}&show=${section}`
}

/** The section of the ACTIVE connector's panel, or the integrations page when there is none. */
export function activeSyncSectionHref(connectors: SyncConnectors | undefined, section: SyncSection): string {
  const id = connectors?.[SECTION_CONNECTOR_KIND[section]]
  return id ? syncSectionHref(id, section) : '/sync'
}
