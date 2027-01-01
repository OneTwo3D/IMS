'use client'

import Link from 'next/link'
import { usePathname } from 'next/navigation'
import { cn } from '@/lib/utils'
import type { LucideIcon } from 'lucide-react'
import { isNavItemActive } from './nav-active'
import { NavPending } from './nav-pending'

interface NavItemProps {
  href: string
  label: string
  icon: LucideIcon
  badge?: number
  /** Other paths that belong to this item (e.g. a page reached from it) and so also highlight it. */
  alsoActiveFor?: readonly string[]
  onNavigate?: () => void
}

export function NavItem({ href, label, icon: Icon, badge, alsoActiveFor, onNavigate }: NavItemProps) {
  const pathname = usePathname()
  const isActive = isNavItemActive(pathname, href, alsoActiveFor)

  // Active = tinted background, bold primary-tint text and a 4 px bar on the left (colour is not the only cue).
  const linkClass = cn(
    'relative flex min-h-10 items-center gap-3 rounded-lg px-3 py-2 text-base font-semibold transition-colors has-[[data-pending]]:bg-muted',
    isActive
      ? 'bg-sidebar-accent text-sidebar-accent-foreground before:absolute before:inset-y-1.5 before:left-0 before:w-1 before:rounded-full before:bg-sidebar-primary'
      : 'text-sidebar-foreground hover:bg-muted',
  )

  return (
    <Link href={href} className={linkClass} onClick={onNavigate} aria-current={isActive ? 'page' : undefined}>
      <Icon aria-hidden="true" className="size-5 shrink-0" />
      <span className="truncate">{label}</span>
      <span className="ml-auto flex items-center gap-2">
        <NavPending />
        {badge != null && badge > 0 && (
          <span className="flex h-6 min-w-6 items-center justify-center rounded-full bg-danger-soft px-1.5 text-sm font-bold text-danger-ink ring-1 ring-inset ring-current">
            {badge > 99 ? '99+' : badge}
          </span>
        )}
      </span>
    </Link>
  )
}
