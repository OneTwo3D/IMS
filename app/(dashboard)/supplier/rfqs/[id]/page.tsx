import type { Metadata } from 'next'
import { redirect, notFound } from 'next/navigation'
import Link from 'next/link'
import { ChevronLeft } from 'lucide-react'
import { requireAuth } from '@/lib/auth/server'
import { getSupplierRfqDetail } from '@/app/actions/supplier-portal'
import { SupplierRfqClient } from './rfq-client'
import { StatusBadge } from '@/components/ui/status-badge'
import { SUPPLIER_STATUS_LABELS } from '../../orders/status-labels'

export const metadata: Metadata = { title: 'RFQ Detail — Supplier Portal' }

type Props = { params: Promise<{ id: string }> }

export default async function SupplierRfqDetailPage({ params }: Props) {
  const session = await requireAuth()
  if (session.user.role !== 'SUPPLIER') redirect('/dashboard')

  const { id } = await params
  const data = await getSupplierRfqDetail(id)
  if (!data) notFound()

  return (
    <div className="space-y-4 max-w-4xl">
      <div className="flex flex-wrap items-center gap-2">
        <Link href="/supplier/rfqs" aria-label="Back to RFQs" className="inline-flex size-9 items-center justify-center text-muted-foreground hover:text-foreground">
          <ChevronLeft className="h-4 w-4" aria-hidden="true" />
        </Link>
        <h1 className="text-2xl font-semibold font-mono">{data.po.reference}</h1>
        <StatusBadge domain="purchaseOrder" status={data.po.status} label={SUPPLIER_STATUS_LABELS[data.po.status]} />
      </div>
      <SupplierRfqClient po={data.po} lines={data.lines} />
    </div>
  )
}
