import { createHash, randomUUID } from 'node:crypto'
import { z } from 'zod'
import { chmod, mkdir, mkdtemp, open, rename, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'

import type { Prisma, ProductMedia } from '@/app/generated/prisma/client'
import { logActivity } from '@/lib/activity-log'
import { db } from '@/lib/db'
import { scanFile } from '@/lib/security/file-scan'
import { parseProductMasterMap } from '../groups'
import { getProductMasterMap, PRODUCT_MASTER_SETTING } from '../settings'
import { lockProductRow } from '../copy/service'
import { SHOP_LOCALES, SOURCE_LOCALE, type CopyResult, type LocaleTexts, type PublishedProduct, type ShopLocale } from '../copy/types'
import { prepareImage, sniffMediaType, type MediaType, type PreparedImage } from './derivatives'
import { derivativeName, IMAGE_WIDTHS, mediaFileName, mediaSlug, mediaStorageRoot, nextMediaNumber } from './naming'
import { withTurn } from './turn'

/**
 * THE MEDIA STORE: a product's pictures and downloads, the files under PRODUCT_MEDIA_STORAGE_DIR and one `product_media` row each. It writes there and nowhere else: serving the public copy
 * (PRODUCT_MEDIA_PUBLIC_BASE_URL) is the installation's. Without the folder nothing is stored; there is no default.
 *
 * Files are first written to a folder of their own inside the root, flushed, and moved into place under the product's row lock before the row is committed, so that a refused or failed upload
 * leaves nothing and the same bytes stored twice at once give one row. Where the answer to the commit is lost, the files stay unless the row is certainly absent. The uploaded bytes
 * themselves, which may hold a location, are written only outside the root and only for the scanner.
 *
 * The same bytes again answer with the same row. Its files are looked at first (there, and of the recorded size; a smaller copy, whose size is not recorded, not empty): what is gone or short is
 * made again from the bytes and put back under the same storage key (`restored`). A sound file is never written again.
 *
 * Callers check `product_editor_enabled` and who the master of `media` is (groups.ts), and name that master in `expectMaster` so that it is judged again where the row is written; reorderMedia
 * checks the master itself. Callers know a picture by the returned `mediaId`: one row can answer for several pictures of the shop that have the same bytes, and keeps the first shop id.
 */

export { publicMediaUrl, IMAGE_WIDTHS, mediaFileName } from './naming'

export const MAX_IMAGE_BYTES = 20 * 1024 * 1024
export const MAX_DOWNLOAD_BYTES = 50 * 1024 * 1024
/** How long an upload waits for the preparation of another before it gives up (`busy`). */
const TURN_WAIT_MS = 60_000
const TRANSACTION = { maxWait: 10_000, timeout: 30_000 } as const

export type MediaKind = 'image' | 'download'
export type StoreMediaResult =
  | { ok: true; mediaId: string; deduplicated: boolean; restored?: boolean }
  | { ok: false; code: 'too_large' | 'bad_type' | 'scan_failed' | 'unreadable' | 'too_slow' | 'not_found' | 'not_configured' | 'not_master' | 'busy' | 'storage_failed' }
type Refusal = Extract<StoreMediaResult, { ok: false }>

export type StoreMediaArgs = { productId: string; kind: MediaKind; bytes: Buffer; userId: string | null }
/** What only the import knows. */
export type MediaSource = { sourceUrl: string; externalImageId: string | null; alt: string | null }
export type StoreMediaOptions = { expectMaster?: 'ims' | 'woo'; waitMs?: number }

/** The storage root if it is configured and is a folder that is there. */
export async function usableStorageRoot(): Promise<string | null> {
  const root = mediaStorageRoot()
  if (!root) return null
  return (await stat(root).catch(() => null))?.isDirectory() ? root : null
}

/** A folder or a disk did not let itself be read or written. */
class StorageError extends Error {}
async function onDisk<T>(work: () => Promise<T>): Promise<T> {
  try {
    return await work()
  } catch (error) {
    throw new StorageError(error instanceof Error ? error.message : String(error))
  }
}

/** A clean-up that fails must not take the place of what is being answered. */
const remove = (target: string) => rm(target, { recursive: true, force: true }).catch((error: Error) => console.error(`[product-media] left behind: ${error.message}`))

async function scanned(bytes: Buffer, ext: string): Promise<boolean> {
  const dir = await onDisk(() => mkdtemp(path.join(tmpdir(), 'ims-media-scan-')))
  try {
    const file = path.join(dir, `upload.${ext}`)
    await onDisk(() => writeFile(file, bytes, { mode: 0o600 }))
    const scan = await scanFile(file)
    return scan.status === 'clean' || scan.status === 'skipped'
  } finally {
    await remove(dir)
  }
}

/** Written for another process to read (the public copy is served from this folder), and flushed. */
async function writePublic(file: string, bytes: Buffer): Promise<void> {
  const handle = await open(file, 'wx')
  try {
    await handle.writeFile(bytes)
    await handle.chmod(0o644)
    await handle.sync()
  } finally {
    await handle.close()
  }
}

async function publicFolder(dir: string): Promise<void> {
  await mkdir(dir, { recursive: true })
  await chmod(dir, 0o755)
}

/** The names in a folder reach the disk. */
async function flushFolders(...folders: string[]): Promise<void> {
  for (const folder of folders) {
    const handle = await open(folder, 'r')
    try {
      await handle.sync()
    } finally {
      await handle.close()
    }
  }
}

/** The files of a row by the name each has while staged. */
type FileOfRow = { staged: string; name: string; size: number | null }
function filesOf(row: ProductMedia): FileOfRow[] {
  const original = path.posix.basename(row.storageKey)
  const copies = IMAGE_WIDTHS.filter((width) => row.kind === 'image' && width <= (row.width ?? 0))
  return [
    { staged: 'original', name: original, size: row.bytes },
    ...copies.flatMap((width) => (['webp', 'jpeg'] as const).map((format) => ({ staged: `${width}.${format}`, name: derivativeName(original, width, format), size: null }))),
  ]
}

/** The files of a row that are gone, or not of the size they should have. */
async function lostFiles(root: string, row: ProductMedia): Promise<FileOfRow[]> {
  const folder = path.join(root, path.dirname(row.storageKey))
  const lost: FileOfRow[] = []
  for (const file of filesOf(row)) {
    const found = await stat(path.join(folder, file.name)).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return null
      throw new StorageError(error.message)
    })
    if (!found || (file.size === null ? found.size === 0 : found.size !== file.size)) lost.push(file)
  }
  return lost
}

