/**
 * Where each screen's help link goes. One list, so that a test can check every link against the help documents.
 * `doc` is a file name in help-docs/ without `.md`, `anchor` a heading in it, and `topic` the name in "Help: ...".
 * A connector's own screens keep their targets beside the connector (see the boundary check).
 * Browser-safe: its one runtime import is the (browser-safe) list of exception inbox sections.
 */
import { exceptionSection, type ExceptionSectionId } from '@/lib/domain/sync/exception-sections'

export type HelpTarget = { doc: string; anchor?: string; topic: string }

const to = (doc: string, anchor: string | undefined, topic: string): HelpTarget => ({ doc, anchor, topic })

export const HELP_TOPICS = {
  companyDetails: to('settings', 'company-details', 'Company details'),
  companyBranding: to('settings', 'branding', 'Branding'),
  companyNumbering: to('settings', 'document-numbering', 'Document numbering'),
  companyEmail: to('settings', 'email--smtp', 'Email settings'),
  companyDocuments: to('settings', 'document-templates', 'Document templates'),
  inventorySettings: to('settings', 'inventory-settings', 'Inventory settings'),
  salesSettings: to('settings', 'sales-settings', 'Sales settings'),
  purchasingSettings: to('settings', 'purchasing-settings', 'Purchasing settings'),
  accountingSettings: to('settings', 'accounting-settings', 'Accounting settings'),
  backup: to('settings', 'backup--restore', 'Backup and restore'),
  systemSettings: to('settings', 'system-settings', 'System settings'),
  scheduler: to('settings', 'cron-jobs', 'Scheduled jobs'),
  users: to('user-management', 'user-administration-settings--users', 'Users'),
  scanners: to('settings', 'scanners-settings--scanners', 'Scanners'),
  customFields: to('settings', 'custom-fields', 'Custom fields'),
  erasure: to('erasure', undefined, 'Personal-data erasure'),
  integrations: to('troubleshooting', 'integrations', 'Integrations'),
  woocommerce: to('woocommerce', undefined, 'WooCommerce'),
  xero: to('xero-sync', undefined, 'Xero'),
  paymentMatching: to('xero-sync', 'payment-matching-sync--payment-matching', 'Payment matching'),
  eventTimeline: to('troubleshooting', 'event-timeline', 'Event timeline'),
  exceptionInbox: to('troubleshooting', 'sync-exceptions-the-exception-inbox', 'Sync exceptions'),
} satisfies Record<string, HelpTarget>

type SectionTarget = Omit<HelpTarget, 'topic'>
const INBOX: SectionTarget = { doc: 'troubleshooting', anchor: 'sync-exceptions-the-exception-inbox' }
const at = (doc: string, anchor: string): SectionTarget => ({ doc, anchor })
const WAREHOUSE_PROBLEMS = at('warehouse', 'when-something-goes-wrong')
const REFUSED_POSTINGS = at('xero-sync', 'refused-postings-appear-in-the-exception-inbox-as-outstanding-work')

/** One entry for every section of the exception inbox: a new section fails the type check until it has one. */
export const EXCEPTION_SECTION_HELP: Record<ExceptionSectionId, SectionTarget> = {
  'nightly-check': at('settings', 'invariant-check-and-other-alerts'),
  'refund-delete-tasks': at('sales', 'deleting-a-refund-recorded-in-error'),
  'shop-refund-tasks': at('sales', 'a-refund-you-record-in-ims-on-a-woocommerce-order-refund-in-woocommerce'),
  // wms-connector-boundary-ok: 2027-01-02: a real heading anchor in help-docs/warehouse.md, which a test checks
  'wms-operator-tasks': at('warehouse', 'raise-a-warehouse-query-a-query-in-mintsoft'),
  'scanned-return-tasks': at('stock-control', 'returns-on-the-handheld-scanner'),
  'refused-actions': INBOX,
  'wc-deleted-order-holds': at('woocommerce', 'stock-sync-ims-to-wc'),
  'wc-order-divergences': at('woocommerce', 'reporting-orders-edited-in-woocommerce-flag-default-off'),
  'gift-card-lines': at('xero-sync', 'eu-vat-regime-how-an-order-is-classified-and-the-stamp-decision-only'),
  maintenance: WAREHOUSE_PROBLEMS,
  'wms-push-blocked': WAREHOUSE_PROBLEMS,
  'outbox-failures': at('troubleshooting', 'sync-failures-and-the-exception-inbox'),
  'held-unknown-asn': WAREHOUSE_PROBLEMS,
  'inbound-events': INBOX,
  'refund-parks': at('woocommerce', 'parked-refunds-and-a-refund-parked-against-the-wrong-order'),
  'open-fee-repayments': at('xero-sync', 'storefront-refunds-the-eas-and-store-credit-plugins-changed-switch-off-by-default'),
  'credit-note-duplicate-holds': at('xero-sync', 'settling-a-credit-note-allocate-it-or-refund-it-switch-off-by-default'),
  'dispatch-dead-letters': WAREHOUSE_PROBLEMS,
  'connector-failures': at('warehouse', 'when-the-warehouse-connection-fails-for-everything-at-once'),
  'unreadable-records': WAREHOUSE_PROBLEMS,
  'reconcile-drift': WAREHOUSE_PROBLEMS,
  'total-mismatches': WAREHOUSE_PROBLEMS,
  'follow-ups': at('xero-sync', 'back-reference-repair'),
  'hand-post-claims': REFUSED_POSTINGS,
  'posting-refusals': REFUSED_POSTINGS,
  'resolved-refusals': REFUSED_POSTINGS,
  'product-conflicts': at('woocommerce', 'what-the-connector-will-not-change'),
  'wc-order-edits': at('woocommerce', 'woocommerce-status-changes-cancellations-and-edits-after-import'),
  'hand-linked': at('woocommerce', 'initial-import'),
  'completion-refusals': at('woocommerce', 'status-mapping'),
  'double-postage': at('warehouse', 'possible-double-postage-on-merged-orders'),
  'blocked-imports': at('woocommerce', 'initial-import'),
}

export function helpHref({ doc, anchor }: { doc: string; anchor?: string }): string {
  return `/help/${doc}${anchor ? `#${anchor}` : ''}`
}

export function sectionHelp(id: ExceptionSectionId): HelpTarget {
  return { ...EXCEPTION_SECTION_HELP[id], topic: exceptionSection(id).title }
}
