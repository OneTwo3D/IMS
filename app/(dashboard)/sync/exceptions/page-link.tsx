'use client'

import Link from 'next/link'
import { useSearchParams } from 'next/navigation'

/** A section's Previous/Next link that keeps the inbox filters and the other sections' pages in the address. */
export function PageLink({ param, page, children }: { param: string; page: number; children: React.ReactNode }) {
  const params = new URLSearchParams(useSearchParams()?.toString() ?? '')
  params.set(param, String(page))
  return <Link href={`?${params.toString()}`}>{children}</Link>
}
