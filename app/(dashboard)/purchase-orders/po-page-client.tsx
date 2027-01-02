'use client'

import { useState } from 'react'
import { useRouter, useSearchParams } from 'next/navigation'
import { Plus, Ship } from 'lucide-react'
import { Button } from '@/components/ui/button'
import type { PoListResult } from '@/app/actions/purchase-orders'
import type { SupplierRow } from '@/app/actions/suppliers'
import type { CurrencyRow } from '@/app/actions/currencies'
import type { TaxRateRow, PurchaseUnitRow } from '@/app/actions/settings'
import { CsvBar } from '@/components/ui/csv-bar'
import { purchaseListExport } from '@/lib/domain/lists/list-export'
import { importPurchaseOrdersCsv } from '@/app/actions/import'
import { useBaseCurrency } from '@/components/providers/base-currency-provider'
import { PoListClient } from './po-list-client'
import { PoFormDialog } from './po-form'
import { FreightPoDialog } from './freight-po-form'

type Warehouse = { id: string; code: string; name: string; country?: string | null; contactName?: string | null; email?: string | null; phone?: string | null; addressLine1?: string | null; addressLine2?: string | null; city?: string | null; postcode?: string | null }
type GoodsPo = { id: string; reference: string; supplierName: string; totalForeign: number; currency: string }

type Props = {
  /** This browser's saved column choice, read from its cookie by the page. */
  savedColumns?: string | null
  list: PoListResult
  suppliers: SupplierRow[]
  warehouses: Warehouse[]
  currencies: CurrencyRow[]
  taxRates: TaxRateRow[]
  purchaseUnits: PurchaseUnitRow[]
  goodsPos: GoodsPo[]
  companyHomeCountry?: string | null
  /** Internal margin column; true only for a user holding `inventory.prices`. */
  showMargin?: boolean
}

export function PurchaseOrdersClient({ list, suppliers, warehouses, currencies, taxRates, purchaseUnits, goodsPos, companyHomeCountry, showMargin, savedColumns }: Props) {
  const baseCurrency = useBaseCurrency()
  const [showCreate, setShowCreate] = useState(false)
  const [showFreight, setShowFreight] = useState(false)
  const router = useRouter()
  // The top-bar search's "New purchase order" (?create=1); read from the address so it also works when already here.
  const address = useSearchParams()
  const openCreate = address.get('create') === '1'
  const csv = purchaseListExport(address)

  function closeCreate() {
    setShowCreate(false)
    // Drop the parameter, or the dialog would stay open.
    if (openCreate) router.replace('/purchase-orders')
  }

  const currencySymbols: Record<string, string> = { [baseCurrency.code]: baseCurrency.symbol }
  const currencyPositions: Record<string, 'PREFIX' | 'POSTFIX'> = { [baseCurrency.code]: baseCurrency.symbolPosition }
  for (const c of currencies) currencySymbols[c.code] = c.symbol
  for (const c of currencies) currencyPositions[c.code] = c.symbolPosition

  return (
    <div className="space-y-4">
      <div className="flex items-center justify-end gap-4">
        <div className="flex flex-wrap items-center gap-2">
          <CsvBar exportUrl={csv.exportUrl} exportLabel={csv.filtered ? 'Export filtered CSV' : undefined} templateUrl="/api/export/purchase-orders?template=1" importAction={importPurchaseOrdersCsv} />
          <Button variant="outline" size="sm" onClick={() => setShowFreight(true)}>
            <Ship className="h-4 w-4 mr-1" />
            Landed Cost PO
          </Button>
          <Button size="sm" onClick={() => setShowCreate(true)}>
            <Plus className="h-4 w-4 mr-1" />
            New PO
          </Button>
        </div>
      </div>
      <PoListClient list={list} currencySymbols={currencySymbols} currencyPositions={currencyPositions} savedColumns={savedColumns} />
      {(showCreate || openCreate) && (
        <PoFormDialog
          suppliers={suppliers}
          warehouses={warehouses}
          currencies={currencies}
          taxRates={taxRates}
          purchaseUnits={purchaseUnits}
          companyHomeCountry={companyHomeCountry}
          showMargin={showMargin}
          onClose={closeCreate}
        />
      )}
      {showFreight && (
        <FreightPoDialog
          suppliers={suppliers}
          currencies={currencies}
          taxRates={taxRates}
          goodsPos={goodsPos}
          onClose={() => setShowFreight(false)}
        />
      )}
    </div>
  )
}
