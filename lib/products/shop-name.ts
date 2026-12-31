/**
 * A name from the shop, as IMS stores and shows it: ONE line of plain text. Tags are removed first, then the HTML entities are decoded ONCE
 * (so "&amp;lt;" stays "&lt;"), and a non-breaking space becomes a normal one. "a < b" and "<5 mm" are not tags and stay.
 *
 * Import-free apart from the other pure helpers, so it is safe in browser code and in the first-load tools.
 */
import { decodeHtmlEntities } from '@/lib/products/category-name'
import { removeShopMarkup } from '@/lib/products/shop-markup'

export function cleanShopName(value: string | null | undefined): string {
  if (typeof value !== 'string') return ''
  return decodeHtmlEntities(removeShopMarkup(value, ' '))
    .replace(/[\u200B-\u200D\uFEFF]/g, '')
    .replace(/[\s\u0000-\u001F\u007F]+/g, ' ')
    .trim()
}

/** An IMS name (plain text) as the shop's name field, which is HTML, reads it: `cleanShopName` gives the text back. */
export function encodeShopName(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
}

/** Two names that differ only in how the shop writes them. */
export function sameShopName(a: string | null | undefined, b: string | null | undefined): boolean {
  return a === b || cleanShopName(a) === cleanShopName(b)
}
