'use server'

import { notFound } from 'next/navigation'
import { z } from 'zod'

import { requirePermission } from '@/lib/auth/server'
import { db } from '@/lib/db'
import {
  connectedShopSettingsSources, readComparisonOrder, readComparisonSummary, readShopSettingsCheck,
  type ComparisonOrderView, type ComparisonSummaryView, type ShopSettingsCheck,
} from '@/lib/domain/cart/comparison/report'
import { isCartEngineEnabled } from '@/lib/domain/cart/settings'

/**
 * The cart comparison report. Read only: nothing here writes, starts a run or marks a failure, and no answer holds a name, an address, an e-mail
 * or a coupon code. What it throws says nothing of a cause.
 */

async function allowed(): Promise<void> {
  await requirePermission('sales')
  // A switch that cannot be read is off, and nothing of why reaches the browser.
  if (!(await isCartEngineEnabled().catch(() => false))) notFound()
}

async function reading<T>(read: () => Promise<T>): Promise<T> {
  try {
    return await read()
  } catch {
    throw new Error('The comparison could not be read')
  }
}

export async function getCartComparisonSummary(): Promise<ComparisonSummaryView> {
  await allowed()
  return reading(() => readComparisonSummary(db, new Date()))
}

const orderId = z.string().min(1).max(64)

export async function getCartComparisonOrder(salesOrderId: string): Promise<ComparisonOrderView> {
  await allowed()
  const parsed = orderId.safeParse(salesOrderId)
  if (!parsed.success) throw new Error('Invalid request')
  const view = await reading(() => readComparisonOrder(db, parsed.data))
  if (!view) notFound()
  return view
}

/** Asks the shop, GET requests only: run when a person presses the button, never when the page opens. */
export async function checkCartShopSettings(): Promise<ShopSettingsCheck> {
  await allowed()
  return reading(() => readShopSettingsCheck(connectedShopSettingsSources(db, new Date())))
}
