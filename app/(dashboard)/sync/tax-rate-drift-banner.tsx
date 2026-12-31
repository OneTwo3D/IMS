import Link from 'next/link'
import { AlertTriangle } from 'lucide-react'
import { buttonVariants } from '@/components/ui/button-variants'
import type { CurrentTaxRateDrift } from '@/lib/domain/accounting/tax-rate-drift-status'
import { buildTaxDriftView, type TaxDriftRow } from '@/lib/domain/accounting/tax-rate-drift-view'

function DifferenceTable({ rows, nowHeading, otherHeading }: { rows: TaxDriftRow[]; nowHeading: string; otherHeading: string }) {
  return (
    <div className="overflow-x-auto">
      <table className="w-full text-left text-xs">
        <thead>
          <tr>
            <th className="pr-3 font-medium">Tax rate</th>
            <th className="pr-3 font-medium">What differs</th>
            <th className="pr-3 font-medium">{nowHeading}</th>
            <th className="font-medium">{otherHeading}</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((row, index) => (
            <tr key={index} className="border-t border-amber-200 dark:border-amber-900">
              <td className="pr-3 py-0.5">{row.rate}</td>
              <td className="pr-3 py-0.5">{row.what}</td>
              <td className="pr-3 py-0.5">{row.now}</td>
              <td className="py-0.5">{row.other}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  )
}

/**
 * Sync-dashboard alert from the hourly tax check (0jls5). Says which rate is affected and what differs; a set-up
 * that is not finished is stated as that, not as a rate that differs.
 */
export function TaxRateDriftBanner({ drift }: { drift: CurrentTaxRateDrift }) {
  const view = buildTaxDriftView(drift.byTaxRateId)
  if (view.empty) return null

  return (
    <div className="rounded-md border border-amber-300 bg-amber-50 p-3 text-sm text-amber-950 dark:border-amber-800 dark:bg-amber-950/30 dark:text-amber-100">
      <div className="flex gap-2">
        <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
        <div className="min-w-0 flex-1 space-y-3">
          {view.xero.length > 0 && (
            <div className="space-y-2">
              <p className="font-medium">
                {view.xeroRateCount === 1 ? '1 tax rate differs' : `${view.xeroRateCount} tax rates differ`} from Xero.
              </p>
              <DifferenceTable rows={view.xero} nowHeading="IMS" otherHeading="Xero" />
              {view.invoiceVatRates.length > 0 && (
                <p>
                  Xero works out VAT from its own percentage, so an invoice sent to Xero on {view.invoiceVatRates.join(', ')} would
                  carry Xero&apos;s percentage, not the one in IMS.
                </p>
              )}
            </div>
          )}
          {view.euSetup.length > 0 && (
            <div className="space-y-2">
              <p className="font-medium">
                {view.euSetupRateCount === 1 ? '1 tax rate does' : `${view.euSetupRateCount} tax rates do`} not match the EU tax set-up.
              </p>
              <DifferenceTable rows={view.euSetup} nowHeading="Now" otherHeading="Should be" />
            </div>
          )}
          {view.unexplained.length > 0 && (
            <p>
              Check needed on: {view.unexplained.join(', ')}. What differs is shown after the next hourly check.
            </p>
          )}
          {view.euSetupOff && (
            <p>The EU IOSS/VOEC tax set-up is not switched on yet, so tax rates are not checked against it.</p>
          )}
          {view.shopLinks && (
            <div className="space-y-2">
              <p>
                Some of the shop&apos;s tax rates are not linked correctly for the EU tax set-up. No VAT percentage differs here.
                To fix it, open the shop tax rates, match each one to the right IMS tax rate, then confirm the matches (administrators only).
              </p>
              <Link href="/sync?connector=woocommerce&show=shop-tax-rates" className={buttonVariants({ variant: 'outline', size: 'sm' })}>
                Open shop tax rates
              </Link>
            </div>
          )}
          {(view.xero.length > 0 || view.euSetup.length > 0 || view.unexplained.length > 0) && (
            <Link href="/settings/accounting?tab=tax" className={buttonVariants({ variant: 'outline', size: 'sm' })}>
              Review VAT rates
            </Link>
          )}
        </div>
      </div>
    </div>
  )
}
