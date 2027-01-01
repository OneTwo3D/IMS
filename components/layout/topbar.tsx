'use client'

import { useState, useEffect } from 'react'
import { useRouter, usePathname } from 'next/navigation'
import { Moon, Sun, LogOut, User, Settings, Bell, CheckCircle2, AlertTriangle, Info, XCircle, PanelLeft } from 'lucide-react'
import { signOut, useSession } from 'next-auth/react'
import { mayLeave } from '@/lib/navigation/leave-guard'
import { Button } from '@/components/ui/button'
import { Avatar, AvatarImage, AvatarFallback } from '@/components/ui/avatar'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { useTheme } from '@/components/providers/theme-provider'
import { useFormatDateTime } from '@/components/providers/timezone-provider'
import { usePageTitleOverride } from '@/lib/page-title'
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip'
import { GlobalSearch } from './global-search'
import { StatusPills } from './status-pills'
import type { ShellStatusSummary } from '@/lib/shell/status-summary'

interface TopbarProps {
  userName: string
  userEmail: string
  userPictureUrl?: string | null
  /** Shows or hides the sidebar (phone: opens the drawer). */
  onToggleSidebar?: () => void
  sidebarOpen: boolean
  /** id of the sidebar element the toggle controls (the drawer copy on a phone). */
  sidebarControlsId: string
  statusSummary: ShellStatusSummary
  showSearch: boolean
}

type Notification = {
  id: string
  type: string
  title: string
  message: string
  actionUrl: string | null
  read: boolean
  createdAt: string
}

const TYPE_ICON: Record<string, typeof Info> = {
  info: Info,
  success: CheckCircle2,
  warning: AlertTriangle,
  error: XCircle,
}
const TYPE_COLOR: Record<string, string> = {
  info: 'text-blue-500',
  success: 'text-green-500',
  warning: 'text-orange-500',
  error: 'text-destructive',
}

