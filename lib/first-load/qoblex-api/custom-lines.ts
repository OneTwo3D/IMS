/**
 * PURE reading of a Qoblex goods purchase order's `custom_lines` (shipping, discount) and of its order total. Used by the first load (native.ts) and by the daily
 * delta copy (lib/qoblex-delta), so both carry the same amount and refuse the same facts. Qoblex's order total is its product lines plus these lines.
 *
 * IMS carries their NET amount as one non-vatable, BY_VALUE additional cost on the order. Anything that cannot be carried that way is named, never dropped.
 */
import { D } from '../money'

export interface ApiCustomLine { id?: number | null; name?: string | null; quantity?: number | null; price?: number | null; discount?: number | null; type?: string | null }

export interface OrderAmountsSource {
  is_tax_inclusive?: boolean | null
  tax_total?: number | null
  /** In the ACCOUNT's base currency, whatever the order's currency; every other amount of the order is in the order's own currency. */
  total?: number | null
  /** Units of the order's currency per one unit of the base currency, as Qoblex applied it; 1 on a base-currency order. */
  currency_exchange_rate?: number | null
  line_items?: ReadonlyArray<{ quantity?: number | null; price?: number | null; discount?: number | null }> | null
  custom_lines?: ApiCustomLine[] | null
}

export type CustomLineRefusal = 'CustomLineAmountUnknown' | 'CustomLineTypeUnknown' | 'CustomLinesTaxed' | 'CustomLinesNetNotPositive'

export type OrderCost =
  | { kind: 'none' }
  /** `amount` is a plain decimal string with at most 4 places, above zero. */
  | { kind: 'cost'; amount: string; description: string; shipping: boolean }
  | { kind: 'refused'; code: CustomLineRefusal; reason: string }

const SHIPPING_NAME = /shipping|freight|carriage|delivery|postage|courier/i

const finite = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value)

/** quantity x price less the line's percentage discount, to 4 places; null when the quantity or price is not a number (unknown is never zero). */
function lineAmount(line: { quantity?: number | null; price?: number | null; discount?: number | null }) {
  if (!finite(line.quantity) || !finite(line.price)) return null
  const discount = finite(line.discount) ? line.discount : 0
  return new D(line.quantity).mul(new D(line.price)).mul(new D(100).sub(new D(discount))).div(new D(100)).toDecimalPlaces(4, D.ROUND_HALF_UP)
}

const money = (value: InstanceType<typeof D>): string => (value.decimalPlaces() > 2 ? value.toFixed() : value.toFixed(2))

/** The custom lines' net amount whatever their tax or type, to compare with what IMS holds; null when a line has no numeric price or quantity. */
export function customLinesNet(order: Pick<OrderAmountsSource, 'custom_lines'>): number | null {
  let net = new D(0)
  for (const line of order.custom_lines ?? []) {
    const amount = lineAmount(line)
    if (amount === null) return null
    net = net.add(amount)
  }
  return net.toNumber()
}

export function orderCost(order: OrderAmountsSource): OrderCost {
  const lines: Array<{ name: string; amount: InstanceType<typeof D> }> = []
  for (const line of order.custom_lines ?? []) {
    const name = typeof line.name === 'string' && line.name.trim() !== '' ? line.name.trim().replace(/\s+/g, ' ') : 'Additional cost'
    const amount = lineAmount(line)
    if (amount === null) return { kind: 'refused', code: 'CustomLineAmountUnknown', reason: `cost line ${JSON.stringify(name)} has no numeric price or quantity: an unknown amount is not a zero cost` }
    if (line.type !== 'LandedCost') return { kind: 'refused', code: 'CustomLineTypeUnknown', reason: `unrecognised cost line type ${JSON.stringify(line.type ?? null)}` }
    if (!amount.isZero()) lines.push({ name, amount })
  }
  // Lines that are all zero carry no money: nothing is lost by leaving them out.
  if (lines.length === 0) return { kind: 'none' }
  // Only a known zero is tax-free. Qoblex states tax for the whole order, so on a taxed order it cannot be shown that the cost lines are untaxed.
  if (order.tax_total !== 0) return { kind: 'refused', code: 'CustomLinesTaxed', reason: 'the order has cost lines and its tax total is not zero: the cost lines may carry tax, which IMS cannot take from them' }
  const net = lines.reduce((total, line) => total.add(line.amount), new D(0))
  if (net.lte(0)) return { kind: 'refused', code: 'CustomLinesNetNotPositive', reason: `the order's cost lines net to ${money(net)}: IMS carries only a cost above zero` }
  const charges = lines.filter((line) => line.amount.gt(0))
  const credits = lines.filter((line) => line.amount.lt(0))
  // One charge and nothing against it reads as its own name; otherwise each amount is shown, so the net can be traced.
  const description = charges.length === 1 && credits.length === 0
    ? charges[0]!.name
    // wms-connector-boundary-ok: 2026-12-23: joins the cost line names of one purchase order for its description, spells no connector id.
    : charges.map((line) => `${line.name} ${money(line.amount)}`).join(' + ') + credits.map((line) => ` less ${line.name.toLowerCase()} ${money(line.amount.abs())}`).join('')
  return { kind: 'cost', amount: net.toFixed(), description, shipping: charges.every((line) => SHIPPING_NAME.test(line.name)) }
}

/** Qoblex's order total in the ORDER's currency; null when Qoblex gives no total or no usable rate. */
export function orderTotalForeign(order: Pick<OrderAmountsSource, 'total' | 'currency_exchange_rate'>): number | null {
  if (!finite(order.total) || !finite(order.currency_exchange_rate) || order.currency_exchange_rate <= 0) return null
  return new D(order.total).mul(new D(order.currency_exchange_rate)).toDecimalPlaces(4, D.ROUND_HALF_UP).toNumber()
}

/**
 * Qoblex's order total against what is read from it: product lines at the ordered quantity, plus the custom lines, plus the order's tax when prices exclude it.
 * A difference means the order holds an amount that is not being carried. `unchecked` when Qoblex gives no total, no rate to read it with, or a line cannot be read (refused elsewhere).
 */
export function orderTotalCheck(order: OrderAmountsSource): { kind: 'ok' | 'unchecked' } | { kind: 'differs'; total: string; read: string } {
  const total = orderTotalForeign(order)
  if (total === null) return { kind: 'unchecked' }
  const lines = [...(order.line_items ?? []), ...(order.custom_lines ?? [])]
  let read = new D(0)
  for (const line of lines) {
    const amount = lineAmount(line)
    if (amount === null) return { kind: 'unchecked' }
    read = read.add(amount)
  }
  if (order.is_tax_inclusive !== true && finite(order.tax_total)) read = read.add(new D(order.tax_total))
  // A cent, plus half a cent per line: Qoblex may round each line to the cent.
  return new D(total).sub(read).abs().lte(new D('0.01').add(new D('0.005').mul(new D(lines.length))))
    ? { kind: 'ok' }
    : { kind: 'differs', total: money(new D(total)), read: money(read) }
}
