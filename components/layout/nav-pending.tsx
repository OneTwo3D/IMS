'use client'

import { useLinkStatus } from 'next/link'
import { Loader2 } from 'lucide-react'
import { cn } from '@/lib/utils'

/**
 * The clicked menu entry's own "on its way" mark; must be rendered inside a <Link>. It keeps its place when
 * idle (no layout shift) and is hidden from screen readers: NavigationProgress announces the loading once.
 */
export function NavPending() {
  const { pending } = useLinkStatus()
  return (
    <Loader2
      aria-hidden="true"
      data-pending={pending ? '' : undefined}
      className={cn('size-4 shrink-0', pending ? 'animate-spin opacity-100 motion-reduce:animate-none' : 'opacity-0')}
    />
  )
}
