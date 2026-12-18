import type { Metadata } from 'next'
import { getWmsTransferAsnStates } from '@/app/actions/wms-asn'
import { getWarehouses, getScopedStockLevelMap } from '@/app/actions/stock'
import { listProducts } from '@/app/actions/products'
import { getTransfers } from '@/app/actions/transfers'
import { db } from '@/lib/db'
import { listSkipWmsGoodsInPairs } from '@/lib/domain/wms/transfer-skip-goods-in'
import { TransfersClient } from './transfers-client'

export const metadata: Metadata = { title: 'Warehouse Transfers' }

export default async function WarehouseTransfersPage() {
  const [warehouses, { products }, transfers, skipGoodsInPairs] = await Promise.all([
    getWarehouses(),
    listProducts({ active: 'true', type: 'ALL', pageSize: 1000 }),
    getTransfers(),
    listSkipWmsGoodsInPairs(db),
  ])
  const isStockableProduct = (product: { type: string }) => (
    product.type !== 'VARIABLE' && product.type !== 'NON_INVENTORY' && product.type !== 'KIT'
  )
  const stockable = products.filter(isStockableProduct)
  const productById = new Map(products.map((product) => [product.id, product]))
  const stockProductIds = Array.from(new Set([
    ...stockable.map((product) => product.id),
    ...transfers.flatMap((transfer) => transfer.lines.map((line) => line.productId))
      .filter((productId) => {
        const product = productById.get(productId)
        return !product || isStockableProduct(product)
      }),
  ]))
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
      products={stockable}
      initialTransfers={transfers}
      wmsAsnStates={wmsAsnStates}
      stockLevels={stockLevels}
      skipGoodsInPairs={skipGoodsInPairs}
    />
  )
}
