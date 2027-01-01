import { NextResponse } from 'next/server'

import { requireApiAuth } from '@/lib/auth/server'
import { MAX_DOWNLOAD_BYTES, MAX_IMAGE_BYTES, storeMedia } from '@/lib/domain/product-master/media/store'
import { getProductMasterMap, isProductEditorEnabled } from '@/lib/domain/product-master/settings'
import { hasPermission } from '@/lib/permissions'
import { readLimitedRequestBody } from '@/lib/security/read-limited-request-body'

export const runtime = 'nodejs'

/**
 * The web layer passes on at most 10 MB of a request body (Next's proxyClientMaxBodySize, its default) and cuts the rest off without saying so. A longer body is refused here, so the files the
 * store itself would take above that (MAX_IMAGE_BYTES, MAX_DOWNLOAD_BYTES) cannot be uploaded through this route yet.
 */
const MAX_UPLOAD_BODY_BYTES = 10 * 1024 * 1024

const STATUS = { too_large: 413, bad_type: 415, scan_failed: 422, unreadable: 422, too_slow: 422, not_found: 404, not_configured: 503, not_master: 409, busy: 503, storage_failed: 500 } as const
/** What a person is told; the code travels beside it. */
const SAID: Record<keyof typeof STATUS, string> = {
  too_large: 'The file is too large and was not stored.',
  bad_type: 'This kind of file is not taken here, so it was not stored.',
  scan_failed: 'The check of the file did not pass, so it was not stored.',
  unreadable: 'The file could not be read and was not stored.',
  too_slow: 'The picture took too long to process and was not stored. A smaller one processes faster.',
  not_found: 'There is no such product, so the file was not stored.',
  not_configured: 'The store for files is not set up on this system, so the file was not stored.',
  not_master: 'Not stored: WooCommerce is still the master of the pictures and downloads.',
  busy: 'Other files are being processed, so this one was not stored. It can be sent again.',
  storage_failed: 'The file could not be written to the store and was not stored.',
}
/** Next keeps whole chunks up to its limit, so a body it cut ends at the limit or somewhat below it. */
const CUT_MARGIN_BYTES = 1024 * 1024
const refuse = (status: number, code: string, message: string) => NextResponse.json({ code, error: message }, { status })

/** POST (multipart: productId, kind = image | download, one file): a picture or a download of a product. The same file again answers with the same id, and puts back its files where they were lost. */
export async function POST(req: Request) {
  if (!(await isProductEditorEnabled())) return refuse(404, 'not_found', 'Not found')
  const session = await requireApiAuth()
  if (session instanceof Response) return session
  if (!hasPermission(session.user.role, 'inventory.edit')) return refuse(403, 'forbidden', 'Forbidden')
  if ((await getProductMasterMap()).media !== 'ims') return refuse(409, 'not_master', 'Not saved: WooCommerce is still the master of the pictures and downloads.')

  const tooLarge = `The file is larger than ${MAX_UPLOAD_BODY_BYTES / (1024 * 1024)} MB.`
  const body = await readLimitedRequestBody(req, { maxBytes: MAX_UPLOAD_BODY_BYTES, timeoutMs: 120_000, keepBytes: true, tooLargeMessage: tooLarge })
  if (!body.ok) return body.response.status === 413 ? refuse(413, 'too_large', tooLarge) : body.response
  const form = await new Response(new Uint8Array(body.bytes!), { headers: { 'content-type': req.headers.get('content-type') ?? '' } }).formData().catch(() => null)
  const length = body.bytes!.byteLength
  if (length >= MAX_UPLOAD_BODY_BYTES || (!form && !req.headers.has('content-length') && length >= MAX_UPLOAD_BODY_BYTES - CUT_MARGIN_BYTES)) return refuse(413, 'too_large', tooLarge)
  const files = form?.getAll('file') ?? []
  const productId = form?.get('productId')
  const kind = form?.get('kind')
  const file = files.length === 1 ? files[0] : null
  if (!(file instanceof File) || typeof productId !== 'string' || !productId || (kind !== 'image' && kind !== 'download')) {
    return refuse(400, 'invalid', 'The request names a productId, a kind (image or download) and one file.')
  }
  if (file.size > (kind === 'image' ? MAX_IMAGE_BYTES : MAX_DOWNLOAD_BYTES)) return refuse(413, 'too_large', tooLarge)

  const result = await storeMedia({ productId, kind, bytes: Buffer.from(await file.arrayBuffer()), userId: session.user.id }, undefined, { expectMaster: 'ims' })
  if (!result.ok) return refuse(STATUS[result.code], result.code, SAID[result.code])
  return NextResponse.json({ mediaId: result.mediaId, deduplicated: result.deduplicated, ...(result.restored ? { restored: true } : {}) })
}
