import type { Metadata } from 'next'
import { getSalesOrder, getSalesOrders } from '@/app/actions/sales'
import { getPickerProductsByIds } from '@/app/actions/product-picker'
import { hasPermission } from '@/lib/permissions'
import { cloneRefusal } from '@/lib/domain/sales/clone-order'
import { getWarehouses, getAvgCogsMap } from '@/app/actions/stock'
import { getCurrencies } from '@/app/actions/currencies'
import { getTaxRates, getUsers } from '@/app/actions/settings'
import { getAllocatableWarehouseIds } from '@/app/actions/allocation'
import { getCustomers } from '@/app/actions/customers'
import { getOrganisation } from '@/app/actions/company'
import { auth } from '@/lib/auth'
import { SalesPageClient, type CloneSource } from './sales-page-client'
import { readSavedColumns } from '@/lib/ui/saved-columns-server'
import { SAVED_COLUMNS_KEYS } from '@/lib/ui/saved-columns'
import { Suspense } from 'react'
import { ListSkeleton } from '@/components/loading/page-skeletons'
import { requireInternalUser } from '@/lib/auth/server'

export const metadata: Metadata = { title: 'Sales Orders' }

type SearchParams = { q?: string; status?: string; invoicing?: string; page?: string; completed?: string; archived?: string; quotes?: string; cf?: string; cfv?: string; newOrderFor?: string; cloneFrom?: string }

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
  const clone = typeof sp.cloneFrom === 'string' && sp.cloneFrom ? await loadCloneSource(sp.cloneFrom, session?.user?.role) : undefined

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
      clone={clone}
      savedColumns={await readSavedColumns(SAVED_COLUMNS_KEYS.salesOrders)}
    />
  )
}

/** What the new order form needs to open as a copy of an order: the order and its lines' products. Reads only; the save checks the permission again. */
async function loadCloneSource(id: string, role: string | undefined): Promise<CloneSource> {
  if (!role || !hasPermission(role, 'sales.create')) return { refusal: 'You do not have permission to create sales orders.' }
  const order = await getSalesOrder(id)
  if (!order) return { refusal: 'The order to clone was not found.' }
  const refusal = cloneRefusal(order)
  if (refusal) return { refusal, sourceId: order.id }
  const { products, stockLevels, avgCogs } = await getPickerProductsByIds({ ids: order.lines.map((line) => line.productId!) })
  return { order, products, stockLevels, avgCogs }
}