/** The addresses remembered beside the first; the newest stay. A shop that changes its addresses on every read would else grow the list on every run. */
const MAX_SOURCE_ALIASES = 10

/** A repeat of the same bytes fills in what the row does not have yet and overwrites nothing. Under the product's lock, on the row as it is now. */
async function fill(tx: Prisma.TransactionClient, existing: ProductMedia, source: MediaSource | undefined): Promise<void> {
  if (!source) return
  const alt = existing.alt as Partial<Record<ShopLocale, string>>
  const data = {
    ...(existing.sourceUrl === null ? { sourceUrl: source.sourceUrl } : {}),
    // The same bytes under another address: remembered, so that the import does not download them again.
    ...(existing.sourceUrl !== null && existing.sourceUrl !== source.sourceUrl && !existing.sourceAliases.includes(source.sourceUrl) ? { sourceAliases: [...existing.sourceAliases, source.sourceUrl].slice(-MAX_SOURCE_ALIASES) } : {}),
    ...(existing.externalImageId === null && source.externalImageId !== null ? { externalImageId: source.externalImageId } : {}),
    ...(source.alt && !alt[SOURCE_LOCALE] ? { alt: { ...alt, [SOURCE_LOCALE]: source.alt } } : {}),
  }
  if (Object.keys(data).length > 0) await tx.productMedia.update({ where: { id: existing.id }, data })
}

/** Not `product.update`: a picture is not a change of the product, and updatedAt stays for the scanner feed and an open CSV edit. */
async function raiseMediaVersion(tx: Prisma.TransactionClient, productId: string): Promise<void> {
  await tx.$executeRaw`UPDATE "products" SET "media_version" = "media_version" + 1 WHERE "id" = ${productId}`
}

type Staged = { folder: string; original: Buffer; image: PreparedImage | null }

