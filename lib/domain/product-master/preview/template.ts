import { sanitiseDescriptionHtml } from '../copy/sanitise'
import type { CopyFields, ShopLocale } from '../copy/types'
import { IMAGE_WIDTHS, publicMediaUrl } from '../media/naming'

/**
 * THE PLAIN PAGE THE STAFF PREVIEW SHOWS, until the webshop's own template takes its place. BUILT ONLY FROM SANITISED PARTS: every text is escaped here, the two descriptions are sanitised once
 * more (sanitise.ts), and every address is one this file or the media store made. It holds no script and needs none.
 */

export type PreviewMedia = { id: string; kind: string; storageKey: string; width: number | null; alt: string; title: string }

const escape = (text: string) => text.replace(/[&<>"']/g, (char) => `&#${char.charCodeAt(0)};`)

/** The public address of a file, or the staff one where there is no public address (or the key is not one of the store's): a preview is not broken by either. */
function address(media: PreviewMedia, picture: boolean): string {
  const width = picture ? [...IMAGE_WIDTHS].reverse().find((each) => each <= 640 && each <= (media.width ?? 0)) : undefined
  try {
    return publicMediaUrl(media, width)
  } catch {
    return `/api/product-media/${encodeURIComponent(media.id)}${width ? `?width=${width}` : ''}`
  }
}

export function previewPage(args: { locale: ShopLocale; fields: CopyFields; media: readonly PreviewMedia[] }): string {
  const { locale, fields, media } = args
  const pictures = media.filter((each) => each.kind === 'image').map((each) => `<img src="${escape(address(each, true))}" alt="${escape(each.alt)}">`)
  const downloads = media.filter((each) => each.kind === 'download').map((each, index) => `<li><a href="${escape(address(each, false))}">${escape(each.title || `Download ${index + 1}`)}</a></li>`)
  const specs = fields.specs.map((row) => `<tr><th>${escape(row.label)}</th><td>${escape(row.value)}</td></tr>`)
  return [
    '<!doctype html>',
    `<html lang="${locale}"><head><meta charset="utf-8"><meta name="robots" content="noindex, nofollow"><meta name="viewport" content="width=device-width, initial-scale=1">`,
    `<title>${escape(fields.seo.titleOverride ?? fields.name)}</title>`,
    '<style>body{font-family:sans-serif;max-width:60rem;margin:1rem auto;padding:0 1rem;line-height:1.5}img{max-width:100%;height:auto}.pictures img{max-width:20rem;margin:0 .5rem .5rem 0;vertical-align:top}table{border-collapse:collapse}th,td{border:1px solid #ccc;padding:.25rem .5rem;text-align:left}</style>',
    '</head><body>',
    `<h1>${escape(fields.name)}</h1>`,
    pictures.length > 0 ? `<div class="pictures">${pictures.join('\n')}</div>` : '',
    fields.shortDescription ? `<div>${sanitiseDescriptionHtml(fields.shortDescription)}</div>` : '',
    fields.description ? `<div>${sanitiseDescriptionHtml(fields.description)}</div>` : '',
    specs.length > 0 ? `<table>${specs.join('\n')}</table>` : '',
    downloads.length > 0 ? `<ul>${downloads.join('\n')}</ul>` : '',
    '</body></html>',
  ].join('\n')
}
