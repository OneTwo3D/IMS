'use client'

import { RouteErrorView } from '@/components/error/route-error-view'

export default function SegmentError(props: { error: Error & { digest?: string }; reset: () => void }) {
  return <RouteErrorView {...props} title="This purchase order failed to load" backHref="/purchase-orders" backLabel="Back to purchase orders" />
}
