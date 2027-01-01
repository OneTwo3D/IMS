import { Suspense } from 'react'
import { ReportSkeleton } from './page-skeletons'

/**
 * A report folder's layout: the page's own access gate, then a skeleton while the report is read.
 *
 * The gate runs BEFORE the Suspense boundary on purpose: a loading.tsx file (or a boundary above the gate) starts
 * the response first, and a refused visitor would get 200 instead of the redirect. Only for a folder with no child
 * pages: a boundary around a record page turns its 404 into a 200.
 */
export function reportLoadingLayout(gate: () => Promise<unknown>) {
  return async function ReportLoadingLayout({ children }: { children: React.ReactNode }) {
    await gate()
    return <Suspense fallback={<ReportSkeleton />}>{children}</Suspense>
  }
}
