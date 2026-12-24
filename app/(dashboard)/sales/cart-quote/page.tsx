import type { Metadata } from 'next'
import { notFound } from 'next/navigation'

import { getCurrencies } from '@/app/actions/currencies'
import { getCustomers } from '@/app/actions/customers'
import { AccessDenied } from '@/components/auth/access-denied'
import { authorizePage } from '@/lib/auth/server'
import { db } from '@/lib/db'
import { isCartEngineEnabled } from '@/lib/domain/cart/settings'

import { CartQuoteClient } from './cart-quote-client'

export const metadata: Metadata = { title: 'Cart test quote' }
export const dynamic = 'force-dynamic'

/** What the new cart engine would charge for a basket staff type in. Not found while `cart_engine_enabled` is off. */
export default async function CartQuotePage() {
  // A switch that cannot be read is off.
  if (!(await isCartEngineEnabled().catch(() => false))) notFound()
  const gate = await authorizePage('sales.create')
  if (!gate.authorized) return <AccessDenied permission={gate.permission} />
  const [customers, currencies, taxRates] = await Promise.all([getCustomers(), getCurrencies(true), db.taxRate.findMany({ select: { id: true, name: true } })])

  return (
    <div className="space-y-4">
      <p className="text-sm text-muted-foreground">
        Enter a basket to see what the new cart engine would charge. With typed prices nothing is saved: no order, no quote, no log entry. Discount rules, coupons, customer roles,
        the catalogue and store-credit balances are read from the connected shop. Shipping prices are test values you type, or asked from Calcurates: then
        the delivery address is sent to Calcurates and the day&apos;s count of requests is saved. The duty quote and the business identifier check are test values
        you type; duty is worked out with test settings too (delivered duty paid to Switzerland and the United States, by courier, handling included, exported
        from Great Britain, EU fees at their defaults).
      </p>
      <CartQuoteClient
        customers={customers.map((c) => ({
          id: c.id, name: c.company ? `${c.fullName} (${c.company})` : c.fullName, company: c.company, taxNumber: c.taxNumber,
          shippingAddress: c.shippingAddress, billingAddress: c.billingAddress,
        }))}
        currencies={currencies.map(({ code, name }) => ({ code, name }))}
        taxRateNames={Object.fromEntries(taxRates.map(({ id, name }) => [id, name]))}
      />
    </div>
  )
}