/** The bytes scanned, prepared and written beside the store. */
async function stage(root: string, kind: MediaKind, type: MediaType, bytes: Buffer, waitMs: number): Promise<{ ok: true; staged: Staged } | Refusal> {
  if (!(await scanned(bytes, type.ext))) return { ok: false, code: 'scan_failed' }
  let image: PreparedImage | null = null
  if (kind === 'image') {
    const turn = await withTurn(waitMs, () => prepareImage(bytes, type))
    if (!turn.ok) return { ok: false, code: 'busy' }
    if (!turn.value.ok) return turn.value
    image = turn.value.image
  }
  const original = image?.bytes ?? bytes
  const folder = await onDisk(() => mkdtemp(path.join(root, '.staging-')))
  try {
    await onDisk(async () => {
      await chmod(folder, 0o755)
      await writePublic(path.join(folder, 'original'), original)
      for (const derivative of image?.derivatives ?? []) await writePublic(path.join(folder, `${derivative.width}.${derivative.format}`), derivative.bytes)
    })
  } catch (error) {
    await remove(folder)
    throw error
  }
  return { ok: true, staged: { folder, original, image } }
}

export async function storeMedia(args: StoreMediaArgs, source?: MediaSource, options: StoreMediaOptions = {}): Promise<StoreMediaResult> {
  try {
    return await store(args, source, options)
  } catch (error) {
    if (!(error instanceof StorageError)) throw error
    console.error(`[product-media] storage failed for product ${args.productId}: ${error.message}`)
    return { ok: false, code: 'storage_failed' }
  }
}

