'use client'

import { useState } from 'react'
import Link from 'next/link'
import { useRouter, useSearchParams } from 'next/navigation'
import { AlertTriangle, Plus } from 'lucide-react'
import { Alert, AlertDescription } from '@/components/ui/alert'
import { Button } from '@/components/ui/button'
import type { SoDetail, SoListResult } from '@/app/actions/sales'
import type { PickerProduct } from '@/app/actions/product-picker'
import type { CurrencyRow } from '@/app/actions/currencies'
import type { TaxRateRow } from '@/app/actions/settings'
import type { CustomerRow } from '@/app/actions/customers'
import type { StockLevelEntry } from '@/lib/domain/inventory/stock-level-map'
import type { UserOption } from '@/app/actions/settings'
import { CsvBar } from '@/components/ui/csv-bar'
import { salesListExport } from '@/lib/domain/lists/list-export'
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
  /** From an order's Clone: open the order form pre-filled, or say why it cannot be. */
  clone?: CloneSource
}

export type CloneSource =
  | { order: SoDetail; products: PickerProduct[]; stockLevels: Record<string, Record<string, StockLevelEntry>>; avgCogs: Record<string, number> | null }
  | { refusal: string; sourceId?: string }

export function SalesPageClient({ list, warehouses, allocatableWarehouseIds, currencies, taxRates, customers, stockLevels, avgCogs, users, currentUserName, companyHomeCountry, savedColumns, newOrderFor, clone }: Props) {
  const baseCurrency = useBaseCurrency()
  const router = useRouter()
  const copy = clone && 'order' in clone ? clone : undefined
  const [showCreate, setShowCreate] = useState(newOrderFor !== undefined || copy !== undefined)
  // The top-bar search's "New sales order" (?create=1); read from the address so it also works when already here.
  const address = useSearchParams()
  const openCreate = address.get('create') === '1'
  const csv = salesListExport(address, list.appliedCustomField !== null)

  function closeCreate() {
    setShowCreate(false)
    // Drop the parameter, so a reload or "New Order" starts empty.
    if (newOrderFor !== undefined || clone !== undefined || openCreate) router.replace('/sales')
  }

  const currencySymbols: Record<string, string> = { [baseCurrency.code]: baseCurrency.symbol }
  const currencyPositions: Record<string, 'PREFIX' | 'POSTFIX'> = { [baseCurrency.code]: baseCurrency.symbolPosition }
  for (const c of currencies) currencySymbols[c.code] = c.symbol
  for (const c of currencies) currencyPositions[c.code] = c.symbolPosition

  return (
    <div className="space-y-4">
      <div className="flex items-center justify-end">
        <div className="flex items-center gap-2">
          <CsvBar exportUrl={csv.exportUrl} exportLabel={csv.filtered ? 'Export filtered CSV' : undefined} templateUrl="/api/export/sales?template=1" importAction={importSalesOrdersCsv} />
          <Button size="sm" onClick={() => setShowCreate(true)}>
            <Plus className="h-4 w-4 mr-1" />
            New Order
          </Button>
        </div>
      </div>
      {clone && 'refusal' in clone && (
        <Alert className="border-transparent bg-warning-soft text-warning-ink">
          <AlertTriangle className="h-4 w-4" aria-hidden="true" />
          <AlertDescription className="text-warning-ink">
            {clone.refusal}{' '}
            {clone.sourceId && <Link href={`/sales/${clone.sourceId}`} className="font-medium underline">Back to the order</Link>}
          </AlertDescription>
        </Alert>
      )}
      <SoListClient list={list} currencySymbols={currencySymbols} currencyPositions={currencyPositions} savedColumns={savedColumns} />
      {(showCreate || openCreate) && (
        <SoFormDialog
          key={copy?.order.id ?? 'new'}
          cloneFrom={copy?.order}
          lineProducts={copy?.products}
          warehouses={warehouses}
          allocatableWarehouseIds={allocatableWarehouseIds}
          currencies={currencies}
          taxRates={taxRates}
          customers={customers}
          stockLevels={copy ? copy.stockLevels : stockLevels}
          avgCogs={copy ? copy.avgCogs : avgCogs}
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
