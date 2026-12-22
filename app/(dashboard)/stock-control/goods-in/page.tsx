import type { Metadata } from 'next'
import { AccessDenied } from '@/components/auth/access-denied'
import { authorizePage } from '@/lib/auth/server'
import { getGoodsInContents, getGoodsInTargets, getScrapReasons } from '@/app/actions/goods-in'
import { GoodsInClient } from './goods-in-client'

export const metadata: Metadata = { title: 'Goods in' }

export default async function GoodsInPage() {
  const gate = await authorizePage('stock_control')
  if (!gate.authorized) return <AccessDenied permission={gate.permission} />

  const [contents, targets, reasons] = await Promise.all([
    getGoodsInContents(),
    getGoodsInTargets(),
    getScrapReasons(),
  ])

  return <GoodsInClient initialContents={contents} targets={targets} reasons={reasons} />
}
