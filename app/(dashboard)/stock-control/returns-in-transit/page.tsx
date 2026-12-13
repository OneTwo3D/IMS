import type { Metadata } from 'next'
import { getReturnsInTransit } from '@/app/actions/returns-in-transit'
import { ReturnsInTransitClient } from './returns-in-transit-client'

export const metadata: Metadata = { title: 'Returns in transit' }

export const dynamic = 'force-dynamic'

export default async function ReturnsInTransitPage() {
  const overview = await getReturnsInTransit({})
  return <ReturnsInTransitClient initial={overview} />
}
