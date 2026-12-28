import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { NextResponse } from 'next/server'

import { requireApiAuth } from '@/lib/auth/server'
import { IMAGE_WIDTHS, derivativeName, mediaStorageRoot, resolveMediaPath, type ImageWidth } from '@/lib/domain/product-master/media/naming'
import { findProductMedia } from '@/lib/domain/product-master/media/store'
import { isProductEditorEnabled } from '@/lib/domain/product-master/settings'
import { hasPermission } from '@/lib/permissions'

export const runtime = 'nodejs'

const notFound = () => NextResponse.json({ error: 'Not found' }, { status: 404 })

/** GET: a stored picture or download for staff, or a smaller copy of a picture with `?width=640` (and `&format=jpeg`). The file is found by the row, never by a name in the request. */
export async function GET(req: Request, { params }: { params: Promise<{ id: string }> }) {
  if (!(await isProductEditorEnabled())) return notFound()
  const session = await requireApiAuth()
  if (session instanceof Response) return session
  if (!hasPermission(session.user.role, 'inventory')) return NextResponse.json({ error: 'Forbidden' }, { status: 403 })

  const root = mediaStorageRoot()
  const media = await findProductMedia((await params).id)
  if (!root || !media) return notFound()

  const query = new URL(req.url).searchParams
  let key = media.storageKey
  let mime = media.mime
  // A format belongs to a width: the original has its own.
  if (query.has('format') && !query.has('width')) return notFound()
  if (query.has('width')) {
    const width = IMAGE_WIDTHS.find((entry) => String(entry) === query.get('width')) as ImageWidth | undefined
    const format = query.get('format') ?? 'webp'
    if (!width || media.kind !== 'image' || (format !== 'webp' && format !== 'jpeg')) return notFound()
    key = derivativeName(key, width, format)
    mime = `image/${format}`
  }
  const file = resolveMediaPath(root, key)
  const bytes = file ? await readFile(file).catch(() => null) : null
  if (!bytes) return notFound()
  return new NextResponse(new Uint8Array(bytes), {
    headers: {
      'Content-Type': mime,
      'Content-Disposition': `${media.kind === 'image' ? 'inline' : 'attachment'}; filename="${path.basename(key)}"`,
      'Cache-Control': 'private, no-store',
      'X-Content-Type-Options': 'nosniff',
    },
  })
}
