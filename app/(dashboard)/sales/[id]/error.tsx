'use client'

import { RouteErrorView } from '@/components/error/route-error-view'

export default function SegmentError(props: { error: Error & { digest?: string }; reset: () => void }) {
  return <RouteErrorView {...props} title="This order failed to load" backHref="/sales" backLabel="Back to sales orders" />
}
