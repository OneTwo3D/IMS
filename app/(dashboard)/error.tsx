'use client'

import { RouteErrorView } from '@/components/error/route-error-view'

export default function DashboardError(props: { error: Error & { digest?: string }; reset: () => void }) {
  return <RouteErrorView {...props} />
}
