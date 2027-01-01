'use client'

import { useState } from 'react'
import Link from 'next/link'
import { ChevronLeft, Pencil } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Card } from '@/components/ui/card'
import { StatusBadge } from '@/components/ui/status-badge'
import { Table, TableHeader, TableBody, TableRow, TableHead, TableCell } from '@/components/ui/table'
import { useBaseCurrency } from '@/components/providers/base-currency-provider'
import { useFormatDateTime } from '@/components/providers/timezone-provider'
import { formatCountryDisplay } from '@/lib/countries'
import { formatMoney } from '@/lib/utils'
import type { SupplierRow } from '@/app/actions/suppliers'
import type { PoRow } from '@/app/actions/purchase-orders'
import type { TaxRateRow } from '@/app/actions/settings'
import type { CurrencyRow } from '@/app/actions/currencies'
import { SupplierFormDialog } from '../suppliers-client'

type Props = {
  supplier: SupplierRow
  /** The newest purchase orders, at most 20; costs are already withheld by the server when the role may not see them. */
  orders: PoRow[]
  taxRates: TaxRateRow[]
  currencies: CurrencyRow[]
  canEdit: boolean
  canSeeCosts: boolean
}

function Detail({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div>
      <dt className="text-xs text-muted-foreground">{label}</dt>
      <dd>{children || '—'}</dd>
    </div>
  )
}

export function SupplierDetailClient({ supplier, orders, taxRates, currencies, canEdit, canSeeCosts }: Props) {
  const baseCurrency = useBaseCurrency()
  const formatDateTime = useFormatDateTime()
  const [editing, setEditing] = useState(false)
  const address = [supplier.addressLine1, supplier.addressLine2, supplier.city, supplier.county, supplier.postcode, supplier.country ? formatCountryDisplay(supplier.country) : null]
    .filter(Boolean).join(', ')
  const money = (value: number, code: string) => {
    if (code === baseCurrency.code) return formatMoney(value, baseCurrency.symbol, baseCurrency.symbolPosition)
    const currency = currencies.find((c) => c.code === code)
    return currency ? formatMoney(value, currency.symbol, currency.symbolPosition) : `${code} ${value.toFixed(2)}`
  }

  return (
    <div className="space-y-4 max-w-5xl">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <Link href="/purchase-orders/suppliers" aria-label="Back to suppliers" className="inline-flex h-6 w-6 items-center justify-center text-muted-foreground hover:text-foreground">
            <ChevronLeft className="h-4 w-4" />
          </Link>
          <h2 className="text-2xl font-semibold">{supplier.name}</h2>
          {!supplier.active && <span className="rounded-full bg-neutral-soft px-2 py-0.5 text-xs font-medium text-neutral-ink">Inactive</span>}
        </div>
        {canEdit && (
          <Button size="sm" onClick={() => setEditing(true)}>
            <Pencil className="h-3.5 w-3.5 mr-1" />Edit
          </Button>
        )}
      </div>

      <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
        <Card className="p-5">
          <h3 className="text-sm font-semibold mb-3">Contact</h3>
          <dl className="space-y-2 text-sm">
            <Detail label="Contact name">{supplier.contactName}</Detail>
            <Detail label="Email">{supplier.email && <a href={`mailto:${supplier.email}`} className="text-primary underline underline-offset-2">{supplier.email}</a>}</Detail>
            <Detail label="Phone">{supplier.phone && <a href={`tel:${supplier.phone.replace(/\s+/g, '')}`} className="text-primary underline underline-offset-2">{supplier.phone}</a>}</Detail>
            <Detail label="Address">{address}</Detail>
          </dl>
        </Card>
        <Card className="p-5">
          <h3 className="text-sm font-semibold mb-3">Details</h3>
          <dl className="grid grid-cols-1 sm:grid-cols-2 gap-2 text-sm">
            <Detail label="Currency">{supplier.currency}</Detail>
            <Detail label="Default VAT rate">{supplier.taxRateName}</Detail>
            <Detail label="VAT number">{supplier.vatNumber}</Detail>
            <Detail label="Account number">{supplier.accountNumber}</Detail>
            <Detail label="Payment terms">{supplier.paymentTermsDays != null ? `${supplier.paymentTermsDays} days` : null}</Detail>
            <Detail label="Prepaid / deposit supplier">{supplier.prepaid ? 'Yes' : 'No'}</Detail>
            <Detail label="Delivery time">
              {supplier.manualDeliveryDays != null
                ? `${supplier.manualDeliveryDays} days (manual)`
                : supplier.avgDeliveryDays != null ? `${supplier.avgDeliveryDays} days (average of ${supplier.avgDeliveryDaysCount})` : null}
            </Detail>
            <Detail label="Notes">{supplier.notes}</Detail>
          </dl>
        </Card>
      </div>

      <Card className="p-5">
        <h3 className="text-sm font-semibold mb-3">Recent purchase orders</h3>
        {orders.length === 0 ? (
          <p className="text-sm text-muted-foreground text-center py-6">No purchase orders for this supplier.</p>
        ) : (
          <Table className="min-w-[500px]">
            <TableHeader className="bg-muted/50">
              <TableRow>
                <TableHead className="px-4 text-xs">Reference</TableHead>
                <TableHead className="px-4 text-xs">Created</TableHead>
                <TableHead className="px-4 text-xs">Status</TableHead>
                {canSeeCosts && <TableHead className="px-4 text-xs text-right">Total</TableHead>}
              </TableRow>
            </TableHeader>
            <TableBody>
              {orders.map((po) => (
                <TableRow key={po.id}>
                  <TableCell className="px-4 font-medium">
                    <Link href={`/purchase-orders/${po.id}`} className="text-primary hover:underline">{po.reference}</Link>
                  </TableCell>
                  <TableCell className="px-4 text-xs text-muted-foreground">{formatDateTime(po.createdAt, { day: 'numeric', month: 'short', year: 'numeric' })}</TableCell>
                  <TableCell className="px-4"><StatusBadge domain="purchaseOrder" status={po.status} size="sm" /></TableCell>
                  {canSeeCosts && <TableCell className="px-4 text-right text-xs tabular-nums">{money(po.totalForeign, po.currency)}</TableCell>}
                </TableRow>
              ))}
            </TableBody>
          </Table>
        )}
      </Card>

      {editing && (
        <SupplierFormDialog
          supplier={supplier}
          taxRates={taxRates}
          currencies={currencies}
          baseCurrencyCode={baseCurrency.code}
          baseCurrencySymbol={baseCurrency.symbol}
          onClose={() => setEditing(false)}
        />
      )}
    </div>
  )
}
