import type { Metadata } from 'next'
import { getWmsTransferAsnStates } from '@/app/actions/wms-asn'
import { getWarehouses, getScopedStockLevelMap } from '@/app/actions/stock'
import { getPickerProductsByIds } from '@/app/actions/product-picker'
import { getTransfers } from '@/app/actions/transfers'
import { db } from '@/lib/db'
import { listSkipWmsGoodsInPairs } from '@/lib/domain/wms/transfer-skip-goods-in'
import { TransfersClient } from './transfers-client'

export const metadata: Metadata = { title: 'Warehouse Transfers' }

export default async function WarehouseTransfersPage({ searchParams }: { searchParams: Promise<{ transfer?: string | string[] }> }) {
  // A link to one transfer (see transferHref) names it, so it is loaded however old it is.
  const { transfer: named } = await searchParams
  const [warehouses, transfers, skipGoodsInPairs] = await Promise.all([
    getWarehouses(),
    getTransfers(undefined, typeof named === 'string' ? named : undefined),
    listSkipWmsGoodsInPairs(db),
  ])
  // Only the products already on a transfer are read here (their images, and their stock for the line table). The dialog's
  // product search runs on the server as the user types, so the catalogue is never loaded into the page.
  const lineProductIds = Array.from(new Set(transfers.flatMap((transfer) => transfer.lines.map((line) => line.productId))))
  const { products: lineProducts } = await getPickerProductsByIds({ ids: lineProductIds, withFigures: false })
  const productImages = Object.fromEntries(lineProducts.map((product) => [product.id, product.imageUrl]))
  const isStockableProduct = (product: { type: string }) => (
    product.type !== 'VARIABLE' && product.type !== 'NON_INVENTORY' && product.type !== 'KIT'
  )
  const stockProductIds = lineProducts.filter(isStockableProduct).map((product) => product.id)
  const [wmsAsnStates, stockLevels] = await Promise.all([
    getWmsTransferAsnStates(transfers.map((transfer) => transfer.id)),
    getScopedStockLevelMap({
      productIds: stockProductIds,
      warehouseIds: Array.from(new Set([
        ...warehouses.map((warehouse) => warehouse.id),
        ...transfers.flatMap((transfer) => [transfer.fromWarehouseId, transfer.toWarehouseId]),
      ])),
    }),
  ])

  return (
    <TransfersClient
      warehouses={warehouses}
      productImages={productImages}
      initialTransfers={transfers}
      wmsAsnStates={wmsAsnStates}
      stockLevels={stockLevels}
      skipGoodsInPairs={skipGoodsInPairs}
    />
  )
}
