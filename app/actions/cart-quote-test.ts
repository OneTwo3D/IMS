'use server'

import { notFound } from 'next/navigation'

import { requirePermission } from '@/lib/auth/server'
import { isCartEngineEnabled } from '@/lib/domain/cart/settings'
import type { Quote, QuoteInput } from '@/lib/domain/cart/quote/types'
import { cartTestRequestSchema, runCartTestQuote, type CartTestOptions } from '@/lib/domain/cart/test-quote'

/**
 * The staff test quote of the cart engine. Writes nothing and logs nothing: a basket can hold coupon codes and an address. What it throws says
 * nothing of the request or of a cause.
 */
export async function runTestQuote(input: Omit<QuoteInput, 'pricedAt'>, options: CartTestOptions): Promise<Quote> {
  await requirePermission('sales.create')
  // A switch that cannot be read is off, and nothing of why reaches the browser.
  if (!(await isCartEngineEnabled().catch(() => false))) notFound()
  const request = cartTestRequestSchema.safeParse({ input, options })
  if (!request.success) throw new Error('Invalid quote request')
  if (request.data.options.providers === 'live') throw new Error('Live providers are not built yet')
  try {
    // Priced at the server's time: a browser's clock would select other rules and rates.
    return await runCartTestQuote({ ...request.data.input, pricedAt: new Date().toISOString() }, request.data.options)
  } catch {
    throw new Error('The quote could not be calculated')
  }
}
