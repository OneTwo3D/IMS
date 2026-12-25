import type { Metadata } from 'next'
import { AccessDenied } from '@/components/auth/access-denied'
import { authorizePage } from '@/lib/auth/server'
import { getWarehouses, getActiveAdjustmentReasons, getAdjustmentHistory, getStockAdjustmentReasonCostRequired } from '@/app/actions/stock'
import { StockAdjustmentsClient } from './stock-adjustments-client'

export const metadata: Metadata = { title: 'Stock Control' }

export default async function StockControlPage() {
  const gate = await authorizePage('stock_control')
  if (!gate.authorized) return <AccessDenied permission={gate.permission} />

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
