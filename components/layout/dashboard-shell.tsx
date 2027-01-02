'use client'

import { useCallback, useEffect, useMemo, useState, useSyncExternalStore } from 'react'
import { Sidebar } from './sidebar'
import { Topbar } from './topbar'
import { quickEntries } from './nav-model'
import { NavigationProgress } from './navigation-progress'
import { Sheet, SheetContent, SheetHeader, SheetTitle } from '@/components/ui/sheet'
import { PageTitleProvider } from '@/lib/page-title'
import { NARROW_QUERY, SIDEBAR_STORAGE_KEY as STORAGE_KEY, sidebarStartsCollapsed } from '@/lib/ui/sidebar-default'
import type { ShellStatusSummary } from '@/lib/shell/status-summary'
import type { SupplierPortalBranding } from '@/lib/domain/purchasing/supplier-portal-branding'

interface DashboardShellProps {
  companyName?: string
  logoUrl?: string | null
  userRole?: string
  userName: string
  userEmail: string
  userPictureUrl?: string | null
  shoppingIntegrationEnabled: boolean
  accountingIntegrationEnabled: boolean
  wmsIntegrationEnabled: boolean
  returnCasesEnabled?: boolean
  statusSummary: ShellStatusSummary
  /** Set for a supplier session only. */
  supplierPortal?: SupplierPortalBranding
  children: React.ReactNode
}

const PHONE_QUERY = '(max-width: 767px)'

// The collapsed state lives on <html data-sidebar="collapsed"> so a blocking script in the root layout can apply it
// before first paint (no flash). This tiny store lets React read and write that attribute.
const listeners = new Set<() => void>()
function subscribeCollapsed(cb: () => void) {
  listeners.add(cb)
  return () => void listeners.delete(cb)
}
const readCollapsed = () => document.documentElement.getAttribute('data-sidebar') === 'collapsed'
function applyCollapsed(collapsed: boolean) {
  if (collapsed) document.documentElement.setAttribute('data-sidebar', 'collapsed')
  else document.documentElement.removeAttribute('data-sidebar')
  listeners.forEach((cb) => cb())
}
// A choice made in this page, kept even when storage is unavailable, so a change of width never overrides it.
let chosen: string | null = null
function storedChoice(): string | null {
  try {
    return localStorage.getItem(STORAGE_KEY) ?? chosen
  } catch {
    return chosen
  }
}
/** The toggle: an explicit choice, which is stored. The width default (sidebarStartsCollapsed) is never stored. */
function writeCollapsed(collapsed: boolean) {
  chosen = collapsed ? 'collapsed' : 'expanded'
  try {
    localStorage.setItem(STORAGE_KEY, collapsed ? 'collapsed' : 'expanded')
  } catch {
    /* private mode: the choice just does not persist */
  }
  applyCollapsed(collapsed)
}

function subscribePhone(cb: () => void) {
  const mq = window.matchMedia(PHONE_QUERY)
  mq.addEventListener('change', cb)
  return () => mq.removeEventListener('change', cb)
}

export function DashboardShell({
  companyName, logoUrl, userRole, userName, userEmail, userPictureUrl,
  shoppingIntegrationEnabled, accountingIntegrationEnabled, wmsIntegrationEnabled, returnCasesEnabled, statusSummary, supplierPortal, children,
}: DashboardShellProps) {
  const [drawerOpen, setDrawerOpen] = useState(false)
  const collapsed = useSyncExternalStore(subscribeCollapsed, readCollapsed, () => false)
  const isPhone = useSyncExternalStore(subscribePhone, () => window.matchMedia(PHONE_QUERY).matches, () => false)
  const isSupplier = userRole === 'SUPPLIER'

  // A page whose hydration fails makes React rebuild <html> from scratch, which drops the attribute the before-paint
  // script set. Re-apply the stored choice (or the width default) once mounted, and follow the width while no choice is made.
  useEffect(() => {
    const narrow = window.matchMedia(NARROW_QUERY)
    const apply = () => applyCollapsed(sidebarStartsCollapsed(storedChoice(), narrow.matches))
    apply()
    narrow.addEventListener('change', apply)
    return () => narrow.removeEventListener('change', apply)
  }, [])

  // One toggle: on a phone it opens the off-canvas drawer, elsewhere it hides or shows the sidebar completely.
  const toggle = useCallback(() => {
    if (isPhone) setDrawerOpen((o) => !o)
    else writeCollapsed(!readCollapsed())
  }, [isPhone])
  const sidebarOpen = isPhone ? drawerOpen : !collapsed

  const searchEntries = useMemo(
    () => (isSupplier ? null : quickEntries(userRole ?? '', {
      shoppingIntegrationEnabled, accountingIntegrationEnabled, wmsIntegrationEnabled, returnCasesEnabled: returnCasesEnabled ?? false,
    })),
    [isSupplier, userRole, shoppingIntegrationEnabled, accountingIntegrationEnabled, wmsIntegrationEnabled, returnCasesEnabled],
  )

  const sidebarProps = {
    companyName, logoUrl, userRole, shoppingIntegrationEnabled, accountingIntegrationEnabled, wmsIntegrationEnabled, returnCasesEnabled, supplierPortal,
  }

  return (
    <PageTitleProvider>
      <a
        href="#main-content"
        className="sr-only focus:not-sr-only focus:fixed focus:left-2 focus:top-2 focus:z-[100] focus:rounded-md focus:bg-primary focus:px-4 focus:py-2 focus:font-semibold focus:text-primary-foreground"
      >
        Skip to content
      </a>
      <NavigationProgress />
      {/* `relative` makes the shell the containing block for absolutely positioned descendants (sr-only inputs and
          labels, skip links). Without it they are placed against the initial containing block at their static
          position inside <main>'s scrolled content, which stretches the *document* past the viewport so the whole
          shell scrolls away. overflow-hidden then clips anything that still escapes. */}
      <div className="relative flex h-screen overflow-hidden">
        {/* Desktop sidebar. Hidden completely (display:none, so no rail and not focusable) when toggled off:
            the html[data-sidebar=collapsed] rule is in app/globals.css. */}
        <div className="app-sidebar-slot hidden md:flex">
          <Sidebar {...sidebarProps} />
        </div>

        <Sheet open={drawerOpen && isPhone} onOpenChange={setDrawerOpen}>
          <SheetContent side="left" className="w-72 max-w-[86vw] p-0 md:hidden">
            <SheetHeader className="sr-only">
              <SheetTitle>Navigation</SheetTitle>
            </SheetHeader>
            <div className="h-full">
              <Sidebar {...sidebarProps} id="app-sidebar-drawer" onNavigate={() => setDrawerOpen(false)} />
            </div>
          </SheetContent>
        </Sheet>

        <div className="flex min-w-0 flex-1 flex-col overflow-hidden">
          <Topbar
            userName={userName}
            userEmail={userEmail}
            userPictureUrl={userPictureUrl}
            onToggleSidebar={toggle}
            sidebarOpen={sidebarOpen}
            sidebarControlsId={isPhone ? 'app-sidebar-drawer' : 'app-sidebar'}
            statusSummary={statusSummary}
            searchEntries={searchEntries}
          />
          <main id="main-content" tabIndex={-1} className="relative flex-1 overflow-auto p-3 sm:p-4 md:p-6">
            {children}
          </main>
        </div>
      </div>
    </PageTitleProvider>
  )
}
