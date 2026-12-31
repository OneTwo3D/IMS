'use server'

import { requirePermission } from '@/lib/auth/server'
import { db } from '@/lib/db'
import { NIGHTLY_CHECK_RESULT_SETTING, parseNightlyCheckResult, type NightlyCheckResult } from '@/lib/domain/nightly-check/result'

export type NightlyCheckView = {
  result: NightlyCheckResult
  /** The reference a person knows each listed order or product by. */
  orderNames: Record<string, string>
  productNames: Record<string, string>
}

/** The last nightly check, for the list on the Sync Exceptions page. Null when no scheduled run has stored one. */
export async function getNightlyCheckView(): Promise<NightlyCheckView | null> {
  await requirePermission('sync')
  const row = await db.setting.findUnique({ where: { key: NIGHTLY_CHECK_RESULT_SETTING }, select: { value: true } })
  const result = parseNightlyCheckResult(row?.value)
  if (!result) return null
  const orderIds = [...new Set(result.problems.flatMap((problem) => (problem.orderId ? [problem.orderId] : [])))]
  const productIds = [...new Set(result.problems.flatMap((problem) => (problem.productId && !problem.sku ? [problem.productId] : [])))]
  const [orders, products] = await Promise.all([
    orderIds.length > 0
      ? db.salesOrder.findMany({ where: { id: { in: orderIds } }, select: { id: true, orderNumber: true, externalOrderNumber: true } })
      : [],
    productIds.length > 0
      ? db.product.findMany({ where: { id: { in: productIds } }, select: { id: true, sku: true } })
      : [],
  ])
  return {
    result,
    orderNames: Object.fromEntries(orders.flatMap((order) => {
      const name = order.externalOrderNumber ?? order.orderNumber
      return name ? [[order.id, name]] : []
    })),
    productNames: Object.fromEntries(products.map((product) => [product.id, product.sku])),
  }
}
