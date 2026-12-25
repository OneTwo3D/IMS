'use client'

import { useEffect, useTransition } from 'react'
import Link from 'next/link'
import { useRouter } from 'next/navigation'
import { errorReference, retryRouteError } from '@/lib/ui/route-error'

/**
 * Shared body of every segment error boundary. "Try again" re-fetches the server tree (router.refresh) and clears
 * the boundary (reset), so the page renders again once the cause is gone. The only other action goes back to a
 * page that exists. Authentication is handled by redirect() in lib/auth/server.ts, never by reading the message.
 */
export function RouteErrorView({
  error,
  reset,
  title = 'Something went wrong',
  backHref = '/dashboard',
  backLabel = 'Back to dashboard',
}: {
  error: Error & { digest?: string }
  reset: () => void
  title?: string
  backHref?: string
  backLabel?: string
}) {
  const router = useRouter()
  const [pending, startTransition] = useTransition()
  const reference = errorReference(error)

  useEffect(() => {
    console.error('Route error', reference ?? '(no digest)', error)
  }, [error, reference])

  return (
    <div role="alert" className="flex min-h-[60vh] flex-col items-center justify-center gap-4 p-8 text-center">
      <h2 className="text-lg font-semibold">{title}</h2>
      <p className="max-w-md text-sm text-muted-foreground">
        An unexpected error occurred. Try again, or go back. If it keeps happening, quote the reference below to support.
      </p>
      {reference ? (
        <p className="text-xs text-muted-foreground">
          Reference: <code className="font-mono">{reference}</code>
        </p>
      ) : null}
      <div className="flex gap-2">
        <button
          type="button"
          disabled={pending}
          onClick={() => startTransition(() => retryRouteError({ refresh: () => router.refresh(), reset }))}
          className="rounded-md bg-primary px-4 py-2 text-sm text-primary-foreground hover:bg-primary/90 disabled:opacity-60"
        >
          {pending ? 'Trying again…' : 'Try again'}
        </button>
        <Link href={backHref} className="rounded-md border px-4 py-2 text-sm hover:bg-accent">
          {backLabel}
        </Link>
      </div>
    </div>
  )
}