const SECTION_TITLES: Array<{ prefix: string; title: string }> = [
  { prefix: '/dashboard', title: 'One Two Inventory' },
  { prefix: '/inventory/new', title: 'New Product' },
  { prefix: '/inventory', title: 'Inventory' },
  { prefix: '/stock-control/transfers', title: 'Warehouse Transfers' },
  { prefix: '/stock-control/stock-adjustments', title: 'Stock Adjustments' },
  { prefix: '/stock-control/stock-counts', title: 'Stock Counts' },
  { prefix: '/stock-control/returns-in-transit', title: 'Returns in transit' },
  { prefix: '/stock-control', title: 'Stock Control' },
  { prefix: '/purchase-orders/suppliers', title: 'Suppliers' },
  { prefix: '/purchase-orders/supplier-returns', title: 'Supplier Returns' },
  { prefix: '/purchase-orders', title: 'Purchase Orders' },
  { prefix: '/sales/contacts', title: 'Customers' },
  { prefix: '/sales/store-credit-warnings', title: 'Store-credit warnings' },
  { prefix: '/sales/cart-quote', title: 'Cart test quote' },
  { prefix: '/sales/cart-comparison', title: 'Cart comparison' },
  { prefix: '/sales/returns', title: 'Returns (RMA)' },
  { prefix: '/sales', title: 'Sales Orders' },
  { prefix: '/manufacturing', title: 'Manufacturing' },
  { prefix: '/analytics/purchase-stats', title: 'Purchase Statistics' },
  { prefix: '/analytics/sales-stats', title: 'Sales Statistics' },
  { prefix: '/analytics/inventory-stats', title: 'Inventory Report' },
  { prefix: '/analytics/product-profitability', title: 'Product Profitability' },
  { prefix: '/analytics/ap-aging', title: 'AP Aging' },
  { prefix: '/analytics/ar-aging', title: 'AR Aging' },
  { prefix: '/analytics/backorder', title: 'Backorders' },
  { prefix: '/analytics/cogs', title: 'COGS Report' },
  { prefix: '/analytics/component-shortage', title: 'Component Shortages' },
  { prefix: '/analytics/currency-summary', title: 'Currency Summary' },
  { prefix: '/analytics/customers', title: 'Customer Mix' },
  { prefix: '/analytics/dead-stock', title: 'Dead Stock' },
  { prefix: '/analytics/slow-stock', title: 'Slow Stock' },
  { prefix: '/analytics/fulfillment', title: 'Fulfillment KPIs' },
  { prefix: '/analytics/fx-gain-loss', title: 'FX Gain/Loss' },
  { prefix: '/analytics/grir', title: 'GR/IR' },
  { prefix: '/analytics/inventory-aging', title: 'Inventory Aging' },
  { prefix: '/analytics/inventory-turnover', title: 'Inventory Turnover' },
  { prefix: '/analytics/inventory-valuation', title: 'Inventory Valuation' },
  { prefix: '/analytics/landed-cost', title: 'Landed Cost Analysis' },
  { prefix: '/analytics/lead-times', title: 'Lead Times' },
  { prefix: '/analytics/margin', title: 'Gross Margin' },
  { prefix: '/analytics/negative-stock', title: 'Negative Stock' },
  { prefix: '/analytics/open-pos', title: 'Open Purchase Orders' },
  { prefix: '/analytics/ppv', title: 'Purchase Price Variance' },
  { prefix: '/analytics/production-variance', title: 'Production Variance' },
  { prefix: '/analytics/reorder', title: 'Reorder Planning' },
  { prefix: '/analytics/returns', title: 'Returns' },
  { prefix: '/analytics/sales', title: 'Sales Analytics' },
  { prefix: '/analytics/spend', title: 'Spend' },
  { prefix: '/analytics/stock-adjustments', title: 'Stock Adjustments' },
  { prefix: '/analytics/stock-allocations', title: 'Stock Allocations' },
  { prefix: '/analytics/stock-counts', title: 'Stock Counts' },
  { prefix: '/analytics/stock-movements', title: 'Stock Movement Ledger' },
  { prefix: '/analytics/stock-on-hand', title: 'Stock on Hand' },
  { prefix: '/analytics/supplier-performance', title: 'Supplier Performance' },
  { prefix: '/analytics/throughput', title: 'Throughput' },
  { prefix: '/analytics/transfers', title: 'Stock Transfers' },
  { prefix: '/analytics/vat', title: 'VAT' },
  { prefix: '/analytics/wip', title: 'WIP' },
  { prefix: '/analytics', title: 'Analytics' },
  { prefix: '/sync', title: 'Integrations' },
  { prefix: '/settings/company', title: 'Company Settings' },
  { prefix: '/settings/inventory', title: 'Inventory Settings' },
  { prefix: '/settings/sales', title: 'Sales Settings' },
  { prefix: '/settings/custom-fields', title: 'Custom Fields' },
  { prefix: '/settings/purchasing', title: 'Purchasing Settings' },
  { prefix: '/settings/accounting', title: 'Accounting Settings' },
  { prefix: '/settings/system', title: 'System Settings' },
  { prefix: '/settings/users', title: 'User Management' },
  { prefix: '/settings/devices', title: 'Scanners' },
  { prefix: '/settings/backup', title: 'Backup & Restore' },
  { prefix: '/settings/erasure', title: 'Erasure records' },
  { prefix: '/settings', title: 'Settings' },
  { prefix: '/profile', title: 'Profile' },
  { prefix: '/activity', title: 'Activity Log' },
  { prefix: '/help', title: 'Help' },
  { prefix: '/onboarding', title: 'Setup Wizard' },
  { prefix: '/supplier/products', title: 'My Products' },
  { prefix: '/supplier/rfqs', title: 'Requests for Quotation' },
  { prefix: '/supplier/orders', title: 'Purchase Orders' },
  { prefix: '/supplier/help', title: 'Help' },
]

function sectionTitleFor(pathname: string): string {
  let best: { prefix: string; title: string } | null = null
  for (const entry of SECTION_TITLES) {
    if (pathname === entry.prefix || pathname.startsWith(entry.prefix + '/')) {
      if (!best || entry.prefix.length > best.prefix.length) best = entry
    }
  }
  return best?.title ?? ''
}

function timeAgo(dateStr: string) {
  const diff = Date.now() - new Date(dateStr).getTime()
  const mins = Math.floor(diff / 60000)
  if (mins < 1) return 'just now'
  if (mins < 60) return `${mins}m ago`
  const hrs = Math.floor(mins / 60)
  if (hrs < 24) return `${hrs}h ago`
  const days = Math.floor(hrs / 24)
  return `${days}d ago`
}

