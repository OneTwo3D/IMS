'use client'

import { RouteErrorView } from '@/components/error/route-error-view'

export default function SegmentError(props: { error: Error & { digest?: string }; reset: () => void }) {
  return <RouteErrorView {...props} title="This page failed to load" backHref="/dashboard" backLabel="Back to dashboard" />
}
