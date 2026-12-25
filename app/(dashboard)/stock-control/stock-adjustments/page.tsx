import type { Metadata } from 'next'
import { getWarehouses, getActiveAdjustmentReasons, getAdjustmentHistory, getStockAdjustmentReasonCostRequired } from '@/app/actions/stock'
import { StockAdjustmentsClient } from './stock-adjustments-client'

export const metadata: Metadata = { title: 'Stock Control' }

export default async function StockControlPage() {
  const [warehouses, reasons, history, reasonCostRequired] = await Promise.all([
    getWarehouses(),
    getActiveAdjustmentReasons(),
    getAdjustmentHistory(),
    getStockAdjustmentReasonCostRequired(),
  ])

  return (
    <StockAdjustmentsClient
      warehouses={warehouses}
      reasons={reasons}
      history={history}
      reasonCostRequired={reasonCostRequired}
    />
  )
}
