'use client'

import { useEffect, useState } from 'react'
import { StatusPill } from '@/components/ui/status-badge'
import type { ShellStatusSummary } from '@/lib/shell/status-summary'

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

  const pills = [
    summary.needsAction && { tone: 'danger' as const, ...summary.needsAction, label: 'Needs action' },
    summary.warnings && { tone: 'warning' as const, ...summary.warnings, label: summary.warnings.count === 1 ? 'Warning' : 'Warnings' },
    summary.inProgress && { tone: 'info' as const, ...summary.inProgress, label: 'In progress' },
  ].filter((p): p is NonNullable<typeof p> => Boolean(p))
  if (pills.length === 0) return null

  return (
    <nav aria-label="Status summary">
      <ul className="m-0 flex list-none flex-wrap items-center gap-2 p-0 max-sm:gap-1.5">
        {pills.map((p) => (
          <li key={p.tone}>
            <StatusPill tone={p.tone} count={p.count} href={p.href} label={p.label} />
          </li>
        ))}
      </ul>
    </nav>
  )
}
