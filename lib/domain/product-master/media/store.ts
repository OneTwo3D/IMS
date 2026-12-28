import { createHash, randomUUID } from 'node:crypto'
import { chmod, mkdir, mkdtemp, rename, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'

import type { ProductMedia } from '@/app/generated/prisma/client'
import { logActivity } from '@/lib/activity-log'
import { db } from '@/lib/db'
import { scanFile } from '@/lib/security/file-scan'
import { getProductMasterMap } from '../settings'
import { lockProductRow } from '../copy/service'
import { SHOP_LOCALES, SOURCE_LOCALE, type CopyResult, type ShopLocale } from '../copy/types'
import { prepareImage, sniffMediaType, type MediaType, type PreparedImage } from './derivatives'
import { derivativeName, mediaFileName, mediaSlug, mediaStorageRoot, nextMediaNumber } from './naming'

/**
 * THE MEDIA STORE: a product's pictures and downloads, the files under PRODUCT_MEDIA_STORAGE_DIR and one `product_media` row each. It writes there and nowhere else: serving the public copy
 * (PRODUCT_MEDIA_PUBLIC_BASE_URL) is the installation's. Without the folder nothing is stored; there is no default.
 *
 * Files are first written to a folder of their own inside the root and moved into place under the product's row lock, so that a refused or failed upload leaves nothing and the same bytes
 * stored twice at once give one row. The uploaded bytes themselves, which may hold a location, are written only outside the root and only for the scanner.
 *
 * Callers check `product_editor_enabled` and who the master of `media` is (groups.ts) before storing; reorderMedia checks the master itself.
 */

export { publicMediaUrl, IMAGE_WIDTHS, mediaFileName } from './naming'

export const MAX_IMAGE_BYTES = 20 * 1024 * 1024
export const MAX_DOWNLOAD_BYTES = 50 * 1024 * 1024

export type MediaKind = 'image' | 'download'
export type StoreMediaResult =
  | { ok: true; mediaId: string; deduplicated: boolean }
  | { ok: false; code: 'too_large' | 'bad_type' | 'scan_failed' | 'unreadable' | 'not_found' | 'not_configured' }

export type StoreMediaArgs = { productId: string; kind: MediaKind; bytes: Buffer; mime: string; originalName: string; userId: string | null }
/** What only the import knows. */
export type MediaSource = { sourceUrl: string; externalImageId: string | null; alt: string | null }

/** The storage root if it is configured and is a folder that is there. */
export async function usableStorageRoot(): Promise<string | null> {
  const root = mediaStorageRoot()
  if (!root) return null
  return (await stat(root).catch(() => null))?.isDirectory() ? root : null
}

async function scanned(bytes: Buffer, ext: string): Promise<boolean> {
  const dir = await mkdtemp(path.join(tmpdir(), 'ims-media-scan-'))
  try {
    const file = path.join(dir, `upload.${ext}`)
    await writeFile(file, bytes, { mode: 0o600 })
    const scan = await scanFile(file)
    return scan.status === 'clean' || scan.status === 'skipped'
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

/** Written for another process to read: the public copy is served from this folder. */
async function writePublic(file: string, bytes: Buffer): Promise<void> {
  await writeFile(file, bytes, { flag: 'wx' })
  await chmod(file, 0o644)
}

async function publicFolder(dir: string): Promise<void> {
  await mkdir(dir, { recursive: true })
  await chmod(dir, 0o755)
}

/** A repeat of the same bytes fills in what the row does not have yet and overwrites nothing. */
async function repeated(existing: ProductMedia, source: MediaSource | undefined): Promise<StoreMediaResult> {
  if (source) {
    const alt = existing.alt as Partial<Record<ShopLocale, string>>
    const data = {
      ...(existing.sourceUrl === null ? { sourceUrl: source.sourceUrl } : {}),
      ...(existing.externalImageId === null && source.externalImageId !== null ? { externalImageId: source.externalImageId } : {}),
      ...(source.alt && !alt[SOURCE_LOCALE] ? { alt: { ...alt, [SOURCE_LOCALE]: source.alt } } : {}),
    }
    if (Object.keys(data).length > 0) await db.productMedia.update({ where: { id: existing.id }, data })
  }
  return { ok: true, mediaId: existing.id, deduplicated: true }
}

export async function storeMedia(args: StoreMediaArgs, source?: MediaSource): Promise<StoreMediaResult> {
  const { productId, kind, bytes, userId } = args
  const root = await usableStorageRoot()
  if (!root) return { ok: false, code: 'not_configured' }
  if (bytes.length > (kind === 'image' ? MAX_IMAGE_BYTES : MAX_DOWNLOAD_BYTES)) return { ok: false, code: 'too_large' }
  const type: MediaType | null = sniffMediaType(bytes, kind)
  if (!type) return { ok: false, code: 'bad_type' }

  const product = await db.product.findUnique({ where: { id: productId }, select: { sku: true, name: true, copies: { where: { locale: SOURCE_LOCALE }, select: { slug: true } } } })
  if (!product) return { ok: false, code: 'not_found' }
  const bytesSha256 = createHash('sha256').update(bytes).digest('hex')
  const sameBytes = { productId_bytesSha256: { productId, bytesSha256 } }
  const known = await db.productMedia.findUnique({ where: sameBytes })
  if (known) return repeated(known, source)
  if (!(await scanned(bytes, type.ext))) return { ok: false, code: 'scan_failed' }

  let image: PreparedImage | null = null
  if (kind === 'image') {
    const prepared = await prepareImage(bytes, type)
    if (!prepared.ok) return prepared
    image = prepared.image
  }
  const slug = mediaSlug(product.copies[0]?.slug ?? (product.name || product.sku))
  const staging = await mkdtemp(path.join(root, '.staging-'))
  let placed: string | null = null
  try {
    await chmod(staging, 0o755)
    const original = image?.bytes ?? bytes
    await writePublic(path.join(staging, 'original'), original)
    for (const derivative of image?.derivatives ?? []) await writePublic(path.join(staging, `${derivative.width}.${derivative.format}`), derivative.bytes)

    const result = await db.$transaction(async (tx) => {
      if (!(await lockProductRow(tx, productId))) return { gone: true as const }
      const existing = await tx.productMedia.findUnique({ where: sameBytes })
      if (existing) return { existing }
      const rows = await tx.productMedia.findMany({ where: { productId }, select: { kind: true, position: true, storageKey: true } })
      const fileName = mediaFileName({ slug, position: nextMediaNumber(rows.map((row) => row.storageKey)), ext: type.ext })
      await rename(path.join(staging, 'original'), path.join(staging, fileName))
      for (const derivative of image?.derivatives ?? []) {
        await rename(path.join(staging, `${derivative.width}.${derivative.format}`), path.join(staging, derivativeName(fileName, derivative.width, derivative.format)))
      }
      const folder = randomUUID()
      await publicFolder(path.join(root, 'p'))
      await publicFolder(path.join(root, 'p', productId))
      const target = path.join(root, 'p', productId, folder)
      await rename(staging, target)
      placed = target
      const created = await tx.productMedia.create({
        data: {
          productId,
          kind,
          storageKey: `p/${productId}/${folder}/${fileName}`,
          bytesSha256,
          mime: type.mime,
          bytes: original.length,
          width: image?.width ?? null,
          height: image?.height ?? null,
          position: 1 + Math.max(0, ...rows.filter((row) => row.kind === kind).map((row) => row.position)),
          alt: source?.alt ? { [SOURCE_LOCALE]: source.alt } : {},
          sourceUrl: source?.sourceUrl ?? null,
          externalImageId: source?.externalImageId ?? null,
        },
      })
      await tx.product.update({ where: { id: productId }, data: { mediaVersion: { increment: 1 } } })
      return { created }
    })
    if ('gone' in result) return { ok: false, code: 'not_found' }
    if ('existing' in result) return repeated(result.existing!, source)
    placed = null
    if (userId) {
      await logActivity({ entityType: 'PRODUCT', entityId: productId, userId, tag: 'inventory', action: 'media_added', description: `Added a ${kind} to product ${product.sku}`, metadata: { mediaId: result.created.id, mime: type.mime, bytes: result.created.bytes } })
    }
    return { ok: true, mediaId: result.created.id, deduplicated: false }
  } finally {
    await rm(staging, { recursive: true, force: true })
    // Set only where the row was not committed.
    if (placed) await rm(placed, { recursive: true, force: true })
  }
}

const ORDER = [{ kind: 'desc' as const }, { position: 'asc' as const }, { id: 'asc' as const }]

/** Pictures first, then downloads, each in its order, with the version a reorder names. */
export async function listProductMedia(productId: string): Promise<{ version: number; items: ProductMedia[] }> {
  return db.$transaction(async (tx) => {
    const product = await tx.product.findUnique({ where: { id: productId }, select: { mediaVersion: true } })
    return { version: product?.mediaVersion ?? 0, items: await tx.productMedia.findMany({ where: { productId }, orderBy: ORDER }) }
  }, { isolationLevel: 'RepeatableRead' })
}

export function findProductMedia(id: string): Promise<ProductMedia | null> {
  return db.productMedia.findUnique({ where: { id } })
}

/** `orderedIds`: every file of the product, once. Pictures and downloads are numbered each on their own. `expectedVersion`: the version of the list that was ordered. */
export async function reorderMedia(productId: string, orderedIds: string[], expectedVersion: number): Promise<CopyResult<void>> {
  const masters = await getProductMasterMap()
  if (masters.media !== 'ims') return { ok: false, code: 'not_master', message: 'Not saved: WooCommerce is still the master of the pictures and downloads.' }
  return db.$transaction(async (tx): Promise<CopyResult<void>> => {
    if (!(await lockProductRow(tx, productId))) return { ok: false, code: 'not_found', message: 'There is no such product.' }
    const { mediaVersion } = await tx.product.findUniqueOrThrow({ where: { id: productId }, select: { mediaVersion: true } })
    if (mediaVersion !== expectedVersion) return { ok: false, code: 'conflict', message: 'The pictures or downloads have changed since they were opened. Nothing was saved.' }
    const rows = await tx.productMedia.findMany({ where: { productId }, orderBy: ORDER })
    const byId = new Map(rows.map((row) => [row.id, row]))
    if (orderedIds.length !== rows.length || new Set(orderedIds).size !== rows.length || !orderedIds.every((id) => byId.has(id))) {
      return { ok: false, code: 'invalid', message: 'The new order does not name every picture and download of the product exactly once.' }
    }
    const counts: Record<string, number> = {}
    const moved = orderedIds.map((id) => byId.get(id)!).map((row) => ({ row, position: (counts[row.kind] = (counts[row.kind] ?? 0) + 1) })).filter((entry) => entry.row.position !== entry.position)
    if (moved.length === 0) return { ok: true, value: undefined }
    for (const { row, position } of moved) await tx.productMedia.update({ where: { id: row.id }, data: { position } })
    await tx.product.update({ where: { id: productId }, data: { mediaVersion: { increment: 1 } } })
    return { ok: true, value: undefined }
  })
}

/** The pictures of a product that lack alt text in some language, with those languages. */
export async function missingAlt(productId: string): Promise<{ mediaId: string; locales: ShopLocale[] }[]> {
  const pictures = await db.productMedia.findMany({ where: { productId, kind: 'image' }, orderBy: ORDER, select: { id: true, alt: true } })
  return pictures
    .map(({ id, alt }) => ({ mediaId: id, locales: SHOP_LOCALES.filter((locale) => !String((alt as Record<string, unknown>)[locale] ?? '').trim()) }))
    .filter((entry) => entry.locales.length > 0)
}
