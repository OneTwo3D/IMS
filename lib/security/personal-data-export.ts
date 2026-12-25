/**
 * WHICH DOWNLOADS CARRY CUSTOMER PERSONAL DATA. One list, read by the export routes (which gate and record them) and by the buttons
 * (which hide themselves and handle the sign-in prompt), so the two cannot drift apart. That covers WHO may take each one too.
 * No server imports: client code uses it too.
 *
 * A new `/api/export` report with customer names, addresses or contact details belongs here.
 */

import { hasPermission, type Permission } from '@/lib/permissions'

type Params = Pick<URLSearchParams, 'get'>

const EXPORTS: Readonly<Record<string, (params: Params) => string | null>> = {
  '/api/export/contacts': (params) => (params.get('template') ? null : 'contacts'),
  '/api/export/sales': (params) => (params.get('template') ? null : 'sales-orders'),
  '/api/export/analytics': (params) => {
    const type = params.get('type') ?? 'products'
    return ['shipments', 'details', 'invoices', 'aging'].includes(type) ? `sales-stats-${type}` : null
  },
  '/api/export/sales-analytics': (params) => {
    const report = params.get('report') ?? 'sales'
    if (report === 'customers' || report === 'returns') return `sales-analytics-${report}`
    return report === 'sales' && params.get('groupBy') === 'customer' ? 'sales-analytics-by-customer' : null
  },
  '/api/export/inventory-costing': (params) =>
    params.get('report') === 'cogs' && params.get('groupBy') === 'customer' ? 'cogs-by-customer' : null,
  '/api/export/finance-analytics': (params) => {
    const report = params.get('report')
    return report === 'ar-aging' || report === 'fx-gain-loss' ? `finance-${report}` : null
  },
}

/** The name of the personal-data export `href` asks for, or null when it carries no customer personal data. */
export function personalDataExportName(href: string): string | null {
  const url = new URL(href, 'http://local.invalid')
  return EXPORTS[url.pathname]?.(url.searchParams) ?? null
}

/** The accounting reports FINANCE works from. Every other personal-data export is for ADMIN and MANAGER only. */
const FINANCE_EXPORTS: ReadonlySet<string> = new Set(['sales-stats-invoices', 'sales-stats-aging', 'finance-ar-aging', 'finance-fx-gain-loss'])

/** The permission the named export needs. */
export function personalDataExportPermission(name: string): Permission {
  return FINANCE_EXPORTS.has(name) ? 'export.personal_data.finance' : 'export.personal_data'
}

/** Whether `role` may download the named export (the route's own access check applies as well). */
export function mayDownloadPersonalDataExport(role: string | null, name: string): boolean {
  return role !== null && hasPermission(role, personalDataExportPermission(name))
}
