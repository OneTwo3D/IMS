/**
 * WHICH WORDING OF AN ORDER LINE IS SHOWN. Staff always read `description`, which is in English; everything that goes to the CUSTOMER uses the
 * language of the order: the customer's own wording (`customerDescription`) where the line has one, `description` otherwise. Pure.
 */
import { cleanShopName } from '@/lib/products/shop-name'

/** The order language as IMS stores it ("de"), from the shop's `lang` ("de", "de_DE", "de-AT"). Missing or unreadable is null, which reads as English. */
export function readShopOrderLanguage(lang: unknown): string | null {
  if (typeof lang !== 'string') return null
  const match = /^([a-z]{2})(?:[_-][a-z]{2,4})?$/i.exec(lang.trim())
  return match ? match[1].toLowerCase() : null
}

export function isEnglishOrderLanguage(language: string | null | undefined): boolean {
  return !language || language === 'en'
}

/** The product's English name in the form the shop gives a line of an English order: a variation reads "Parent - Option, Option". */
export function staffLineName(product: { name: string; parent?: { name: string } | null }): string {
  const name = cleanShopName(product.name)
  const parent = product.parent ? cleanShopName(product.parent.name) : ''
  // IMS names a variation "Parent — A / B" (the importer); a name an operator or another source wrote is used as it is.
  if (parent && name.startsWith(`${parent} — `)) return `${parent} - ${name.slice(parent.length + 3).split(' / ').join(', ')}`
  return name
}

/** What the customer reads for an order line. */
export function customerLineText(line: { description: string; customerDescription?: string | null }): string {
  return line.customerDescription || line.description
}

/**
 * A text written FROM an order line (a credit note line: the line's staff text, possibly followed by a suffix) in the customer's wording.
 * Any other text (an operator's own, a shop's) is returned as it is.
 */
export function inCustomerWording(text: string, line: { description: string; customerDescription?: string | null } | null | undefined): string {
  if (!line?.customerDescription) return text
  if (text === line.description) return line.customerDescription
  return text.startsWith(`${line.description} `) ? `${line.customerDescription}${text.slice(line.description.length)}` : text
}

type WordedLine = { productId: string | null; description: string; customerDescription: string | null }

/**
 * The customer's wording an edited or rewritten line keeps: that of a line the order had for the SAME product with the SAME staff text.
 * A line whose text or product was changed has none (the new text is what the customer reads too).
 */
export function carriedCustomerWording(before: readonly WordedLine[], line: { productId?: string | null; description: string }): string | null {
  return before.find((l) => l.customerDescription && l.productId === (line.productId ?? null) && l.description === line.description)?.customerDescription ?? null
}

/** A new line of an edited order, with the customer's wording it keeps (none: nothing is added). */
export function withCarriedWording<T extends { productId?: string | null; description: string }>(before: readonly WordedLine[], line: T): T & { customerDescription?: string } {
  const customerDescription = carriedCustomerWording(before, line)
  return customerDescription ? { ...line, customerDescription } : line
}

type OrderCustomer = { customerId?: string | null; customerName?: string | null; customerEmail?: string | null }

/**
 * Whether a cloned order is for the customer of its source, so that it keeps the order language and the customer's wording. Linked customers
 * are compared by link. Two orders with no linked customer are the same customer only while the typed name and e-mail are unchanged.
 */
export function isSameOrderCustomer(source: OrderCustomer, clone: OrderCustomer): boolean {
  if (source.customerId || clone.customerId) return (source.customerId || null) === (clone.customerId || null)
  const key = (text: string | null | undefined) => (text ?? '').trim().toLowerCase()
  return key(source.customerName) === key(clone.customerName) && key(source.customerEmail) === key(clone.customerEmail)
}
