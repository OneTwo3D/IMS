import type { Metadata } from 'next'
import { Suspense } from 'react'
import { ListSkeleton } from '@/components/loading/page-skeletons'
import { getPurchaseOrders } from '@/app/actions/purchase-orders'
import { getSuppliers } from '@/app/actions/suppliers'
import { getWarehouses } from '@/app/actions/stock'
import { getCurrencies } from '@/app/actions/currencies'
import { getTaxRates, getPurchaseUnits } from '@/app/actions/settings'
import { getGoodsPosForLinking } from '@/app/actions/purchase-orders'
import { getOrganisation } from '@/app/actions/company'
import { getSession, requirePermission } from '@/lib/auth/server'
import { hasPermission } from '@/lib/permissions'
import { PurchaseOrdersClient } from './po-page-client'
import { readSavedColumns } from '@/lib/ui/saved-columns-server'
import { SAVED_COLUMNS_KEYS } from '@/lib/ui/saved-columns'

export const metadata: Metadata = { title: 'Purchase Orders' }

type SearchParams = { q?: string; status?: string; page?: string; sort?: string; dir?: string; invoiced?: string; returned?: string; archived?: string }

/**
 * The gate first, then the skeleton while the list is read. Not a loading.tsx: that would also wrap the record
 * pages below this folder and turn their 404 into a 200.
 */
export default async function PurchaseOrdersPage(props: { searchParams: Promise<SearchParams> }) {
  await requirePermission('purchasing')
  return (
    <Suspense fallback={<ListSkeleton />}>
      <PurchaseOrdersList {...props} />
    </Suspense>
  )
}

async function PurchaseOrdersList({ searchParams }: { searchParams: Promise<SearchParams> }) {
  const sp = await searchParams
  const session = await getSession()
  const showMargin = !!session && hasPermission(session.user.role, 'inventory.prices')
  const [list, suppliers, warehouses, currencies, taxRates, purchaseUnits, goodsPos, organisation] = await Promise.all([
    getPurchaseOrders({ q: sp.q, status: sp.status, page: sp.page, sort: sp.sort, dir: sp.dir, invoiced: sp.invoiced === '1', returned: sp.returned === '1', includeArchived: sp.archived === '1' }),
    getSuppliers(),
    getWarehouses(),
    getCurrencies(true),
    getTaxRates(),
    getPurchaseUnits(),
    getGoodsPosForLinking(),
    getOrganisation(),
  ])

  return (
    <PurchaseOrdersClient
      list={list}
      suppliers={suppliers}
      warehouses={warehouses}
      currencies={currencies}
      taxRates={taxRates}
      purchaseUnits={purchaseUnits}
      goodsPos={goodsPos}
      companyHomeCountry={organisation?.country ?? null}
      showMargin={showMargin}
      savedColumns={await readSavedColumns(SAVED_COLUMNS_KEYS.purchaseOrders)}
    />
  )
}
