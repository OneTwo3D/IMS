import type { Metadata } from 'next'
import { notFound } from 'next/navigation'
import { getSupplier } from '@/app/actions/suppliers'
import { getSupplierRecentPurchaseOrders } from '@/app/actions/purchase-orders'
import { getTaxRates } from '@/app/actions/settings'
import { getCurrencies } from '@/app/actions/currencies'
import { requireAuth } from '@/lib/auth/server'
import { hasPermission } from '@/lib/permissions'
import { SupplierDetailClient } from './supplier-detail-client'

export const metadata: Metadata = { title: 'Supplier' }

type Props = { params: Promise<{ id: string }> }

export default async function SupplierDetailPage({ params }: Props) {
  // The same checks as the supplier list: signed in here, internal user in getSupplier.
  const session = await requireAuth()
  const { id } = await params
  const supplier = await getSupplier(id)
  if (!supplier) notFound()
  const [orders, taxRates, currencies] = await Promise.all([
    getSupplierRecentPurchaseOrders(id),
    getTaxRates(),
    getCurrencies(true),
  ])
  return (
    <SupplierDetailClient
      supplier={supplier}
      orders={orders}
      taxRates={taxRates}
      currencies={currencies}
      canEdit={hasPermission(session.user.role, 'purchasing.create')}
      canSeeCosts={hasPermission(session.user.role, 'inventory.prices')}
    />
  )
}
