import type { Metadata } from 'next'
import { notFound } from 'next/navigation'

import { checkCartShopSettings, getCartComparisonOrder, getCartComparisonSummary } from '@/app/actions/cart-comparison'
import { AccessDenied } from '@/components/auth/access-denied'
import { authorizePage } from '@/lib/auth/server'
import { isCartEngineEnabled } from '@/lib/domain/cart/settings'

import { ComparisonOrder, ComparisonSummary, ShopSettingsButton } from './comparison-client'

export const metadata: Metadata = { title: 'Cart comparison' }
export const dynamic = 'force-dynamic'

/** How the cart engine's quotes compare with the shop's orders. Reads only. Not found while `cart_engine_enabled` is off. */
export default async function CartComparisonPage({ searchParams }: { searchParams: Promise<{ order?: string | string[] }> }) {
  // A switch that cannot be read is off.
  if (!(await isCartEngineEnabled().catch(() => false))) notFound()
  const gate = await authorizePage('sales')
  if (!gate.authorized) return <AccessDenied permission={gate.permission} />

  const { order } = await searchParams
  if (typeof order === 'string' && order !== '') {
    if (order.length > 64) notFound()
    return <ComparisonOrder order={await getCartComparisonOrder(order)} />
  }
  return (
    <div className="space-y-4">
      <ComparisonSummary summary={await getCartComparisonSummary()} />
      <ShopSettingsButton action={checkCartShopSettings} />
    </div>
  )
}
