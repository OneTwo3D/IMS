import { constants } from 'node:fs'
import { open, type FileHandle } from 'node:fs/promises'
import { Readable } from 'node:stream'
import { NextResponse } from 'next/server'
import { findLatestScannerApp } from '@/lib/mobile/app-download'

const notFound = () => NextResponse.json({ error: 'Not found' }, { status: 404 })

/**
 * The newest scanner app as an uncached download, or 404. The caller has already authorised the request. The file is opened
 * once: the length announced and the bytes sent come from that one handle, so a build replaced meanwhile cannot mix the two.
 * The handle is closed when the body is sent, fails or is cancelled, when the client goes away, and at once for a HEAD.
 */
export async function latestScannerAppResponse(request?: Request): Promise<NextResponse> {
  const app = await findLatestScannerApp()
  if (!app) return notFound()

  let handle: FileHandle | undefined
  try {
    handle = await open(app.path, constants.O_RDONLY | constants.O_NOFOLLOW)
    const info = await handle.stat()
    if (!info.isFile()) {
      await handle.close()
      return notFound()
    }
    const headers = {
      'Content-Type': 'application/vnd.android.package-archive',
      'Content-Disposition': `attachment; filename="${app.filename}"`,
      'Content-Length': String(info.size),
      'X-Content-Type-Options': 'nosniff',
      'Cache-Control': 'private, no-store',
    }
    // Next answers HEAD with the GET handler and never reads the body; a client already gone reads nothing either.
    if (request?.method === 'HEAD' || request?.signal.aborted || info.size === 0) {
      await handle.close()
      return new NextResponse(null, { headers })
    }
    // Never more than the announced length, even if the file grows in place. The stream closes the handle.
    const stream = handle.createReadStream({ start: 0, end: info.size - 1 })
    request?.signal.addEventListener('abort', () => stream.destroy(), { once: true })
    return new NextResponse(Readable.toWeb(stream) as ReadableStream<Uint8Array>, { headers })
  } catch (error) {
    await handle?.close().catch(() => undefined)
    console.error('[scanner-app] download failed', error)
    return notFound()
  }
}