export function Topbar({ userName, userEmail, userPictureUrl, onToggleSidebar, sidebarOpen, sidebarControlsId, statusSummary, showSearch }: TopbarProps) {
  const { setTheme, resolvedTheme } = useTheme()
  const formatDateTime = useFormatDateTime()
  const router = useRouter()
  const pathname = usePathname()
  const titleOverride = usePageTitleOverride()
  const sectionTitle = titleOverride ?? sectionTitleFor(pathname)
  const { data: session } = useSession()
  const [notifications, setNotifications] = useState<Notification[]>([])
  const [unreadCount, setUnreadCount] = useState(0)
  const [selectedNotification, setSelectedNotification] = useState<Notification | null>(null)

  // Prefer client-side session pictureUrl (updates instantly after upload)
  const pictureUrl = (session?.user as { pictureUrl?: string | null } | undefined)?.pictureUrl ?? userPictureUrl

  // wms-connector-boundary-ok: pr-680-wms-connector-removal: joins first characters of the user's own name.
  const initials = userName
    .split(' ')
    .map((n) => n[0])
    .join('')
    .toUpperCase()
    .slice(0, 2)

  async function loadNotifications() {
    const res = await fetch('/api/notifications', { cache: 'no-store' })
    if (!res.ok) throw new Error('Failed to load notifications')
    const data = await res.json()
    setNotifications(data.notifications)
    setUnreadCount(data.unreadCount)
  }

  // Poll notifications every 30 seconds
  useEffect(() => {
    let cancelled = false
    async function poll() {
      try {
        const res = await fetch('/api/notifications', { cache: 'no-store' })
        if (!res.ok || cancelled) return
        const data = await res.json()
        if (cancelled) return
        setNotifications(data.notifications)
        setUnreadCount(data.unreadCount)
      } catch { /* ignore */ }
    }
    poll()
    const interval = setInterval(poll, 30000)
    return () => { cancelled = true; clearInterval(interval) }
  }, [])

  async function markAllRead() {
    try {
      const res = await fetch('/api/notifications', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ all: true }),
        cache: 'no-store',
      })
      if (!res.ok) return
      await loadNotifications()
    } catch { /* ignore */ }
  }

  async function handleNotificationClick(n: Notification) {
    if (!n.read) {
      try {
        const res = await fetch('/api/notifications', {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ ids: [n.id] }),
          cache: 'no-store',
        })
        if (!res.ok) return
        await loadNotifications()
        setSelectedNotification({ ...n, read: true })
        return
      } catch { /* ignore */ }
    }
    setSelectedNotification(n)
  }

  function openNotificationAction() {
    if (!selectedNotification?.actionUrl) return
    const actionUrl = selectedNotification.actionUrl
    setSelectedNotification(null)
    if (mayLeave()) router.push(actionUrl)
  }

  function handleSignOut() {
    const callbackUrl = typeof window === 'undefined' ? '/login' : `${window.location.origin}/login`
    void signOut({ callbackUrl })
  }

  return (
    <header className="flex flex-wrap items-center gap-x-4 gap-y-2 border-b bg-card px-3 py-2.5 sm:px-6 compact:relative compact:gap-x-2 compact:gap-y-1 compact:py-2">
      {onToggleSidebar && (
        <Tooltip>
          <TooltipTrigger
            render={
              <Button
                variant="ghost"
                size="icon"
                onClick={onToggleSidebar}
                aria-label={sidebarOpen ? 'Hide sidebar' : 'Show sidebar'}
                aria-expanded={sidebarOpen}
                aria-controls={sidebarControlsId}
                className="size-9"
              />
            }
          >
            <PanelLeft aria-hidden="true" className="size-5" />
          </TooltipTrigger>
          <TooltipContent side="bottom">{sidebarOpen ? 'Hide sidebar' : 'Show sidebar'}</TooltipContent>
        </Tooltip>
      )}
      <StatusPills initial={statusSummary} />
      {showSearch && <GlobalSearch />}
      <div className="flex-1 max-md:hidden compact:hidden" />
      {sectionTitle && (
        <h1 className="min-w-0 truncate text-lg font-bold max-2xl:order-50 max-2xl:basis-full max-2xl:text-xl compact:order-1 compact:flex-1 compact:basis-0 compact:text-base">{sectionTitle}</h1>
      )}
      <div className="ml-auto flex items-center gap-1 max-md:order-2 compact:order-4">
      <DropdownMenu>
        <DropdownMenuTrigger
          render={
            <Button variant="ghost" size="icon" aria-label={unreadCount > 0 ? `Notifications, ${unreadCount > 99 ? '99+' : unreadCount} unread` : 'Notifications'} className="relative size-9" />
          }
        >
          <Bell aria-hidden="true" className="size-5" />
          {unreadCount > 0 && (
            <span className="absolute -top-1 -right-1 flex h-5 min-w-5 items-center justify-center rounded-full bg-danger-solid px-1 text-xs font-bold text-danger-solid-fg">
              {unreadCount > 99 ? '99+' : unreadCount}
            </span>
          )}
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" className="w-[calc(100vw-2rem)] min-w-0 sm:w-80 p-0">
          <div className="rounded-lg border bg-popover text-popover-foreground shadow-lg">
            <div className="flex items-center justify-between px-3 py-2 border-b">
              <span className="text-sm font-medium">Notifications</span>
              {unreadCount > 0 && (
                <button
                  type="button"
                  className="text-xs text-primary hover:underline"
                    onClick={markAllRead}
                >
                  Mark all as read
                </button>
              )}
            </div>
            <div className="max-h-80 overflow-y-auto">
              {notifications.length === 0 ? (
                <p className="text-sm text-muted-foreground text-center py-6">No notifications</p>
              ) : (
                notifications.map((n) => {
                  const Icon = TYPE_ICON[n.type] || Info
                  const color = TYPE_COLOR[n.type] || 'text-muted-foreground'
                  return (
                    <DropdownMenuItem
                      key={n.id}
                      className={`flex items-start gap-2.5 px-3 py-2.5 ${!n.read ? 'bg-accent/40' : ''}`}
                      onClick={() => handleNotificationClick(n)}
                    >
                      <Icon className={`h-4 w-4 mt-0.5 shrink-0 ${color}`} />
                      <div className="min-w-0 flex-1">
                        <p className={`text-sm leading-tight ${!n.read ? 'font-medium' : ''}`}>{n.title}</p>
                        <p className="text-xs text-muted-foreground mt-0.5 line-clamp-2">{n.message}</p>
                        <p className="text-[10px] text-muted-foreground mt-1">{timeAgo(n.createdAt)}</p>
                      </div>
                      {!n.read && <span className="mt-1.5 h-2 w-2 shrink-0 rounded-full bg-primary" />}
                    </DropdownMenuItem>
                  )
                })
              )}
            </div>
          </div>
        </DropdownMenuContent>
      </DropdownMenu>

      <Dialog open={selectedNotification !== null} onOpenChange={(open) => { if (!open) setSelectedNotification(null) }}>
        <DialogContent className="max-w-lg sm:max-w-lg">
          <DialogHeader>
            <DialogTitle>{selectedNotification?.title ?? 'Notification'}</DialogTitle>
            <DialogDescription className="text-xs">
              {selectedNotification ? formatDateTime(selectedNotification.createdAt) : ''}
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-3">
            <p className="whitespace-pre-wrap text-sm leading-6 text-foreground">
              {selectedNotification?.message}
            </p>
          </div>
          <DialogFooter showCloseButton>
            {selectedNotification?.actionUrl && (
              <Button onClick={openNotificationAction}>
                Open related page
              </Button>
            )}
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Button
        variant="ghost"
        size="icon"
        onClick={() => setTheme(resolvedTheme === 'dark' ? 'light' : 'dark')}
        aria-label="Toggle theme"
      >
        <Sun className="h-4 w-4 rotate-0 scale-100 transition-all dark:-rotate-90 dark:scale-0" />
        <Moon className="absolute h-4 w-4 rotate-90 scale-0 transition-all dark:rotate-0 dark:scale-100" />
      </Button>

      <DropdownMenu>
        <DropdownMenuTrigger
          render={
            <button
              type="button"
              className="rounded-full focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              aria-label="User menu"
            />
          }
        >
          <Avatar className="h-8 w-8">
            {pictureUrl && <AvatarImage src={pictureUrl} alt={userName} />}
            <AvatarFallback aria-hidden="true" className="text-xs">{initials}</AvatarFallback>
          </Avatar>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" className="w-[calc(100vw-2rem)] min-w-0 sm:w-52 p-1">
            <div className="px-2 py-1.5">
              <p className="text-sm font-medium leading-none">{userName}</p>
              <p className="text-xs leading-none text-muted-foreground mt-1">{userEmail}</p>
            </div>
            <DropdownMenuSeparator />
            <DropdownMenuItem onClick={() => { if (mayLeave()) router.push('/profile') }}>
              <User className="mr-2 h-4 w-4" />
              Profile &amp; 2FA
            </DropdownMenuItem>
            <DropdownMenuItem onClick={() => { if (mayLeave()) router.push('/settings') }}>
              <Settings className="mr-2 h-4 w-4" />
              Settings
            </DropdownMenuItem>
            <DropdownMenuSeparator />
            <DropdownMenuItem variant="destructive" onClick={handleSignOut}>
              <LogOut className="mr-2 h-4 w-4" />
              Sign out
            </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
      </div>
    </header>
  )
}
