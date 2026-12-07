import type { Metadata } from 'next'
import { getSuppliers } from '@/app/actions/suppliers'
import { getTaxRates } from '@/app/actions/settings'
import { getCurrencies } from '@/app/actions/currencies'
import { requireAuth } from '@/lib/auth/server'
import { hasPermission } from '@/lib/permissions'
import { SuppliersClient } from './suppliers-client'

export const metadata: Metadata = { title: 'Suppliers' }

export default async function SuppliersPage() {
  const session = await requireAuth()
  const canImportCosts = hasPermission(session.user.role, 'purchasing.create') && hasPermission(session.user.role, 'inventory.prices')
  const [suppliers, taxRates, currencies] = await Promise.all([
    getSuppliers(true),
    getTaxRates(),
    getCurrencies(true),
  ])
  return (
    <SuppliersClient initialSuppliers={suppliers} taxRates={taxRates} currencies={currencies} canImportCosts={canImportCosts} />
  )
}
