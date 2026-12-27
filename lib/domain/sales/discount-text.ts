// Import chain is dependency-free on purpose (parse-discount has no imports): the sales and purchase order forms (client components) use this.
import { percentDiscountOfTotal } from '@/lib/domain/purchasing/parse-discount'

/**
 * READING AN ORDER OR LINE DISCOUNT TEXT. `discountStr` is not always something a person typed into the discount field: the WooCommerce import stores the COUPON CODES there
 * ("8mw2", "welcome"), and a CSV import stores whatever the cell held. So the text is read only when the WHOLE of it is a number or a percentage; anything else is unreadable
 * (null), never the leading digits of it.
 *
 * A comma is unreadable too: "10,50" was once read as 10, which dropped the decimals without a word, and "1,000" as 1.
 */
export type DiscountText = { kind: 'amount' | 'percent'; value: number }

const DISCOUNT_TEXT = /^(\d+(?:\.\d*)?|\.\d+)\s*(%?)$/

/** Blank is no discount (amount 0); null means the text is not a discount at all. */
export function readDiscountText(input: string): DiscountText | null {
  const s = input.trim()
  if (!s) return { kind: 'amount', value: 0 }
  const match = DISCOUNT_TEXT.exec(s)
  if (!match) return null
  return { kind: match[2] ? 'percent' : 'amount', value: parseFloat(match[1]!) }
}

/** The amount the text takes off `base`, or null when it is unreadable. */
export function discountTextAmount(input: string, base: number): number | null {
  const read = readDiscountText(input)
  if (!read) return null
  return read.kind === 'percent' ? percentDiscountOfTotal(base, read.value) : read.value
}

/** Stored discounts have 4 decimal places. */
const STORED_TOLERANCE = 0.0001 + 1e-9

/**
 * What the discount field of a saved order (or line) is filled with when it is opened for editing. The stored text is used only when it works out to the stored amount;
 * otherwise the field takes the amount, so that opening and saving changes no money. A coupon code, numeric or not, does not work out to the amount.
 * A negative stored amount is shown too: it is not readable as a discount, so the sales form refuses to save until it is corrected instead of clearing it without a word.
 * `keepPercentage`: a percentage is used whether or not it matches (the purchase-order form, whose reconstructed line total need not reproduce the stored one).
 */
export function storedDiscountField(stored: { text: string | null; amount: number; base: number; keepPercentage?: boolean }): string {
  const { text, amount, base } = stored
  const read = text?.trim() ? readDiscountText(text) : null
  if (text && read?.kind === 'percent' && stored.keepPercentage) return text
  if (!amount) return ''
  if (text && read && Math.abs(discountTextAmount(text, base)! - amount) <= STORED_TOLERANCE) return text
  return String(amount)
}

/** The stored text a line or order was opened with, beside what its field was filled with. */
export type OpenedDiscount = { field: string; text: string | null }

/** The `discountStr` to save: an untouched field keeps the stored text (the coupon codes survive); a changed one stores what was typed. */
export function savedDiscountText(field: string, opened: OpenedDiscount | undefined): string | undefined {
  if (opened && field === opened.field) return opened.text ?? undefined
  return field || undefined
}

/**
 * A new exchange rate restates the field without the operator touching it. A stored text the field did not show (a coupon code) is still the stored text then, so it follows
 * the restated field; a text the field did show ("5") is an amount in the old currency and is replaced by the restated one.
 */
export function openedAfterConversion(opened: OpenedDiscount | undefined, before: string, after: string): OpenedDiscount | undefined {
  if (!opened || before !== opened.field || opened.text === opened.field) return opened
  return { field: after, text: opened.text }
}

export function unreadableDiscountMessage(input: string): string {
  return `The discount "${input.trim()}" is not a number or a percentage. Enter for example 5, 12.50 or 10%.`
}
