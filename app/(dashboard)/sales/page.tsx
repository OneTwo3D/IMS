import type { Metadata } from 'next'
import { getSalesOrders } from '@/app/actions/sales'
import { getWarehouses, getAvgCogsMap } from '@/app/actions/stock'
import { getCurrencies } from '@/app/actions/currencies'
import { getTaxRates, getUsers } from '@/app/actions/settings'
import { getAllocatableWarehouseIds } from '@/app/actions/allocation'
import { getCustomers } from '@/app/actions/customers'
import { getOrganisation } from '@/app/actions/company'
import { auth } from '@/lib/auth'
import { SalesPageClient } from './sales-page-client'
import { readSavedColumns } from '@/lib/ui/saved-columns-server'
import { SAVED_COLUMNS_KEYS } from '@/lib/ui/saved-columns'
import { Suspense } from 'react'
import { ListSkeleton } from '@/components/loading/page-skeletons'
import { requireInternalUser } from '@/lib/auth/server'

export const metadata: Metadata = { title: 'Sales Orders' }

type SearchParams = { q?: string; status?: string; invoicing?: string; page?: string; completed?: string; archived?: string; quotes?: string; cf?: string; cfv?: string; newOrderFor?: string }

/**
 * The gate first, then the skeleton while the list is read. Not a loading.tsx: that would also wrap the record
 * pages below this folder and turn their 404 into a 200.
 */
export default async function SalesPage(props: { searchParams: Promise<SearchParams & SortParams> }) {
  await requireInternalUser()
  return (
    <Suspense fallback={<ListSkeleton />}>
      <SalesList {...props} />
    </Suspense>
  )
}

type SortParams = { sort?: string; dir?: string }

async function SalesList({ searchParams }: { searchParams: Promise<SearchParams & SortParams> }) {
  const sp = await searchParams
  const [list, warehouses, currencies, taxRates, customers, avgCogs, users, session, organisation, allocatableWarehouseIds] = await Promise.all([
    getSalesOrders({ q: sp.q, status: sp.status, invoicing: sp.invoicing, page: sp.page, showCompleted: sp.completed === '1', includeArchived: sp.archived === '1', quotes: sp.quotes === '1', customFieldKey: sp.cf, customFieldValue: sp.cfv, sort: sp.sort, dir: sp.dir }),
    getWarehouses(),
    getCurrencies(true),
    getTaxRates(),
    getCustomers(),
    // A new order has no lines yet, so nothing is read here: null says the role may not see costs, {} that it may (each product the
    // search returns brings its own figure).
    getAvgCogsMap([]),
    getUsers(),
    auth(),
    getOrganisation(),
    getAllocatableWarehouseIds(),
  ])

  return (
    <SalesPageClient
      list={list}
      warehouses={warehouses}
      allocatableWarehouseIds={allocatableWarehouseIds}
      currencies={currencies}
      taxRates={taxRates}
      customers={customers}
      stockLevels={{}}
      avgCogs={avgCogs}
      users={users}
      currentUserName={session?.user?.name ?? session?.user?.email ?? ''}
      companyHomeCountry={organisation.country}
      newOrderFor={typeof sp.newOrderFor === 'string' ? sp.newOrderFor : undefined}
      savedColumns={await readSavedColumns(SAVED_COLUMNS_KEYS.salesOrders)}
    />
  )
}
