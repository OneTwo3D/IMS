import type { Metadata } from 'next'
import { notFound } from 'next/navigation'

import { getCurrencies } from '@/app/actions/currencies'
import { getCustomers } from '@/app/actions/customers'
import { AccessDenied } from '@/components/auth/access-denied'
import { authorizePage } from '@/lib/auth/server'
import { db } from '@/lib/db'
import { isCartEngineEnabled, isDutyConfigStored, readDutyConfig, readStoredEuFeeSettings } from '@/lib/domain/cart/settings'

import { CartQuoteClient } from './cart-quote-client'

export const metadata: Metadata = { title: 'Cart test quote' }
export const dynamic = 'force-dynamic'

/** What the new cart engine would charge for a basket staff type in. Not found while `cart_engine_enabled` is off. */
export default async function CartQuotePage() {
  // A switch that cannot be read is off.
  if (!(await isCartEngineEnabled().catch(() => false))) notFound()
  const gate = await authorizePage('sales.create')
  if (!gate.authorized) return <AccessDenied permission={gate.permission} />
  const [customers, currencies, taxRates, storedDuty, euFees] = await Promise.all([getCustomers(), getCurrencies(true), db.taxRate.findMany({ select: { id: true, name: true } }), isDutyConfigStored(), readStoredEuFeeSettings()])

  // A stored value that cannot be read leaves a quote without duty settings: said here, as the quote itself only says they are missing.
  const dutyUnreadable = storedDuty && (await readDutyConfig().then(() => false, () => true))

  return (
    <div className="space-y-4">
      <p className="text-sm text-muted-foreground">
        Enter a basket to see what the new cart engine would charge. With typed values nothing is saved: no order, no quote, no log entry. Discount rules, coupons, customer roles,
        the catalogue and store-credit balances are read from the connected shop. Shipping prices and the duty quote are test values you type, or asked from
        Calcurates and Dutify: then the delivery address is sent to Calcurates, and the goods, their value, the shipping price and the destination country and state to Dutify,
        which bills each request. The day&apos;s count of requests to each is saved, and Dutify&apos;s answers are kept for a day. The business identifier check
        is a test value you type: no number is sent to VIES or EOS from this page. Typed duty is worked out with test settings (delivered duty paid to Switzerland and the United States, by courier, handling
        included, exported from Great Britain). With typed values, EU fees are at their defaults.{' '}
        {dutyUnreadable
          ? 'With Calcurates and Dutify, the stored duty settings cannot be read, so a quote that needs them is incomplete.'
          : storedDuty
          ? 'With Calcurates and Dutify, duty is worked out with the stored duty settings.'
          : 'With Calcurates and Dutify, duty is worked out with the same test settings, because no duty settings are stored.'}
        {' '}
        {euFees.state === 'stored'
          ? 'With Calcurates and Dutify, EU fees are worked out with the stored EU fee settings.'
          : euFees.state === 'unreadable'
          ? 'With Calcurates and Dutify, the stored EU fee settings cannot be read, so a quote that needs them is incomplete.'
          : 'With Calcurates and Dutify, no EU fee settings are stored, so a quote that needs them is incomplete.'}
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
