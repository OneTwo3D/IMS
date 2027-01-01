import type { Metadata } from 'next'
import { getSuppliers } from '@/app/actions/suppliers'
import { getTaxRates } from '@/app/actions/settings'
import { getCurrencies } from '@/app/actions/currencies'
import { requireAuth } from '@/lib/auth/server'
import { hasPermission } from '@/lib/permissions'
import { SuppliersClient } from './suppliers-client'
import { normaliseContactsSearchParam } from '../../sales/contacts/search-param'

export const metadata: Metadata = { title: 'Suppliers' }

export default async function SuppliersPage({ searchParams }: { searchParams: Promise<{ search?: string | string[] }> }) {
  const session = await requireAuth()
  const canImportCosts = hasPermission(session.user.role, 'purchasing.create') && hasPermission(session.user.role, 'inventory.prices')
  const [suppliers, taxRates, currencies] = await Promise.all([
    getSuppliers(true),
    getTaxRates(),
    getCurrencies(true),
  ])
  const search = normaliseContactsSearchParam((await searchParams).search)
  return (
    // The key: arriving here again with another search (from the top bar) starts the list with it.
    <SuppliersClient key={search} initialSearch={search} initialSuppliers={suppliers} taxRates={taxRates} currencies={currencies} canImportCosts={canImportCosts} />
  )
}
