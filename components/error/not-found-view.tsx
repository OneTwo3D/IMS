'use client'

import Link from 'next/link'
import { usePathname } from 'next/navigation'
import { SearchX } from 'lucide-react'
import { buttonVariants } from '@/components/ui/button-variants'
import { notFoundBackLink } from '@/lib/ui/not-found-back'

/** Body of the in-app not-found page, for an unknown address and for a record that is not there. */
export function NotFoundView({ role }: { role: string | null }) {
  const back = notFoundBackLink(usePathname(), role)

  return (
    <div className="flex min-h-[50vh] flex-col items-center justify-center gap-3 p-8 text-center">
      <SearchX className="h-8 w-8 text-muted-foreground" aria-hidden="true" />
      <h1 className="text-lg font-semibold">Page not found</h1>
      <p className="max-w-md text-sm text-muted-foreground">
        There is nothing at this address. The link may be wrong or out of date, or the record may have been deleted.
      </p>
      <Link href={back.href} className={buttonVariants({ variant: 'outline', size: 'sm' })}>
        {back.label}
      </Link>
    </div>
  )
}
