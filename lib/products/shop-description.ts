/**
 * A description from the shop as plain text in SEVERAL lines: paragraphs, line breaks, list items, table rows and headings keep a line each,
 * list items get "- ", there is at most one empty line in a row, and runs of spaces collapse within a line only. script and style are dropped
 * with their contents, tags are removed first and the HTML entities decoded ONCE, a non-breaking space becomes a normal one. Pure.
 */
import { decodeHtmlEntities } from '@/lib/products/category-name'
import { removeShopMarkup, shopTagPattern } from '@/lib/products/shop-markup'

const BLOCKS = 'address|article|aside|blockquote|caption|dd|details|div|dl|dt|fieldset|figcaption|figure|footer|h[1-6]|header|hr|main|nav|ol|p|pre|section|summary|table|tbody|tfoot|thead|ul'

export function cleanShopDescription(value: string | null | undefined): string {
  if (typeof value !== 'string') return ''
  let text = value.replace(/\r\n?/g, '\n')
  // In HTML a newline in the source is only a space (WordPress writes "<br />\n"); in plain text it is a line break.
  if (new RegExp(shopTagPattern(`br|li|tr|${BLOCKS}`), 'i').test(text)) text = text.replace(/\n+/g, ' ')
  text = text
    .replace(new RegExp(shopTagPattern('br'), 'gi'), '\n')
    .replace(/<li(?:\s[^<>]*)?>/gi, '\n- ')
    .replace(/<tr(?:\s[^<>]*)?>/gi, '\n')
    .replace(/<\/t[dh]\s*>/gi, ' ')
    .replace(/<\/(?:li|tr)\s*>/gi, ' ')
    .replace(new RegExp(shopTagPattern(BLOCKS), 'gi'), '\n')
  return decodeHtmlEntities(removeShopMarkup(text))
    .replace(/[\u200B-\u200D\uFEFF]/g, '')
    .split('\n')
    .map((line) => line.replace(/[^\S\n]+/g, ' ').trim())
    .join('\n')
    // A list item whose text sat in its own paragraph.
    .replace(/^-\n+(?=\S)/gm, '- ')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}
