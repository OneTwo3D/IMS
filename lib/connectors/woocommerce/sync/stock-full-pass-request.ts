import { randomUUID } from 'node:crypto'
import { db } from '@/lib/db'

/** Set while a full stock pass is wanted ahead of the daily one; the WooCommerce reconcile reads and clears it. */
export const STOCK_FULL_PASS_REQUEST_KEY = 'wc_stock_full_pass_requested'

/** Ask the next reconcile run for a full stock pass. Each request has its own value, so a pass clears only the one it served. */
export async function requestWcStockFullPass(): Promise<void> {
  const value = randomUUID()
  await db.setting.upsert({ where: { key: STOCK_FULL_PASS_REQUEST_KEY }, create: { key: STOCK_FULL_PASS_REQUEST_KEY, value }, update: { value } })
}
