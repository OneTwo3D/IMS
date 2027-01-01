'use client'

import { useState } from 'react'
import { useRouter, useSearchParams } from 'next/navigation'
import { Plus } from 'lucide-react'
import { Button } from '@/components/ui/button'
import type { SoListResult } from '@/app/actions/sales'
import type { CurrencyRow } from '@/app/actions/currencies'
import type { TaxRateRow } from '@/app/actions/settings'
import type { CustomerRow } from '@/app/actions/customers'
import type { StockLevelEntry } from '@/lib/domain/inventory/stock-level-map'
import type { UserOption } from '@/app/actions/settings'
import { CsvBar } from '@/components/ui/csv-bar'
import { importSalesOrdersCsv } from '@/app/actions/import'
import { useBaseCurrency } from '@/components/providers/base-currency-provider'
import { SoListClient } from './so-list-client'
import { SoFormDialog } from './so-form'

type Warehouse = { id: string; code: string; name: string; isDefault?: boolean }

type Props = {
  /** This browser's saved column choice, read from its cookie by the page. */
  savedColumns?: string | null
  list: SoListResult
  warehouses: Warehouse[]
  /** The warehouses the allocator would use for a new order. */
  allocatableWarehouseIds: string[]
  currencies: CurrencyRow[]
  taxRates: TaxRateRow[]
  customers: CustomerRow[]
  stockLevels: Record<string, Record<string, StockLevelEntry>>
  avgCogs: Record<string, number> | null
  users: UserOption[]
  currentUserName: string
  companyHomeCountry?: string | null
  /** From the customer page's "New order": open the order form with this customer chosen. */
  newOrderFor?: string
}

export function SalesPageClient({ list, warehouses, allocatableWarehouseIds, currencies, taxRates, customers, stockLevels, avgCogs, users, currentUserName, companyHomeCountry, savedColumns, newOrderFor }: Props) {
  const baseCurrency = useBaseCurrency()
  const router = useRouter()
  const [showCreate, setShowCreate] = useState(newOrderFor !== undefined)
  // The top-bar search's "New sales order" (?create=1); read from the address so it also works when already here.
  const openCreate = useSearchParams().get('create') === '1'

  function closeCreate() {
    setShowCreate(false)
    // Drop the parameter, so a reload or "New Order" starts empty.
    if (newOrderFor !== undefined || openCreate) router.replace('/sales')
  }

  const currencySymbols: Record<string, string> = { [baseCurrency.code]: baseCurrency.symbol }
  const currencyPositions: Record<string, 'PREFIX' | 'POSTFIX'> = { [baseCurrency.code]: baseCurrency.symbolPosition }
  for (const c of currencies) currencySymbols[c.code] = c.symbol
  for (const c of currencies) currencyPositions[c.code] = c.symbolPosition

  return (
    <div className="space-y-4">
      <div className="flex items-center justify-end">
        <div className="flex items-center gap-2">
          <CsvBar exportUrl="/api/export/sales" templateUrl="/api/export/sales?template=1" importAction={importSalesOrdersCsv} />
          <Button size="sm" onClick={() => setShowCreate(true)}>
            <Plus className="h-4 w-4 mr-1" />
            New Order
          </Button>
        </div>
      </div>
      <SoListClient list={list} currencySymbols={currencySymbols} currencyPositions={currencyPositions} savedColumns={savedColumns} />
      {(showCreate || openCreate) && (
        <SoFormDialog
          warehouses={warehouses}
          allocatableWarehouseIds={allocatableWarehouseIds}
          currencies={currencies}
          taxRates={taxRates}
          customers={customers}
          stockLevels={stockLevels}
          avgCogs={avgCogs}
          users={users}
          currentUserName={currentUserName}
          companyHomeCountry={companyHomeCountry}
          initialCustomerId={newOrderFor}
          onClose={closeCreate}
        />
      )}
    </div>
  )
}
