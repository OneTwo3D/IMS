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

/**
 * No script of any kind, nothing loaded but pictures of our own addresses (the IMS, the public media folder and the shop: opening a preview tells no one else) and the page's own styles, and
 * framed by the IMS only (next.config.ts allows the same for X-Frame-Options).
 */
async function policy(): Promise<string> {
  const origins = new Set<string>()
  const media = URL.parse(process.env.PRODUCT_MEDIA_PUBLIC_BASE_URL ?? '')
  if (media && /^https?:$/.test(media.protocol)) origins.add(media.origin)
  const shop = URL.parse((await db.setting.findUnique({ where: { key: 'wc_url' }, select: { value: true } }))?.value ?? '')
  // With and without `www.`: the shop's own pictures are written either way.
  const bare = shop?.hostname.replace(/^www\./, '')
  if (bare) for (const host of [bare, `www.${bare}`]) origins.add(`https://${host}`)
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
  const page = previewPage({
    locale,
    fields: fieldsOf(copy),
    media: media.map((row) => ({ ...row, alt: (row.alt as LocaleTexts)[locale] ?? '', title: (row.title as LocaleTexts)[locale] ?? '' })),
  })
  return new NextResponse(page, {
    headers: {
      'Content-Type': 'text/html; charset=utf-8',
      'Content-Security-Policy': await policy(),
      'X-Robots-Tag': 'noindex, nofollow',
      'Cache-Control': 'private, no-store',
      'X-Content-Type-Options': 'nosniff',
    },
  })
}