async function store(args: StoreMediaArgs, source: MediaSource | undefined, options: StoreMediaOptions): Promise<StoreMediaResult> {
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
  const slug = mediaSlug(product.copies[0]?.slug ?? (product.name || product.sku))

  const known = await db.productMedia.findUnique({ where: sameBytes })
  // A row whose files are sound needs nothing from these bytes.
  let needed = !known || (await lostFiles(root, known)).length > 0

  for (;;) {
    let staged: Staged | null = null
    if (needed) {
      const made = await stage(root, kind, type, bytes, options.waitMs ?? TURN_WAIT_MS)
      if (!made.ok) return made
      staged = made.staged
    }
    /** The folder of a new row, from when it is in place. */
    let placed: { folder: string; storageKey: string } | null = null
    let committed = false
    try {
      const result = await db.$transaction(async (tx) => {
        if (!(await lockProductRow(tx, productId))) return { refused: 'not_found' as const }
        if (options.expectMaster) {
          const setting = await tx.setting.findUnique({ where: { key: PRODUCT_MASTER_SETTING }, select: { value: true } })
          if (parseProductMasterMap(setting?.value).media !== options.expectMaster) return { refused: 'not_master' as const }
        }
        const existing = await tx.productMedia.findUnique({ where: sameBytes })
        if (existing) {
          const lost = await lostFiles(root, existing)
          // Lost since it was looked at: once more, with the bytes prepared.
          if (lost.length > 0 && !staged) return { again: true as const }
          if (lost.length > 0) {
            const { folder: from, original, image } = staged!
            const folder = path.join(root, path.dirname(existing.storageKey))
            const parents = [path.join(root, 'p'), path.join(root, 'p', productId)]
            await onDisk(async () => {
              for (const dir of [...parents, folder]) await publicFolder(dir)
              // A file the preparation did not make again (another version of the library) stays lost.
              for (const file of lost) await rename(path.join(from, file.staged), path.join(folder, file.name)).catch((error: NodeJS.ErrnoException) => { if (error.code !== 'ENOENT') throw error })
              await flushFolders(folder, ...parents.reverse(), root)
            })
            let row = existing
            if (lost.some((file) => file.staged === 'original')) {
              row = await tx.productMedia.update({ where: { id: existing.id }, data: { bytes: original.length, width: image?.width ?? null, height: image?.height ?? null } })
            }
            const still = await lostFiles(root, row)
            if (still.length > 0) {
              console.error(`[product-media] not every file of ${existing.id} could be put back: ${still.map((file) => file.name).join(', ')}`)
              return { refused: 'storage_failed' as const }
            }
          }
          await fill(tx, existing, source)
          return { existing, restored: lost.length > 0 }
        }
        // The row was there when it was looked at and is gone now.
        if (!staged) return { again: true as const }
        const { folder: from, original, image } = staged
        const rows = await tx.productMedia.findMany({ where: { productId }, select: { kind: true, position: true, storageKey: true } })
        const fileName = mediaFileName({ slug, position: nextMediaNumber(rows.map((row) => row.storageKey)), ext: type.ext })
        const folder = randomUUID()
        const storageKey = `p/${productId}/${folder}/${fileName}`
        const parents = [path.join(root, 'p'), path.join(root, 'p', productId)]
        const target = path.join(root, 'p', productId, folder)
        await onDisk(async () => {
          await rename(path.join(from, 'original'), path.join(from, fileName))
          for (const derivative of image?.derivatives ?? []) {
            await rename(path.join(from, `${derivative.width}.${derivative.format}`), path.join(from, derivativeName(fileName, derivative.width, derivative.format)))
          }
          await flushFolders(from)
          for (const dir of parents) await publicFolder(dir)
          await rename(from, target)
          placed = { folder: target, storageKey }
          await flushFolders(...[...parents].reverse(), root)
        })
        const created = await tx.productMedia.create({
          data: {
            productId,
            kind,
            storageKey,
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
        await raiseMediaVersion(tx, productId)
        return { created }
      }, TRANSACTION)
      committed = true

      if ('refused' in result) return { ok: false, code: result.refused! }
      if ('again' in result) {
        needed = true
        continue
      }
      const row = 'created' in result ? result.created! : result.existing!
      const restored = 'restored' in result && result.restored === true
      if (userId && ('created' in result || restored)) {
        const action = restored ? 'media_restored' : 'media_added'
        await logActivity({ entityType: 'PRODUCT', entityId: productId, userId, tag: 'inventory', action, description: `${restored ? 'Restored the files of' : 'Added'} a ${kind} ${restored ? 'of' : 'to'} product ${product.sku}`, metadata: { mediaId: row.id, mime: row.mime, bytes: row.bytes } })
      }
      return { ok: true, mediaId: row.id, deduplicated: !('created' in result), ...(restored ? { restored } : {}) }
    } finally {
      if (staged) await remove(staged.folder)
      const left = placed as { folder: string; storageKey: string } | null
      if (left && !committed) {
        // The commit may have happened although its answer was lost: the folder goes only where the row is certainly not there.
        // Read behind the product's lock: a commit that is still under way holds it, and is waited for.
        const absent = await db.$transaction(async (tx) => {
          await lockProductRow(tx, productId)
          return (await tx.productMedia.findUnique({ where: { storageKey: left.storageKey }, select: { id: true } })) === null
        }, TRANSACTION).catch(() => false)
        if (absent) await remove(left.folder)
      }
    }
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
export async function reorderMedia(productId: string, orderedIds: string[], expectedVersion: number, userId: string): Promise<CopyResult<void>> {
  const masters = await getProductMasterMap()
  if (masters.media !== 'ims') return { ok: false, code: 'not_master', message: 'Not saved: WooCommerce is still the master of the pictures and downloads.' }
  let sku: string | null = null
  const result = await db.$transaction(async (tx): Promise<CopyResult<void>> => {
    if (!(await lockProductRow(tx, productId))) return { ok: false, code: 'not_found', message: 'There is no such product.' }
    const product = await tx.product.findUniqueOrThrow({ where: { id: productId }, select: { mediaVersion: true, sku: true } })
    const { mediaVersion } = product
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
    await raiseMediaVersion(tx, productId)
    sku = product.sku
    return { ok: true, value: undefined }
  })
  if (result.ok && sku !== null) {
    await logActivity({ entityType: 'PRODUCT', entityId: productId, userId, tag: 'inventory', action: 'media_reordered', description: `Changed the order of the pictures and downloads of product ${sku}` })
  }
  return result
}

/** A picture's alt text as it may be stored: one line of at most 500 characters. Cut between characters, not between the two halves of one. */
export function cleanAlt(alt: string | null | undefined): string {
  const cleaned = alt?.replace(/[\s\p{Cc}\p{Cs}\u202a-\u202e\u2066-\u2069]+/gu, ' ').trim() ?? ''
  return /^[\s\S]{0,500}/u.exec(cleaned)![0]
}

/**
 * THE IMPORT'S WAY TO THE ALT TEXTS, and nobody else's. The shop's text of a language replaces the stored one while WooCommerce masters it (English: `media`, the others: `translations`), judged
 * under the product's lock. A language the shop gives no text for stays. True where the row was written.
 */
export async function setImportedAlt(productId: string, mediaId: string, alt: Partial<Record<ShopLocale, string>>): Promise<boolean> {
  return db.$transaction(async (tx) => {
    if (!(await lockProductRow(tx, productId))) return false
    const setting = await tx.setting.findUnique({ where: { key: PRODUCT_MASTER_SETTING }, select: { value: true } })
    const masters = parseProductMasterMap(setting?.value)
    const row = await tx.productMedia.findFirst({ where: { id: mediaId, productId }, select: { alt: true } })
    if (!row) return false
    const next = { ...(row.alt as Partial<Record<ShopLocale, string>>) }
    let changed = false
    for (const locale of SHOP_LOCALES) {
      const text = cleanAlt(alt[locale])
      if (!text || next[locale] === text || masters[locale === SOURCE_LOCALE ? 'media' : 'translations'] === 'ims') continue
      next[locale] = text
      changed = true
    }
    if (changed) await tx.productMedia.update({ where: { id: mediaId }, data: { alt: next } })
    return changed
  }, TRANSACTION)
}

const LANGUAGE: Record<ShopLocale, string> = { en: 'English', de: 'German', fr: 'French', es: 'Spanish' }

/**
 * REMOVES A PICTURE OR DOWNLOAD of a product, while the IMS masters `media`. Refused while a working copy or the newest publication uses it as its share picture, naming the languages. The row
 * goes; the files stay in the folder, as those of a deleted product do.
 */
export async function deleteProductMedia(productId: string, mediaId: string, userId: string): Promise<CopyResult<void>> {
  let sku: string | null = null
  const result = await db.$transaction(async (tx): Promise<CopyResult<void>> => {
    if (!(await lockProductRow(tx, productId))) return { ok: false, code: 'not_found', message: 'There is no such product.' }
    const setting = await tx.setting.findUnique({ where: { key: PRODUCT_MASTER_SETTING }, select: { value: true } })
    if (parseProductMasterMap(setting?.value).media !== 'ims') return { ok: false, code: 'not_master', message: 'Not removed: WooCommerce is still the master of the pictures and downloads (group media).' }
    const row = await tx.productMedia.findFirst({ where: { id: mediaId, productId }, select: { id: true } })
    if (!row) return { ok: false, code: 'not_found', message: 'There is no such picture or download of this product.' }
    const copies = await tx.productCopy.findMany({ where: { productId }, select: { locale: true, seo: true } })
    const latest = await tx.productPublication.findFirst({ where: { productId }, orderBy: { version: 'desc' }, select: { snapshot: true } })
    const published = (latest?.snapshot as PublishedProduct | undefined)?.locales ?? {}
    const sharedIn = SHOP_LOCALES.filter((locale) => (copies.find((copy) => copy.locale === locale)?.seo as { shareImageMediaId?: string } | undefined)?.shareImageMediaId === mediaId)
    const publishedIn = SHOP_LOCALES.filter((locale) => published[locale]?.seo.shareImageMediaId === mediaId)
    if (sharedIn.length > 0 || publishedIn.length > 0) {
      const where = [sharedIn.length > 0 && `the working copy in ${sharedIn.map((locale) => LANGUAGE[locale]).join(', ')}`, publishedIn.length > 0 && `the published page in ${publishedIn.map((locale) => LANGUAGE[locale]).join(', ')}`].filter(Boolean)
      return { ok: false, code: 'invalid', message: `Not removed: it is the share picture of ${where.join(' and of ')}.` }
    }
    await tx.productMedia.delete({ where: { id: mediaId } })
    await raiseMediaVersion(tx, productId)
    sku = (await tx.product.findUniqueOrThrow({ where: { id: productId }, select: { sku: true } })).sku
    return { ok: true, value: undefined }
  })
  if (result.ok) await logActivity({ entityType: 'PRODUCT', entityId: productId, userId, tag: 'inventory', action: 'media_removed', description: `Removed a picture or download of product ${sku}`, metadata: { mediaId } })
  return result
}

const localeTexts = z.strictObject({ en: z.string().optional(), de: z.string().optional(), fr: z.string().optional(), es: z.string().optional() }).optional()
const mediaTextsSchema = z.strictObject({ alt: localeTexts, title: localeTexts })

/**
 * THE ALT TEXT OR TITLE OF ONE PICTURE OR DOWNLOAD, by language. Only the languages named are written, and an empty text removes that one. English belongs to `media`, the others to
 * `translations`: a change in a group WooCommerce masters is refused naming it. `expectedVersion` is the version of the pictures and downloads that was read, as in reorderMedia; a change raises
 * it. The same texts again change nothing, whatever the version. A picture has an alt text and a download a title; anything else is refused.
 */
export async function setMediaTexts(args: { productId: string; mediaId: string; alt?: LocaleTexts; title?: LocaleTexts; expectedVersion: number; userId: string }): Promise<CopyResult<{ changed: string[] }>> {
  const { productId, mediaId, userId, expectedVersion } = args
  const parsed = mediaTextsSchema.safeParse({ alt: args.alt, title: args.title })
  if (!parsed.success) return { ok: false, code: 'invalid', message: 'Not saved: a text is given per language of the webshop, and an empty text removes one.' }
  const texts = parsed.data
  let sku: string | null = null
  const result = await db.$transaction(async (tx): Promise<CopyResult<{ changed: string[] }>> => {
    if (!(await lockProductRow(tx, productId))) return { ok: false, code: 'not_found', message: 'There is no such product.' }
    const row = await tx.productMedia.findFirst({ where: { id: mediaId, productId }, select: { kind: true, alt: true, title: true } })
    if (!row) return { ok: false, code: 'not_found', message: 'There is no such picture or download of this product.' }
    if (row.kind === 'image' ? texts.title !== undefined : texts.alt !== undefined) return { ok: false, code: 'invalid', message: row.kind === 'image' ? 'Not saved: a picture has an alt text and no title.' : 'Not saved: a download has a title and no alt text.' }
    const masters = parseProductMasterMap((await tx.setting.findUnique({ where: { key: PRODUCT_MASTER_SETTING }, select: { value: true } }))?.value)
    const changed: string[] = []
    const held = new Set<string>()
    const data: { alt?: LocaleTexts; title?: LocaleTexts } = {}
    for (const field of ['alt', 'title'] as const) {
      const next = { ...(row[field] as LocaleTexts) }
      for (const locale of SHOP_LOCALES) {
        const given = texts[field]?.[locale]
        if (given === undefined) continue
        const text = cleanAlt(given)
        if (text === (next[locale] ?? '')) continue
        const group = locale === SOURCE_LOCALE ? 'media' : 'translations'
        if (masters[group] !== 'ims') held.add(group)
        if (text) next[locale] = text
        else delete next[locale]
        changed.push(`${field}.${locale}`)
        data[field] = next
      }
    }
    if (held.size > 0) return { ok: false, code: 'not_master', message: `Not saved: WooCommerce is still the master of these texts (group ${[...held].join(', ')}).` }
    if (changed.length === 0) return { ok: true, value: { changed } }
    const { mediaVersion } = await tx.product.findUniqueOrThrow({ where: { id: productId }, select: { mediaVersion: true } })
    if (mediaVersion !== expectedVersion) return { ok: false, code: 'conflict', message: 'The pictures or downloads have changed since they were opened. Nothing was saved.' }
    await tx.productMedia.update({ where: { id: mediaId }, data })
    await raiseMediaVersion(tx, productId)
    sku = (await tx.product.findUniqueOrThrow({ where: { id: productId }, select: { sku: true } })).sku
    return { ok: true, value: { changed } }
  })
  if (result.ok && sku !== null) await logActivity({ entityType: 'PRODUCT', entityId: productId, userId, tag: 'inventory', action: 'media_texts_changed', description: `Changed picture or download texts of product ${sku}`, metadata: { mediaId, fields: result.value.changed } })
  return result
}

/** The pictures of a product that lack alt text in some language, with those languages. */
export async function missingAlt(productId: string): Promise<{ mediaId: string; locales: ShopLocale[] }[]> {
  const pictures = await db.productMedia.findMany({ where: { productId, kind: 'image' }, orderBy: ORDER, select: { id: true, alt: true } })
  return pictures
    .map(({ id, alt }) => ({ mediaId: id, locales: SHOP_LOCALES.filter((locale) => !String((alt as Record<string, unknown>)[locale] ?? '').trim()) }))
    .filter((entry) => entry.locales.length > 0)
}
