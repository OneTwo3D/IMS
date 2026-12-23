/**
 * Three WooCommerce orders that were refused for a few pennies, reduced to their money (no customer data). Amounts are [net, tax] at 20%.
 *  186236: lines incl. tax 95.25, store credit 4.69, total 90.57 (0.01 HIGHER than lines less credit).
 *  186232: EUR, eight product lines, a fee and shipping, total 0.03 BELOW the components.
 *  186243: three lines, total 0.01 below.
 */
export type RoundingOrder = {
  number: string
  currency: string
  products: Array<[string, string]>
  fee?: [string, string]
  shipping?: [string, string]
  credits?: Array<[string, string]>
  total: string
}

export const ORDER_186236: RoundingOrder = {
  number: '186236', currency: 'GBP', products: [['66.67', '13.33'], ['12.71', '2.54']], credits: [['3.91', '0.78']], total: '90.57',
}
export const ORDER_186232: RoundingOrder = {
  number: '186232', currency: 'EUR',
  products: [['50.00', '10.00'], ['60.00', '12.00'], ['70.00', '14.00'], ['40.00', '8.00'], ['30.00', '6.00'], ['20.00', '4.00'], ['80.00', '16.00'], ['90.00', '18.00']],
  fee: ['5.00', '1.00'], shipping: ['44.70', '8.94'], total: '587.61',
}
export const ORDER_186243: RoundingOrder = {
  number: '186243', currency: 'GBP', products: [['10.00', '2.00'], ['10.00', '2.00'], ['5.63', '1.13']], total: '30.75',
}

const ADDRESS = { first_name: 'A', last_name: 'B', company: '', address_1: '1 St', address_2: '', city: 'Leeds', state: '', postcode: 'LS1 1AA', country: 'GB', email: 'a@b.c', phone: '' }
const sum = (values: string[]) => values.reduce((a, v) => a + Math.round(Number(v) * 100), 0) / 100

/** The WooCommerce REST shape of one of the orders above. */
export function wcRoundingPayload(o: RoundingOrder, ids: { externalId: number; wcRateId: number; skus?: string[]; invoiceNumber?: string | null; datePaid?: string | null }) {
  const credits = o.credits ?? []
  const creditTotal = sum(credits.flat()).toFixed(2)
  const all = [...o.products, ...(o.fee ? [o.fee] : []), ...(o.shipping ? [o.shipping] : [])]
  const totalTax = sum(all.map((l) => l[1])).toFixed(2)
  const tax = (amount: string) => [{ id: ids.wcRateId, total: amount }]
  return {
    id: ids.externalId, number: String(ids.externalId), order_key: `wc_order_${ids.externalId}`, status: 'processing', currency: o.currency,
    prices_include_tax: false, customer_note: '', customer_id: 0, payment_method: 'bacs', payment_method_title: 'Bank', transaction_id: '',
    date_paid_gmt: ids.datePaid ?? null, date_created: '2026-11-02T09:00:00', date_created_gmt: '2026-11-02T09:00:00',
    date_modified: '2026-11-02T09:00:00', date_modified_gmt: '2026-11-02T09:00:00',
    billing: ADDRESS, shipping: ADDRESS,
    meta_data: [
      ...(ids.invoiceNumber === null ? [] : [{ id: 4, key: '_wcpdf_invoice_number', value: ids.invoiceNumber ?? `INV-${ids.externalId}` }]),
      ...(credits.length ? [{ id: 5, key: 'smart_coupons_contribution', value: JSON.stringify(Object.fromEntries(credits.map((c, i) => [`sc${i}`, sum(c).toFixed(2)]))) }] : []),
    ],
    line_items: o.products.map(([net, lineTax], i) => ({
      id: i + 1, name: `Item ${i + 1}`, product_id: i + 1, variation_id: 0, quantity: 1, tax_class: '', subtotal: net, subtotal_tax: lineTax,
      total: net, total_tax: lineTax, sku: ids.skus?.[i] ?? `NOSKU-${ids.externalId}-${i}`, price: Number(net), taxes: tax(lineTax), meta_data: [],
    })),
    coupon_lines: credits.map(([net, lineTax], i) => ({ id: 40 + i, code: `sc${i}`, discount: net, discount_tax: lineTax, meta_data: [{ id: 9 + i, key: 'coupon_info', value: JSON.stringify([1 + i, `sc${i}`, 'smart_coupon', '50']) }] })),
    fee_lines: o.fee ? [{ id: 100, name: 'Handling', total: o.fee[0], total_tax: o.fee[1], taxes: tax(o.fee[1]), tax_class: '', tax_status: 'taxable', meta_data: [] }] : [],
    shipping_lines: o.shipping ? [{ id: 200, method_id: 'flat_rate', method_title: 'Post', total: o.shipping[0], total_tax: o.shipping[1], taxes: tax(o.shipping[1]), meta_data: [] }] : [],
    refunds: [],
    tax_lines: [{ id: 21, rate_code: 'GB-VAT-1', rate_id: ids.wcRateId, label: 'VAT', compound: false, tax_total: (sum([totalTax, o.shipping ? `-${o.shipping[1]}` : '0'])).toFixed(2), shipping_tax_total: o.shipping?.[1] ?? '0.00', meta_data: [] }],
    total: o.total, total_tax: totalTax, discount_total: sum(credits.map((c) => c[0])).toFixed(2), discount_tax: sum(credits.map((c) => c[1])).toFixed(2),
    shipping_total: o.shipping?.[0] ?? '0.00', shipping_tax: o.shipping?.[1] ?? '0.00', _creditTotal: creditTotal,
  }
}
