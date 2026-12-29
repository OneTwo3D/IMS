import { sanitiseDescriptionHtml } from '../copy/sanitise'
import type { CopyFields, ShopLocale } from '../copy/types'
import { IMAGE_WIDTHS, publicMediaUrl } from '../media/naming'

/**
 * THE PLAIN PAGE THE STAFF PREVIEW SHOWS, until the webshop's own template takes its place. BUILT ONLY FROM SANITISED PARTS: every text is escaped here, the two descriptions are sanitised once
 * more (sanitise.ts). It holds no script and needs none, and its links go nowhere: their addresses are taken out. Which pictures load is the route's policy.
 */

export type PreviewMedia = { id: string; kind: string; storageKey: string; width: number | null; alt: string; title: string }

const escape = (text: string) => text.replace(/[&<>"']/g, (char) => `&#${char.charCodeAt(0)};`)

/**
 * Sanitised again, without the addresses of its links (the sanitiser escapes `>` inside one). A picture given as a path is the webshop's: its address goes in front, and where none is known the
 * path goes, so that no text makes the reader's browser ask the IMS for an address of the text's choosing. The sanitiser writes `src` first, and only https addresses or paths.
 */
const inert = (html: string, shopOrigin: string | null) =>
  sanitiseDescriptionHtml(html)
    .replace(/<a\s[^>]*>/g, '<a>')
    .replace(/<img src="\//g, () => (shopOrigin ? `<img src="${shopOrigin}/` : '<img data-path="'))

/** The public address of a file, or the staff one where there is no public address (or the key is not one of the store's): a preview is not broken by either. */
function address(media: PreviewMedia): string {
  const width = [...IMAGE_WIDTHS].reverse().find((each) => each <= 640 && each <= (media.width ?? 0))
  try {
    return publicMediaUrl(media, width)
  } catch {
    return `/api/product-media/${encodeURIComponent(media.id)}${width ? `?width=${width}` : ''}`
  }
}

/** `shopOrigin`: scheme and host of the webshop, or null. */
export function previewPage(args: { locale: ShopLocale; fields: CopyFields; media: readonly PreviewMedia[]; shopOrigin: string | null }): string {
  const { locale, fields, media, shopOrigin } = args
  const pictures = media.filter((each) => each.kind === 'image').map((each) => `<img src="${escape(address(each))}" alt="${escape(each.alt)}">`)
  const downloads = media.filter((each) => each.kind === 'download').map((each, index) => `<li>${escape(each.title || `Download ${index + 1}`)}</li>`)
  const specs = fields.specs.map((row) => `<tr><th>${escape(row.label)}</th><td>${escape(row.value)}</td></tr>`)
  return [
    '<!doctype html>',
    `<html lang="${locale}"><head><meta charset="utf-8"><meta name="robots" content="noindex, nofollow"><meta name="viewport" content="width=device-width, initial-scale=1">`,
    `<title>${escape(fields.seo.titleOverride ?? fields.name)}</title>`,
    '<style>body{font-family:sans-serif;max-width:60rem;margin:1rem auto;padding:0 1rem;line-height:1.5}img{max-width:100%;height:auto}.pictures img{max-width:20rem;margin:0 .5rem .5rem 0;vertical-align:top}table{border-collapse:collapse}th,td{border:1px solid #ccc;padding:.25rem .5rem;text-align:left}</style>',
    '</head><body>',
    `<h1>${escape(fields.name)}</h1>`,
    pictures.length > 0 ? `<div class="pictures">${pictures.join('\n')}</div>` : '',
    fields.shortDescription ? `<div>${inert(fields.shortDescription, shopOrigin)}</div>` : '',
    fields.description ? `<div>${inert(fields.description, shopOrigin)}</div>` : '',
    specs.length > 0 ? `<table>${specs.join('\n')}</table>` : '',
    downloads.length > 0 ? `<ul>${downloads.join('\n')}</ul>` : '',
    '</body></html>',
  ].join('\n')
}
