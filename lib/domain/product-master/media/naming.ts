import path from 'node:path'

/**
 * THE NAMES OF THE MEDIA STORE'S FILES AND THEIR PUBLIC ADDRESSES.
 *
 * A storage key is `p/<productId>/<folder>/<slug>_NN.<ext>`, relative to the storage root: the name follows the live shop's picture naming (slug and a number of two digits or more), and each
 * file has a folder of its own, so that two files never share one and a public address never changes. A derivative lies beside its original as `<slug>_NN-<width>.webp` or `.jpg`.
 * Nothing a person or a source typed reaches a path: the slug is checked, and the file name of an upload is not used.
 */

export const IMAGE_WIDTHS = [160, 320, 640, 960, 1600] as const
export type ImageWidth = (typeof IMAGE_WIDTHS)[number]
export type MediaFormat = 'webp' | 'avif' | 'jpeg'

const EXTENSIONS = ['jpg', 'png', 'webp', 'avif', 'gif', 'pdf', 'zip'] as const
const SLUG = /^[a-z0-9-]{1,200}$/
const STORAGE_KEY = new RegExp(`^p/[A-Za-z0-9_-]{1,100}/[A-Za-z0-9-]{1,100}/[a-z0-9-]{1,200}_\\d{2,9}(-(${IMAGE_WIDTHS.join('|')}))?\\.(${EXTENSIONS.join('|')})$`)

/** The key of a stored file itself, not of a smaller copy: what a row holds. */
const ORIGINAL_KEY = new RegExp(`^p/[A-Za-z0-9_-]{1,100}/[A-Za-z0-9-]{1,100}/[a-z0-9-]{1,200}_\\d{2,9}\\.(${EXTENSIONS.join('|')})$`)

export function mediaFileName(args: { slug: string; position: number; ext: string }): string {
  if (!SLUG.test(args.slug)) throw new Error('A media file name needs a slug of a-z, 0-9 and hyphens, 1 to 200 characters.')
  if (!Number.isInteger(args.position) || args.position < 1) throw new Error('A media file number is a whole number from 1.')
  if (!(EXTENSIONS as readonly string[]).includes(args.ext)) throw new Error('This is not a file type of the media store.')
  return `${args.slug}_${String(args.position).padStart(2, '0')}.${args.ext}`
}

/** The name of the derivative of a stored picture. */
export function derivativeName(fileName: string, width: ImageWidth, format: 'webp' | 'jpeg'): string {
  return fileName.replace(/\.[a-z]+$/, `-${width}.${format === 'jpeg' ? 'jpg' : format}`)
}

/** A slug from a product name or SKU, for a product without an English copy. */
export function mediaSlug(text: string): string {
  const slug = text.normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase().replace(/[^a-z0-9]+/g, '-').slice(0, 150).replace(/^-+|-+$/g, '')
  return slug || 'product'
}

/** One more than the highest number in these storage keys. */
export function nextMediaNumber(storageKeys: readonly string[]): number {
  return 1 + storageKeys.reduce((highest, key) => Math.max(highest, Number(/_(\d+)\.[a-z]+$/.exec(key)?.[1] ?? 0)), 0)
}

/** The file of a storage key under the root, or null for a key that is not one of the store's. */
export function resolveMediaPath(root: string, storageKey: string): string | null {
  if (!STORAGE_KEY.test(storageKey)) return null
  const base = path.resolve(root)
  const resolved = path.resolve(base, storageKey)
  return resolved.startsWith(base + path.sep) ? resolved : null
}

/** The storage root as configured, or null. There is no default folder. */
export function mediaStorageRoot(env: Record<string, string | undefined> = process.env): string | null {
  const root = env.PRODUCT_MEDIA_STORAGE_DIR?.trim()
  return root && path.isAbsolute(root) ? path.resolve(root) : null
}

export class ProductMediaNotConfigured extends Error {
  readonly code = 'public_address_not_set'
  constructor() {
    super('PRODUCT_MEDIA_PUBLIC_BASE_URL is not set to an http or https address, so product media has no public address.')
    this.name = 'ProductMediaNotConfigured'
  }
}

function publicBase(env: Record<string, string | undefined>): string {
  let url: URL
  try {
    url = new URL(env.PRODUCT_MEDIA_PUBLIC_BASE_URL?.trim() ?? '')
  } catch {
    throw new ProductMediaNotConfigured()
  }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) throw new ProductMediaNotConfigured()
  return url.toString().replace(/\/+$/, '')
}

/**
 * The public address of a stored file, or of a derivative where a width is named (webp unless another format is asked). Derivatives exist only for widths not larger than the picture, which the
 * caller reads from the row. No AVIF derivatives are made. Throws ProductMediaNotConfigured where there is no public address: it never makes one up.
 */
export function publicMediaUrl(media: { storageKey: string }, width?: ImageWidth, format?: MediaFormat, env: Record<string, string | undefined> = process.env): string {
  if (format === 'avif') throw new Error('The media store makes no avif derivatives.')
  if (format && !width) throw new Error('A format is asked together with a width: the original has its own.')
  const base = publicBase(env)
  if (!ORIGINAL_KEY.test(media.storageKey)) throw new Error('This is not the storage key of a stored file.')
  if (width && /\.(pdf|zip)$/.test(media.storageKey)) throw new Error('Only a picture has smaller copies: a download has no width.')
  const key = width ? derivativeName(media.storageKey, width, format ?? 'webp') : media.storageKey
  return `${base}/${key.split('/').map(encodeURIComponent).join('/')}`
}
