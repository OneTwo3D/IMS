import Link from 'next/link'
import { ArrowRight } from 'lucide-react'
import { Card } from '@/components/ui/card'
import { ToneBadge } from '@/components/ui/status-badge'
import type { NeedsAttentionView } from '@/lib/domain/needs-attention/categories'
import type { WorkRow } from '@/lib/domain/needs-attention/work-items'
import type { Tone } from '@/lib/ui/status'

/** The severity in words, so it never rests on colour. */
const SEVERITY_WORD: Partial<Record<Tone, string>> = { danger: 'Urgent', warning: 'Check', info: 'To do' }

type Row = { key: string; label: string; detail: string; href: string; count: number; tone: Tone }

function Rows({ rows }: { rows: Row[] }) {
  return (
    <ul className="mt-2 grid gap-2 sm:grid-cols-2 lg:grid-cols-3">
      {rows.map((row) => (
        <li key={row.key}>
          <Link
            href={row.href}
            className="flex h-full min-h-11 items-center justify-between gap-2 rounded-md border bg-background px-3 py-2 text-sm hover:bg-muted"
            title={row.detail}
            data-testid={`needs-attention-${row.key}`}
          >
            <span className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
              <ToneBadge tone={row.tone} className="text-xs leading-5">{SEVERITY_WORD[row.tone]}</ToneBadge>
              <span>{row.label}</span>
            </span>
            <span className="flex shrink-0 items-center gap-1 font-semibold tabular-nums">
              {row.count}
              <ArrowRight aria-hidden="true" className="h-3 w-3" />
            </span>
          </Link>
        </li>
      ))}
    </ul>
  )
}

/**
 * Dashboard "Needs attention": failures the viewer's role may act on (with their total, the number in the header's Needs action pill),
 * then the work queues the role can open. `view` or `work` is null when that read failed: the card then says so rather than claiming
 * that there is nothing to do.
 */
export function NeedsAttentionCard({ view, work }: { view: NeedsAttentionView | null; work: WorkRow[] | null }) {
  // Urgent first (the sort is stable, so the category order holds within a severity).
  const problems: Row[] = [...(view?.rows ?? [])].sort((a, b) => Number(b.tone === 'danger') - Number(a.tone === 'danger'))
  const queues: Row[] = (work ?? []).map((row) => ({ ...row, tone: 'info' }))
  const failed = view === null || work === null
  return (
    <Card id="needs-attention" className="scroll-mt-4 p-3 sm:p-4" data-testid="needs-attention-card">
      <h2 className="text-sm font-semibold">Needs attention</h2>
      {failed && <p role="status" className="mt-2 text-sm text-warning-ink">Some counts could not be loaded. Reload the page to try again.</p>}
      {!failed && problems.length === 0 && queues.length === 0 && <p className="mt-1 text-sm text-muted-foreground">Nothing needs attention</p>}
      {view && problems.length > 0 && (
        <>
          <h3 className="mt-2 text-xs font-medium text-muted-foreground">
            Problems <span data-testid="needs-attention-total">({view.total} in total)</span>
          </h3>
          <Rows rows={problems} />
        </>
      )}
      {queues.length > 0 && (
        <>
          <h3 className="mt-3 text-xs font-medium text-muted-foreground">Work waiting</h3>
          <Rows rows={queues} />
        </>
      )}
    </Card>
  )
}
