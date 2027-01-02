/**
 * THE VAT RATE A NEW SALES ORDER IN THE FORM STARTS WITH, when nobody has chosen one. Pure and client-safe. It adds no VAT rule: the lines
 * are already rated by the shared picker, and the order's rate is the one the shipping rule (lib/tax/manual-order-shipping-rate.ts, which the
 * server runs on save) would take from those goods. Saving derives it itself only when shipping is charged, so without shipping the form sends it.
 */
import { previewShippingRate, type ShippingRateCandidate } from '@/lib/tax/manual-order-shipping-rate'

export type OrderFormVatDefault =
  /** Every charged product is on this one rate: it is the order's rate. */
  | { kind: 'goods-rate'; taxRateId: string; name: string; rate: number }
  /** A zero-rated export: the server's export rule codes the order without an order rate. */
  | { kind: 'export' }
  /** The products do not give one rate (different rates, a line without one, reverse charge): it is not guessed. */
  | { kind: 'choose' }
  | { kind: 'no-lines' }

export function orderFormVatDefault(args: {
  lines: ReadonlyArray<{ charged: boolean; taxRateId: string | null; rate: number; giftCard?: boolean }>
  rates: ReadonlyArray<ShippingRateCandidate>
  destinationCountry: string | null
}): OrderFormVatDefault {
  if (args.lines.length === 0) return { kind: 'no-lines' }
  // Before any price is typed nothing is charged yet: every line then counts.
  const lines = args.lines.some((l) => l.charged) ? args.lines : args.lines.map((l) => ({ ...l, charged: true }))
  // Asked as though shipping were charged: that is when the shared rule answers.
  const decision = previewShippingRate({ lines, rates: args.rates, destinationCountry: args.destinationCountry, shippingAmount: 1 })
  if (decision.kind === 'goods-rate') return decision
  if (decision.kind === 'not-needed' && decision.exportCovered) return { kind: 'export' }
  return { kind: 'choose' }
}

/**
 * Whether VAT rates chosen by hand on a new order go back to automatic: the destination country moved, or another customer replaced one already
 * chosen (a rate such as reverse charge belongs to the customer). An edit or a copy keeps what it has.
 */
export function vatPicksNoLongerHold(args: { fresh: boolean; previousCustomerId: string; nextCustomerId: string; previousDestination: string | null; nextDestination: string | null }): boolean {
  if (!args.fresh) return false
  return args.previousDestination !== args.nextDestination || (args.previousCustomerId !== '' && args.previousCustomerId !== args.nextCustomerId)
}
