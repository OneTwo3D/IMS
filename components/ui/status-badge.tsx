import type { ComponentProps } from 'react'
import Link from 'next/link'
import type { LucideIcon } from 'lucide-react'
import { cn } from '@/lib/utils'
import { statusSpec, TONE_CLASSES, TONE_META, type AnyTone, type StatusDomain, type Tone } from '@/lib/ui/status'

const BASE =
  'inline-flex w-fit shrink-0 items-center gap-1 whitespace-nowrap rounded-full px-2.5 py-0.5 text-sm font-semibold leading-6 [&>svg]:size-3.5 [&>svg]:shrink-0'
const SMALL = 'px-2 text-xs leading-5'

/**
 * A domain status as colour + icon + word, from the central map (lib/ui/status.ts).
 * `label` overrides the word only (e.g. a longer phrase on a detail header); the colour and icon stay the map's.
 */
export function StatusBadge({
  domain, status, label, size = 'md', className,
}: { domain: StatusDomain; status: string; label?: string; size?: 'sm' | 'md'; className?: string }) {
  const spec = statusSpec(domain, status)
  const Icon = spec.icon
  return (
    <span className={cn(BASE, TONE_CLASSES[spec.tone].soft, size === 'sm' && SMALL, className)}>
      <Icon aria-hidden="true" focusable="false" />
      {label ?? spec.label}
    </span>
  )
}

/**
 * A flag or alert chip for things that are not a domain status ("Quote", "Expired", "Low stock"). Icon + text always.
 * `icon` replaces the tone's icon; other attributes (title, data-*) go to the element.
 */
export function ToneBadge({
  tone, children, className, hideIcon, icon, size = 'md', ...rest
}: { tone: Tone; children?: React.ReactNode; hideIcon?: boolean; icon?: LucideIcon; size?: 'sm' | 'md' } & ComponentProps<'span'>) {
  const meta = TONE_META[tone]
  const Icon = icon ?? meta.icon
  return (
    <span className={cn(BASE, TONE_CLASSES[tone].soft, size === 'sm' && SMALL, className)} {...rest}>
      {!hideIcon && <Icon aria-hidden="true" focusable="false" />}
      {children ?? meta.label}
    </span>
  )
}

/** A category tag (product type, channel, warehouse). Colour here is a grouping, never a state. */
export function CategoryBadge({
  tone, children, className, size = 'md', ...rest
}: { tone: AnyTone; children: React.ReactNode; size?: 'sm' | 'md' } & ComponentProps<'span'>) {
  return <span className={cn(BASE, TONE_CLASSES[tone].soft, size === 'sm' && SMALL, className)} {...rest}>{children}</span>
}

/**
 * Header pill: "N Needs action" etc. A link to the filtered list. Coloured only when count > 0 (grey at 0); colour + icon + number + word; on a phone the word
 * collapses to screen-reader-only text but the icon and number stay.
 */
export function StatusPill({
  tone, count, href, label, className, ...rest
}: { tone: Tone; count: number; href: string; label?: string } & Omit<ComponentProps<typeof Link>, 'href' | 'children'>) {
  const meta = TONE_META[tone]
  const Icon = meta.icon
  const word = label ?? meta.label
  // Colour is reserved for meaning: a pill with nothing in it is neutral grey and only turns red / amber / blue above 0.
  const shown: Tone = count > 0 ? tone : 'neutral'
  return (
    <Link
      href={href}
      className={cn(
        'inline-flex min-h-9 items-center gap-1.5 whitespace-nowrap rounded-full px-3 text-[0.9375rem] font-bold ring-1 ring-inset ring-current hover:brightness-95 dark:hover:brightness-110 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background',
        TONE_CLASSES[shown].soft, className,
      )}
      {...rest}
    >
      <Icon aria-hidden="true" focusable="false" className="size-4 shrink-0" />
      <b className="font-extrabold tabular-nums">{count}</b>{' '}
      <span className="max-sm:sr-only">{word}</span>
    </Link>
  )
}
