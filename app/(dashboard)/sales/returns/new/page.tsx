import type { Metadata } from 'next'
import { AccessDenied } from '@/components/auth/access-denied'
import { getNewReturnCaseOrder } from '@/app/actions/return-cases'
import { authorizePage } from '@/lib/auth/server'
import { db } from '@/lib/db'
import { readReturnCasesEnabled } from '@/lib/domain/returns/switch'
import { NewCaseClient } from './new-case-client'

export const metadata: Metadata = { title: 'New return case' }

export default async function NewReturnCasePage({ searchParams }: { searchParams: Promise<{ order?: string | string[] }> }) {
  const gate = await authorizePage('sales.process')
  if (!gate.authorized) return <AccessDenied permission={gate.permission} />
  const { order: orderId } = await searchParams
  if (!(await readReturnCasesEnabled(db))) {
    return <p>The Returns (RMA) section is switched off.</p>
  }
  const order = typeof orderId === 'string' ? await getNewReturnCaseOrder(orderId) : null
  return <NewCaseClient key={order?.id ?? 'search'} order={order} missing={typeof orderId === 'string' && !order} />
}
