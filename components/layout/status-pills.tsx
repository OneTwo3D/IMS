'use client'

import { useEffect, useRef, useState, useTransition, type MouseEvent } from 'react'
import { usePathname, useRouter } from 'next/navigation'
import { StatusPill } from '@/components/ui/status-badge'
import type { ShellStatusSummary } from '@/lib/shell/status-summary'
import { isSamePageDashboardClick } from '@/lib/shell/same-page-dashboard-click'

const POLL_MS = 60_000

/** "N Needs action / N Warnings / N In progress": colour + icon + number + word, each linking to the filtered list. */
export function StatusPills({ initial }: { initial: ShellStatusSummary }) {
  const [summary, setSummary] = useState(initial)

  useEffect(() => {
    let cancelled = false
    async function poll() {
      try {
        const res = await fetch('/api/shell/status', { cache: 'no-store' })
        if (!res.ok || cancelled) return
        const data = (await res.json()) as ShellStatusSummary
        if (!cancelled) setSummary(data)
      } catch {
        /* keep the last known counts */
      }
    }
    const timer = setInterval(poll, POLL_MS)
    return () => {
      cancelled = true
      clearInterval(timer)
    }
  }, [])

  // The pill polls but the dashboard page does not: clicked on the dashboard, the card it points at may be stale or missing, so
  // re-render the page first and scroll to the card once it has arrived.
  const pathname = usePathname()
  const router = useRouter()
  const [isRefreshing, startRefresh] = useTransition()
  const scrollWanted = useRef(false)
  useEffect(() => {
    if (isRefreshing || !scrollWanted.current) return
    scrollWanted.current = false
    document.getElementById('needs-attention')?.scrollIntoView()
  }, [isRefreshing])
  function refreshInPlace(event: MouseEvent<HTMLAnchorElement>, href: string) {
    if (!isSamePageDashboardClick(event, pathname, href)) return
    event.preventDefault()
    scrollWanted.current = true
    startRefresh(() => router.refresh())
  }

  const pills = [
    summary.needsAction && { tone: 'danger' as const, ...summary.needsAction, label: 'Needs action' },
    summary.warnings && { tone: 'warning' as const, ...summary.warnings, label: summary.warnings.count === 1 ? 'Warning' : 'Warnings' },
    summary.inProgress && { tone: 'info' as const, ...summary.inProgress, label: 'In progress' },
  ].filter((p): p is NonNullable<typeof p> => Boolean(p))
  if (pills.length === 0) return null

  // Small screens: count and icon only; on a narrow one the pills take the second row of the top bar.
  return (
    <nav aria-label="Status summary" className="compact:order-2 compact:max-[35rem]:order-5 compact:max-[35rem]:basis-full">
      <ul className="m-0 flex list-none flex-wrap items-center gap-2 p-0 max-sm:gap-1.5 compact:gap-1.5 compact:[&_a>span]:sr-only">
        {pills.map((p) => (
          <li key={p.tone}>
            <StatusPill tone={p.tone} count={p.count} href={p.href} label={p.label} onClick={(event) => refreshInPlace(event, p.href)} />
          </li>
        ))}
      </ul>
    </nav>
  )
}
