import type { ShortLineStatus } from '@/lib/domain/sales/allocation-shortage'

export const SHORT_TONE_CLASS: Record<ShortLineStatus['tone'], string> = {
  neutral: 'bg-slate-100 text-slate-800 dark:bg-slate-800 dark:text-slate-200',
  warning: 'bg-yellow-100 text-yellow-800 dark:bg-yellow-900 dark:text-yellow-200',
  danger: 'bg-red-100 text-red-800 dark:bg-red-900 dark:text-red-200',
}

/** A short line: how many units, the status word, and in words why. */
export function ShortLineBadge({ short, remaining, status }: { short: number; remaining: number; status: ShortLineStatus }) {
  return (
    <>
      <span className="text-xs text-muted-foreground">
        Short <span className={`font-mono font-medium ${status.tone === 'danger' ? 'text-destructive' : 'text-foreground'}`}>{short}</span> of {remaining}
      </span>
      <span className={`inline-flex items-center rounded-full px-2 py-0.5 text-xs font-medium ${SHORT_TONE_CLASS[status.tone]}`}>
        {status.label}
      </span>
      <span className="text-xs text-muted-foreground">{status.detail}</span>
    </>
  )
}
