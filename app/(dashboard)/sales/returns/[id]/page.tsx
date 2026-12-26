import type { Metadata } from 'next'
import Link from 'next/link'
import { notFound } from 'next/navigation'
import { AccessDenied } from '@/components/auth/access-denied'
import { getReturnCasePage } from '@/app/actions/return-cases'
import { authorizePage } from '@/lib/auth/server'
import { availableReturnCaseActions } from '@/lib/domain/returns/access'
import { CaseClient } from './case-client'

export const metadata: Metadata = { title: 'Return case' }

export default async function ReturnCasePage({ params }: { params: Promise<{ id: string }> }) {
  const gate = await authorizePage('sales')
  if (!gate.authorized) return <AccessDenied permission={gate.permission} />
  const found = await getReturnCasePage((await params).id)
  if (!found) notFound()
  const { enabled, case: view } = found
  const actions = enabled
    ? availableReturnCaseActions(gate.session.user.role, {
      stage: view.stage,
      decided: view.decided,
      rejected: view.rejected,
      withdrawn: view.withdrawn,
      replaced: view.replaced,
      hasRefunds: view.refunds.length > 0,
      goodsMoved: view.goodsMoved,
      erased: view.order.erased,
    })
    : []

  return (
    <div className="space-y-4">
      {enabled
        ? <p><Link href="/sales/returns" className="text-sm underline-offset-2 hover:underline">Back to Returns (RMA)</Link></p>
        : <p className="rounded-lg border p-3">The Returns (RMA) section is switched off. This case can be read but not changed.</p>}
      <CaseClient view={view} actions={actions} />
    </div>
  )
}
