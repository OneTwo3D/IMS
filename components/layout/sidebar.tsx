'use client'

import Link from 'next/link'
import {
  LayoutDashboard,
  Package,
  Warehouse,
  ShoppingCart,
  TrendingUp,
  Factory,
  RefreshCw,
  BarChart3,
  Settings,
  ActivitySquare,
  HelpCircle,
} from 'lucide-react'
import { NavItem } from './nav-item'
import { INVENTORY_ALSO_ACTIVE_FOR } from './nav-active'
import { NavGroup } from './nav-group'
import { purchasesChildren, salesChildren, settingsChildren as getSettingsChildren, stockControlChildren } from './nav-model'
import { hasPermission, type Permission } from '@/lib/permissions'
import { getSidebarAnalyticsChildren } from '@/lib/sidebar/analytics-access'
import type { SupplierPortalBranding } from '@/lib/domain/purchasing/supplier-portal-branding'

// Supplier-specific navigation
const SUPPLIER_NAV = [
  { href: '/supplier/rfqs',     label: 'RFQs',         icon: ShoppingCart },
  { href: '/supplier/orders',   label: 'Purchase Orders', icon: Package },
  { href: '/supplier/products', label: 'My Products',   icon: Package },
]

type SidebarProps = {
  companyName?: string
  logoUrl?: string | null
  userRole?: string
  shoppingIntegrationEnabled: boolean
  accountingIntegrationEnabled: boolean
  wmsIntegrationEnabled: boolean
  returnCasesEnabled?: boolean
  supplierPortal?: SupplierPortalBranding
  onNavigate?: () => void
  /** The desktop copy keeps `app-sidebar`; the phone drawer copy passes its own id so ids stay unique. */
  id?: string
}

export function Sidebar({
  companyName,
  logoUrl,
  userRole = 'ADMIN',
  shoppingIntegrationEnabled,
  accountingIntegrationEnabled,
  wmsIntegrationEnabled,
  returnCasesEnabled = false,
  supplierPortal,
  onNavigate,
  id = 'app-sidebar',
}: SidebarProps) {
  const can = (p: Permission) => hasPermission(userRole, p)
  const isSupplier = userRole === 'SUPPLIER'
  const settingsChildren = getSettingsChildren(accountingIntegrationEnabled)
  const showIntegrations = shoppingIntegrationEnabled || accountingIntegrationEnabled || wmsIntegrationEnabled
  const analyticsChildren = getSidebarAnalyticsChildren(userRole)
  const showAnalyticsGroup = analyticsChildren.length > 0
  const stockControl = stockControlChildren(userRole)

  // Supplier gets a completely different navigation
  if (isSupplier) {
    return (
      <SidebarFrame id={id} homeHref="/supplier/rfqs" logoUrl={logoUrl} companyName={companyName}>
        {SUPPLIER_NAV.map((item) => (
          <NavItem key={item.href} {...item} onNavigate={onNavigate} />
        ))}
        <NavItem href="/supplier/help" label="Help" icon={HelpCircle} onNavigate={onNavigate} />
        {supplierPortal && (
          <div className="mt-3 space-y-1 border-t px-2.5 pt-3 text-sm break-words">
            <p className="font-semibold">Supplier portal{companyName ? ` for ${companyName}` : ''}</p>
            {supplierPortal.supplierName && <p className="text-muted-foreground">Signed in for {supplierPortal.supplierName}</p>}
            {supplierPortal.contactEmail && (
              <a href={`mailto:${supplierPortal.contactEmail}`} className="inline-block text-primary underline underline-offset-2">
                Contact {companyName || 'the buyer'}
              </a>
            )}
          </div>
        )}
      </SidebarFrame>
    )
  }

  return (
    <SidebarFrame id={id} homeHref="/dashboard" logoUrl={logoUrl} companyName={companyName}>
      {can('dashboard') && <NavItem href="/dashboard" label="Dashboard" icon={LayoutDashboard} onNavigate={onNavigate} />}
      {can('inventory') && <NavItem href="/inventory" label="Inventory" icon={Package} alsoActiveFor={INVENTORY_ALSO_ACTIVE_FOR} onNavigate={onNavigate} />}
      {stockControl.length > 0 && <NavGroup label="Stock Control" icon={Warehouse} items={stockControl} onNavigate={onNavigate} />}
      {can('purchasing') && (
        <NavGroup label="Purchases" icon={ShoppingCart} items={purchasesChildren(userRole)} onNavigate={onNavigate} />
      )}
      {can('sales') && (
        <NavGroup label="Sales" icon={TrendingUp} items={salesChildren(userRole, returnCasesEnabled)} onNavigate={onNavigate} />
      )}
      {/* Show Analytics whenever at least one scoped analytics/report link is visible. */}
      {showAnalyticsGroup && (
        <NavGroup label="Analytics" icon={BarChart3} items={analyticsChildren} onNavigate={onNavigate} />
      )}
      {can('manufacturing') && <NavItem href="/manufacturing" label="Manufacturing" icon={Factory} onNavigate={onNavigate} />}
      {can('sync') && showIntegrations && <NavItem href="/sync" label="Integrations" icon={RefreshCw} onNavigate={onNavigate} />}
      {can('activity_log') && <NavItem href="/activity" label="Activity" icon={ActivitySquare} onNavigate={onNavigate} />}
      <NavItem href="/help" label="Help" icon={HelpCircle} onNavigate={onNavigate} />
      {can('settings') && (
        <NavGroup label="Settings" icon={Settings} items={settingsChildren} onNavigate={onNavigate} />
      )}
    </SidebarFrame>
  )
}

/** The sidebar chrome: brand and the labelled main navigation. The show/hide toggle lives in the top bar. */
function SidebarFrame({ id, homeHref, logoUrl, companyName, children }: { id: string; homeHref: string; logoUrl?: string | null; companyName?: string; children: React.ReactNode }) {
  return (
    <aside id={id} aria-label="Sidebar" className="flex h-full w-64 shrink-0 flex-col gap-4 overflow-y-auto border-r bg-sidebar p-3">
      <Link href={homeHref} className="flex min-h-12 items-center gap-3 rounded-lg px-1.5 font-extrabold">
        {logoUrl ? (
          // eslint-disable-next-line @next/next/no-img-element
          <img src={logoUrl} alt="" className="h-10 w-10 shrink-0 rounded-xl object-contain" />
        ) : (
          <span aria-hidden="true" className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-primary text-base font-extrabold text-primary-foreground">12</span>
        )}
        <span className="text-lg leading-tight">{companyName || 'One Two Inventory'}</span>
      </Link>
      <nav aria-label="Main" className="flex flex-col gap-1">
        {children}
      </nav>
    </aside>
  )
}
