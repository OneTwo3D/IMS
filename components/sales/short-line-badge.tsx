import type { ShortLineStatus } from '@/lib/domain/sales/allocation-shortage'
import { TONE_CLASSES } from '@/lib/ui/status'

export const SHORT_TONE_CLASS: Record<ShortLineStatus['tone'], string> = {
  neutral: TONE_CLASSES.neutral.soft,
  warning: TONE_CLASSES.warning.soft,
  danger: TONE_CLASSES.danger.soft,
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
