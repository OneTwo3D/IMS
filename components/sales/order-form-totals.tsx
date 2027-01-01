import type { ReactNode } from 'react'

/** One VAT row per rate that has VAT, negative amounts (a credit line) included, so the rows add up to the total. */
export function vatRowsOf(vatByRate: ReadonlyMap<number, number>): Array<{ rate: number; amount: number }> {
  return Array.from(vatByRate.entries()).filter(([, amount]) => Math.abs(amount) > 0.005).sort(([a], [b]) => b - a).map(([rate, amount]) => ({ rate, amount }))
}

export type OrderFormTotalsProps = {
  money: (amount: number) => string
  pricesIncludeVat: boolean
  /** Quantity times unit price over all lines, before any discount, as the prices are entered. */
  subtotal: number
  lineDiscounts: number
  orderDiscount: number
  /** The order discount field. */
  orderDiscountInput: ReactNode
  orderDiscountProblem?: string
  shipping: number
  fees: number
  vatRows: ReadonlyArray<{ rate: number; amount: number }>
  total: number
  /** Shown after the total: the total in the base currency. */
  totalNote?: ReactNode
}

/**
 * The money rows of the order form. Each amount is applied once, so the rows above Total add up to it. With prices that
 * include VAT the VAT is part of the rows already, so it is listed under the total ("of which"), as the order page does.
 */
export function OrderFormTotals(props: OrderFormTotalsProps) {
  const { money, pricesIncludeVat } = props
  const vat = props.vatRows.map(({ rate, amount }) => (
    <div key={rate} className={`flex justify-between gap-4 text-muted-foreground${pricesIncludeVat ? ' text-xs' : ''}`}>
      <span>{pricesIncludeVat ? 'of which ' : ''}VAT @ {Number((rate * 100).toFixed(2))}%</span>
      <span className="font-mono">{money(amount)}</span>
    </div>
  ))
  const row = (label: string, amount: number, className = 'text-muted-foreground') => (
    <div className={`flex justify-between gap-4 ${className}`}>
      <span>{label}</span>
      <span className="font-mono">{money(amount)}</span>
    </div>
  )
  return (
    <>
      {row(`Subtotal${pricesIncludeVat ? '' : ' (net)'}`, props.subtotal)}
      {props.lineDiscounts > 0 && row('Line discounts', -props.lineDiscounts, 'text-destructive')}
      <div className="flex justify-between items-center text-muted-foreground">
        <span>Order Discount</span>
        <div className="flex items-center gap-1.5">
          {props.orderDiscountInput}
          {props.orderDiscount > 0 && <span className="font-mono text-destructive text-xs">{money(-props.orderDiscount)}</span>}
        </div>
      </div>
      {props.orderDiscountProblem !== undefined && (
        <p className="text-xs text-destructive max-w-72 sm:ml-auto" data-testid="discount-unreadable">{props.orderDiscountProblem}</p>
      )}
      {props.shipping > 0 && row('Shipping', props.shipping)}
      {props.fees > 0 && row('Fees', props.fees)}
      {!pricesIncludeVat && vat}
      <div className="flex justify-between font-medium border-t pt-1">
        <span>Total</span>
        <span className="font-mono">{money(props.total)}{props.totalNote}</span>
      </div>
      {pricesIncludeVat && vat}
    </>
  )
}
