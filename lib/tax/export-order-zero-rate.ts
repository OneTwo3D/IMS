import { isStoredUntaxedFee } from '@/lib/domain/accounting/eu-vat-treatment'
import { isStampedGiftCardLine } from '@/lib/domain/accounting/gift-card-lines'
import { isNoTaxType } from '@/lib/domain/accounting/sales-document-tax-types'
import { toIsoCountryCode } from '@/lib/countries'
import { db } from '@/lib/db'
import { nonHandLinkedConnectors, type ShoppingLinkBasis } from '@/lib/domain/sales/imported-woo-link'
import { EXPORT_SHIPPING_ZERO_RATE_TAX_TYPE, pickExportZeroRateFor, salesDestinationCountryText, takesExportZeroRate } from '@/lib/tax/export-shipping-zero-rate'
import { effectiveTaxRateFromComponents } from '@/lib/tax/tax-rate-components'

/**
 * The destination country a sales order's VAT is chosen by: the shipping address, else the billing address, else the company's country (salesDestinationCountryText), as a lower-case ISO-2 code;
 * free text IMS cannot read is returned lower-cased, and the rate choice warns on it.
 */
export async function salesOrderDestinationCountry(shippingAddress: unknown, billingAddress: unknown, client: Pick<typeof db, 'organisation'> = db): Promise<string | null> {
  let raw = salesDestinationCountryText(
    (shippingAddress as { country?: string | null } | null | undefined)?.country,
    (billingAddress as { country?: string | null } | null | undefined)?.country,
  )
  if (!raw) {
    try {
      const org = await client.organisation.findFirst({ select: { country: true } })
      raw = org ? org.country : 'GB'
    } catch { /* Fallback to null — resolver will use order default */ }
  }
  // Normalize free-text country values ("United Kingdom", "UK", "gb") to
  // the lowercase ISO-2 code the resolver compares against.
  return (toIsoCountryCode(raw) ?? raw)?.toLowerCase() || null
}

type ExportOrderLine = { productId?: string | null; taxRateId?: string | null; taxForeign?: unknown; giftCard: boolean | null }

/**
 * THE RATE SHIPPING AND THE ORDER DISCOUNT OF AN EXPORT ORDER TAKE when the order has no VAT of its own to give them (lib/tax/export-shipping-zero-rate.ts). The sales invoice and a refund raised before it has posted both ask here,
 * so they carry the same code. Null (they keep the order default's code, as before) unless ALL of:
 *  - the order has no VAT rate above 0%, and its default rate has no code, or "No VAT";
 *  - there is at least one goods line and every goods line is on zero-rated output. A stored no-tax fee is not a goods line, and neither is a gift card by the order's stamp (`euVatRegimeBasis`, which only a
 *    webshop order and its clone have). So an order of only EXEMPT, gift-card or no-tax lines, or with no lines, is left
 *    alone: nothing on it says its shipping is zero-rated rather than exempt, and the invoice asks the operator for an order VAT rate;
 *  - on an order not imported from the shop, a gift card line with no VAT is not a goods line either (money owed, not goods: lib/tax/manual-order-shipping-rate.ts decides the same on save). A shop order's lines are all counted;
 *  - the destination takes the export zero rate and has no sales rate of its own above 0%.
 */
export async function loadExportOrderZeroRate<L extends ExportOrderLine>(
  client: Pick<typeof db, 'organisation' | 'taxRate'>,
  order: { shippingAddress: unknown; billingAddress: unknown; taxRatePercent: unknown; euVatRegimeBasis: unknown; lines: ReadonlyArray<L>; shoppingLinks: ReadonlyArray<ShoppingLinkBasis> },
  codes: { orderDefaultTaxType: string | null; lineTaxType: (line: L) => string | null | undefined },
): Promise<{ id: string; accountingTaxType: string | null } | null> {
  if (Number(order.taxRatePercent ?? 0) !== 0) return null
  if (codes.orderDefaultTaxType?.trim() && !isNoTaxType(codes.orderDefaultTaxType)) return null
  const imported = nonHandLinkedConnectors(order.shoppingLinks).length > 0
  const goods = order.lines.filter((line) => !isStoredUntaxedFee(line) && !isStampedGiftCardLine(order.euVatRegimeBasis, line) && !(!imported && line.giftCard === true && Number(line.taxForeign ?? 0) === 0))
  if (goods.length === 0 || !goods.every((line) => Number(line.taxForeign ?? 0) === 0 && codes.lineTaxType(line) === EXPORT_SHIPPING_ZERO_RATE_TAX_TYPE)) return null
  const destination = await salesOrderDestinationCountry(order.shippingAddress, order.billingAddress, client)
  if (!destination || !takesExportZeroRate(destination)) return null
  const rows = await client.taxRate.findMany({
    where: {
      active: true,
      usedFor: { in: ['SALES', 'BOTH'] },
      OR: [{ countryCode: { equals: destination, mode: 'insensitive' } }, { accountingTaxType: EXPORT_SHIPPING_ZERO_RATE_TAX_TYPE }],
    },
    select: { id: true, rate: true, accountingTaxType: true, reverseCharge: true, active: true, countryCode: true, usedFor: true, components: { where: { active: true }, select: { name: true, rate: true, compoundOnPrevious: true, sortOrder: true } } },
  })
  return pickExportZeroRateFor(destination, rows.map((r) => ({
    ...r,
    rate: effectiveTaxRateFromComponents(r.components.map((c) => ({ ...c, rate: Number(c.rate) }))) ?? Number(r.rate),
  })))
}
