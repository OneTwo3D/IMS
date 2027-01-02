import Link from 'next/link'
import { CircleHelp } from 'lucide-react'
import { helpHref, type HelpTarget } from '@/lib/help/help-topics'
import { cn } from '@/lib/utils'

/** The link from a screen to its help page. A new tab, so that nothing typed on the screen is lost. */
export function HelpLink({ target, className }: { target: HelpTarget; className?: string }) {
  const name = `Help: ${target.topic} (opens in a new tab)`
  return (
    <Link
      href={helpHref(target)}
      target="_blank"
      rel="noopener"
      prefetch={false}
      aria-label={name}
      title={name}
      className={cn('inline-flex h-8 min-w-8 items-center gap-1 rounded-md px-2 text-sm font-normal text-muted-foreground hover:bg-muted hover:text-foreground', className)}
    >
      <CircleHelp className="h-4 w-4" aria-hidden="true" />
      Help
    </Link>
  )
}
