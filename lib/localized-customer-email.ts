/**
 * THE ORDER E-MAILS IN THE ORDER'S LANGUAGE (`customer_language_enabled`): what lib/order-email.ts hands to the renderer in lib/domain/shop-emails.
 * The shop's name, legal footer and allowed link hosts are read here; the words, figures and layout are the renderer's.
 */
import { db } from '@/lib/db'
import type { Branding } from '@/lib/pdf'
import { toIsoCountryCode } from '@/lib/countries'
import { customerLineText } from '@/lib/domain/sales/line-wording'
import { currencyMinorUnits, toDecimal } from '@/lib/domain/math/decimal'
import { assertAllowedLink } from '@/lib/domain/shop-emails/layout'
import { countryNameIn, resolveShopLanguage, translator, type ShopLanguage } from '@/lib/domain/shop-emails/locale'
import { renderShopEmail, type EmailShop, type RenderedEmail } from '@/lib/domain/shop-emails/render'
import type { EmailData, EmailKind } from '@/lib/domain/shop-emails/templates'
import type { OrderConfirmationData } from '@/lib/domain/shop-emails/templates/order-confirmation'
import { orderDocumentMoney, type OrderDocumentMoneyInput } from '@/lib/pdf-order-money'
import { getSettingValue } from '@/lib/settings-store'
import { TRACKING_LINK_HOSTS } from '@/lib/tracking'

/** The host of the shop's own address, or none when it is not set or not a URL. */
async function shopHost(): Promise<string[]> {
  try {
    const url = await getSettingValue('wc_url')
    return url ? [new URL(url).host] : []
  } catch {
    return []
  }
}

async function emailShop(language: ShopLanguage, branding: Branding): Promise<EmailShop> {
  const [org, fromName] = await Promise.all([
    db.organisation.findFirst(),
    db.setting.findUnique({ where: { key: 'email_from_name' } }),
  ])
  const t = translator(language)
  const country = org?.country ? countryNameIn(toIsoCountryCode(org.country) ?? org.country, language) : ''
  const address = [org?.addressLine1, org?.addressLine2, [org?.city, org?.postcode].filter(Boolean).join(' '), country].filter(Boolean).join(', ')
  const numbers = [
    branding.companyNumber ? t('doc.companyNumber', { number: branding.companyNumber }) : '',
    branding.vatNumber ? t('doc.vatNumber', { number: branding.vatNumber }) : '',
  ].filter(Boolean).join(', ')
  return {
    name: fromName?.value || branding.companyName,
    legalFooter: [[branding.legalName, address].filter(Boolean).join(', '), numbers, [branding.phone, branding.email].filter(Boolean).join(' · ')].filter(Boolean),
    allowedLinkHosts: [...await shopHost(), ...TRACKING_LINK_HOSTS],
    primaryColor: branding.primaryColor,
  }
}

/** The link, or null when the renderer would refuse it: the e-mail then goes without that button, never not at all. */
function allowedLink(url: string | null | undefined, hosts: readonly string[]): string | null {
  if (!url) return null
  try {
    assertAllowedLink(url, hosts)
    return url
  } catch (error) {
    console.warn('Customer e-mail: a link was left out:', error instanceof Error ? error.message : error)
    return null
  }
}

export async function renderCustomerEmail<Kind extends EmailKind>(kind: Kind, language: string | null, data: EmailData<Kind>, branding: Branding): Promise<RenderedEmail> {
  const shop = await emailShop(resolveShopLanguage(language), branding)
  const linked = data as EmailData<Kind> & { tracking?: { url?: string | null }[]; orderUrl?: string | null }
  const safe = {
    ...linked,
    ...(linked.tracking ? { tracking: linked.tracking.map((parcel) => ({ ...parcel, url: allowedLink(parcel.url, shop.allowedLinkHosts) })) } : {}),
    orderUrl: allowedLink(linked.orderUrl, shop.allowedLinkHosts),
  }
  return renderShopEmail(kind, language, safe, shop)
}

export function itemsOf(lines: ReadonlyArray<{ description: string; customerDescription?: string | null; sku: string | null; qty: unknown }>): { name: string; quantity: string }[] {
  return lines.map((line) => ({ name: `${customerLineText(line)}${line.sku ? ` (${line.sku})` : ''}`, quantity: String(Number(line.qty)) }))
}

export function deliveryAddressOf(address: Record<string, string> | null): { deliveryAddress: string[]; deliveryCountry: string | null } {
  if (!address) return { deliveryAddress: [], deliveryCountry: null }
  return {
    deliveryAddress: [address.line1, address.line2, address.city, address.postcode].filter(Boolean),
    deliveryCountry: address.country ? toIsoCountryCode(address.country) ?? address.country : null,
  }
}

/**
 * The figures of the confirmation, from the same view of the order as the attached PDF. The parts are shown only when, as printed (rounded to the
 * currency's minor unit), they add up to the order's total; otherwise, and for an order with store credit (no text for it), the total stands alone.
 */
export function confirmationTotals(order: OrderDocumentMoneyInput & { currency: string }): OrderConfirmationData['totals'] {
  const { view } = orderDocumentMoney(order)
  const places = currencyMinorUnits(order.currency)
  const round = (amount: number) => toDecimal(String(amount)).toDecimalPlaces(places)
  const total = String(view.total)
  if (view.storeCredit > 0) return { total }
  const added = view.vatIsAdditional ? view.vat : 0
  const sum = round(view.subtotal).minus(round(view.orderDiscount)).plus(round(view.shipping)).plus(round(added))
  const vat = view.vat > 0 ? String(view.vat) : null
  if (!view.reconciles || !sum.equals(round(view.total))) return { total, vatIncluded: vat }
  return {
    goods: String(view.subtotal),
    discount: view.orderDiscount > 0 ? String(view.orderDiscount) : null,
    delivery: view.shipping > 0 ? String(view.shipping) : null,
    total,
    ...(view.vatIsAdditional ? { vatAdded: vat } : { vatIncluded: vat }),
  }
}

/** The calendar day of an instant in a time zone, "YYYY-MM-DD". */
export function dayInZone(instant: Date, timeZone: string): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(instant)
}

export function daysAfter(day: string, days: number): string {
  const date = new Date(`${day}T00:00:00Z`)
  date.setUTCDate(date.getUTCDate() + days)
  return date.toISOString().slice(0, 10)
}
