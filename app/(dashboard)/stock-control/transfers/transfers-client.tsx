'use client'

import { useState } from 'react'
import { useResyncedState } from '@/lib/react/use-render-sync'
import Link from 'next/link'
import { useRouter } from 'next/navigation'
import { Plus } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Card } from '@/components/ui/card'
import { CsvBar } from '@/components/ui/csv-bar'
import { importTransfersCsv } from '@/app/actions/import'
import type { WmsTransferAsnState } from '@/lib/connectors/wms/asn-types'
import { TransferFormDialog } from './transfer-form'
import type { SkipGoodsInPair } from './skip-goods-in-field'
import { TransferList } from './transfer-list'
import type { TransferRow } from '@/app/actions/transfers'
import type { StockLevelEntry } from '@/lib/domain/inventory/stock-level-map'

type Warehouse = { id: string; code: string; name: string }

type Props = {
  warehouses: Warehouse[]
  productImages: Record<string, string | null>
  initialTransfers: TransferRow[]
  wmsAsnStates: Record<string, WmsTransferAsnState>
  stockLevels: Record<string, Record<string, StockLevelEntry>>
  skipGoodsInPairs: SkipGoodsInPair[]
}

export function TransfersClient({ warehouses, productImages, initialTransfers, wmsAsnStates, stockLevels, skipGoodsInPairs }: Props) {
  const [transfers, setTransfers] = useResyncedState(initialTransfers)
  const [showCreate, setShowCreate] = useState(false)
  const router = useRouter()
  const warehouseCount = warehouses.length
  const canCreateTransfer = warehouseCount >= 2

  function handleCreated(t: TransferRow) {
    setTransfers((prev) => [t, ...prev])
    // The page no longer holds the whole catalogue, so a new transfer's products (images, stock) come from a fresh page load.
    router.refresh()
  }

  function handleUpdated(t: TransferRow) {
    setTransfers((prev) => prev.map((x) => (x.id === t.id ? t : x)))
    router.refresh()
  }

  return (
    <div className="space-y-4">
      <div className="flex items-center justify-end">
        <div className="flex items-center gap-2">
          <CsvBar exportUrl="/api/export/transfers" templateUrl="/api/export/transfers?template=1" importAction={importTransfersCsv} />
          <Button
            size="sm"
            onClick={() => setShowCreate(true)}
            disabled={!canCreateTransfer}
            title={!canCreateTransfer ? 'At least two active warehouses are required to create transfers.' : undefined}
          >
            <Plus className="h-4 w-4 mr-1" />
            New Transfer
          </Button>
        </div>
      </div>
      {!canCreateTransfer && (
        <Card className="p-4">
          <p className="text-sm text-muted-foreground">
            {warehouseCount === 0
              ? 'Warehouse transfers are unavailable because no warehouses are configured yet.'
              : 'Warehouse transfers require at least two active warehouses.'}{' '}
            <Link href="/settings/inventory" className="text-primary hover:underline">
              Configure warehouses in Inventory Settings
            </Link>
            .
          </p>
        </Card>
      )}
      <TransferList
        transfers={transfers}
        warehouses={warehouses}
        productImages={productImages}
        wmsAsnStates={wmsAsnStates}
        stockLevels={stockLevels}
        skipGoodsInPairs={skipGoodsInPairs}
        onTransferUpdated={handleUpdated}
      />
      {showCreate && canCreateTransfer && (
        <TransferFormDialog
          warehouses={warehouses}
          stockLevels={stockLevels}
          skipGoodsInPairs={skipGoodsInPairs}
          onCreated={handleCreated}
          onClose={() => setShowCreate(false)}
        />
      )}
    </div>
  )
}
