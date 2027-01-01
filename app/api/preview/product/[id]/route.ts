import { NextResponse } from 'next/server'

import { requireApiAuth } from '@/lib/auth/server'
import { db } from '@/lib/db'
import { fieldsOf } from '@/lib/domain/product-master/copy/service'
import { SHOP_LOCALES, type LocaleTexts, type ShopLocale } from '@/lib/domain/product-master/copy/types'
import { previewPage } from '@/lib/domain/product-master/preview/template'
import { isProductEditorEnabled } from '@/lib/domain/product-master/settings'
import { hasPermission } from '@/lib/permissions'

export const runtime = 'nodejs'

const notFound = () => NextResponse.json({ error: 'Not found' }, { status: 404 })

/** An http(s) address with a plain host name, else null: what goes into the policy and the page can hold nothing but that. */
function webAddress(value: string | undefined): URL | null {
  const url = URL.parse(value ?? '')
  return url && /^https?:$/.test(url.protocol) && /^[a-z0-9.-]+$/.test(url.hostname) ? url : null
}

/**
 * No script of any kind, nothing loaded but pictures of our own addresses (the IMS, the public media folder and the shop's content folder: opening a preview tells no one else) and the page's
 * own styles, and framed by the IMS only (next.config.ts allows the same for X-Frame-Options).
 *
 * THE SHOP ONLY UNDER /wp-content/ (R289): a picture's path is text somebody typed, and the reader's browser would send their shop cookies with whatever address of the shop it names. A media
 * address on the shop's own host adds its own folder for the same reason.
 */
function policy(shopHost: string | null): string {
  const origins = new Set<string>()
  // With and without `www.`: the shop's own pictures are written either way.
  const bare = shopHost?.replace(/^www\./, '')
  const shopHosts = bare ? [bare, `www.${bare}`] : []
  const media = webAddress(process.env.PRODUCT_MEDIA_PUBLIC_BASE_URL)
  if (media && !shopHosts.includes(media.hostname)) origins.add(media.origin)
  else if (media) {
    // Only a plain path goes into the policy; without one the pictures show their alt text.
    const folder = media.pathname.replace(/\/*$/, '/')
    if (folder !== '/' && /^[A-Za-z0-9._~\/-]+$/.test(folder)) origins.add(`${media.origin}${folder}`)
  }
  for (const host of shopHosts) origins.add(`https://${host}/wp-content/`)
  return `default-src 'none'; script-src 'none'; img-src ${["'self'", ...origins].join(' ')}; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'self'; sandbox allow-same-origin`
}

/** GET `?locale=de` (English by default): the working copy of one language as a page, for staff with `inventory.edit`. */
export async function GET(req: Request, { params }: { params: Promise<{ id: string }> }) {
  if (!(await isProductEditorEnabled())) return notFound()
  const session = await requireApiAuth()
  if (session instanceof Response) return session
  if (!hasPermission(session.user.role, 'inventory.edit')) return NextResponse.json({ error: 'Forbidden' }, { status: 403 })

  const asked = new URL(req.url).searchParams.get('locale') ?? 'en'
  const locale = SHOP_LOCALES.find((each) => each === asked) as ShopLocale | undefined
  if (!locale) return notFound()
  const productId = (await params).id
  const copy = await db.productCopy.findUnique({ where: { productId_locale: { productId, locale } } })
  if (!copy) return notFound()
  const media = await db.productMedia.findMany({ where: { productId }, orderBy: [{ kind: 'desc' }, { position: 'asc' }, { id: 'asc' }], select: { id: true, kind: true, storageKey: true, width: true, alt: true, title: true } })
  const shopHost = webAddress((await db.setting.findUnique({ where: { key: 'wc_url' }, select: { value: true } }))?.value)?.hostname ?? null
  const page = previewPage({
    shopOrigin: shopHost ? `https://${shopHost}` : null,
    locale,
    fields: fieldsOf(copy),
    media: media.map((row) => ({ ...row, alt: (row.alt as LocaleTexts)[locale] ?? '', title: (row.title as LocaleTexts)[locale] ?? '' })),
  })
  return new NextResponse(page, {
    headers: {
      'Content-Type': 'text/html; charset=utf-8',
      'Content-Security-Policy': policy(shopHost),
      // The pictures of the shop and the media address learn neither the IMS's address nor the product.
      'Referrer-Policy': 'no-referrer',
      'X-Robots-Tag': 'noindex, nofollow',
      'Cache-Control': 'private, no-store',
      'X-Content-Type-Options': 'nosniff',
    },
  })
}
