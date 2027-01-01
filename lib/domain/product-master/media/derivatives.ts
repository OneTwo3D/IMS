import sharp, { type Sharp } from 'sharp'

import { stripGif, stripJpeg, stripPng, stripWebp } from './metadata'
import { IMAGE_WIDTHS, type ImageWidth } from './naming'

/**
 * WHAT A FILE IS, AND WHAT IS STORED OF A PICTURE. The type is decided from the bytes alone. The stored picture is the uploaded one with its metadata removed (metadata.ts): JPEG, PNG, WebP and
 * GIF keep their compressed pixels as they are; an animated GIF or WebP keeps its animation. Two cases are encoded anew: a picture that carries a rotation note (the rotation is applied, then
 * the note goes) and AVIF, whose metadata lives inside its container; a 16-bit PNG and a 10 or 12-bit AVIF keep their depth. Beside it a smaller copy is made for every width of IMAGE_WIDTHS not larger than the picture, in webp and jpeg; nothing
 * is ever enlarged.
 */

/** Pixels of all frames together: a small file can hold a giant picture. */
export const MAX_IMAGE_PIXELS = 50_000_000
/** An AVIF is always encoded anew, which takes minutes and gigabytes for a large one, and nothing can end that step early: its own, lower limit. */
export const MAX_AVIF_PIXELS = 16_000_000
/** Longest side, the limit of WebP. */
export const MAX_IMAGE_SIDE = 16_383
/**
 * The longest one step of decoding or encoding may run. The library ends a step that takes longer, at its next report of progress, so a runaway picture does not hold the turn for ever
 * (turn.ts). Far above the steps measured for the other formats at 49 megapixels (under a minute on a loaded server). Reading a header has no such limit, and the encoding of an AVIF reports no
 * progress, so it runs to its end; MAX_AVIF_PIXELS bounds that one. The turn is held until the step has ended.
 */
export const PICTURE_STEP_SECONDS = 300

export type MediaType = { mime: string; ext: 'jpg' | 'png' | 'webp' | 'avif' | 'gif' | 'pdf' | 'zip' }
export type PreparedImage = { bytes: Buffer; width: number; height: number; derivatives: { width: ImageWidth; format: 'webp' | 'jpeg'; bytes: Buffer }[] }
export type ImageRefusal = { ok: false; code: 'too_large' | 'unreadable' | 'too_slow' }

const at = (bytes: Buffer, offset: number, text: string) => bytes.subarray(offset, offset + text.length).toString('latin1') === text

export function sniffMediaType(bytes: Buffer, kind: 'image' | 'download'): MediaType | null {
  if (kind === 'download') {
    if (at(bytes, 0, '%PDF-')) return { mime: 'application/pdf', ext: 'pdf' }
    if (at(bytes, 0, 'PK\x03\x04') || at(bytes, 0, 'PK\x05\x06')) return { mime: 'application/zip', ext: 'zip' }
    return null
  }
  if (at(bytes, 0, '\xff\xd8\xff')) return { mime: 'image/jpeg', ext: 'jpg' }
  if (at(bytes, 0, '\x89PNG\r\n\x1a\n')) return { mime: 'image/png', ext: 'png' }
  if (at(bytes, 0, 'RIFF') && at(bytes, 8, 'WEBP')) return { mime: 'image/webp', ext: 'webp' }
  if (at(bytes, 0, 'GIF87a') || at(bytes, 0, 'GIF89a')) return { mime: 'image/gif', ext: 'gif' }
  if (isStillAvif(bytes)) return { mime: 'image/avif', ext: 'avif' }
  return null
}

/** The file type box names `avif` as its brand or among the compatible ones. A still picture only: an image sequence (`avis` first) is another thing. */
function isStillAvif(bytes: Buffer): boolean {
  if (bytes.length < 16 || !at(bytes, 4, 'ftyp') || at(bytes, 8, 'avis')) return false
  const end = Math.min(bytes.readUInt32BE(0), bytes.length, 256)
  for (let offset = 8; offset + 4 <= end; offset += 4) {
    // Offset 12 is the version number, not a brand.
    if (offset !== 12 && at(bytes, offset, 'avif')) return true
  }
  return false
}

const animatable = (type: MediaType) => type.ext === 'gif' || type.ext === 'webp'
const open = (bytes: Buffer, animated: boolean, seconds: number): Sharp => sharp(bytes, { animated, failOn: 'error', limitInputPixels: MAX_IMAGE_PIXELS }).timeout({ seconds })

/** Reads the header only: nothing is decoded before the size is known to be within the limits. */
type Inspected = { ok: true; frames: number; orientation: number; space: string | undefined; depth: string | undefined; bits: number | undefined }
export async function inspectImage(bytes: Buffer, type: MediaType): Promise<Inspected | ImageRefusal> {
  try {
    const meta = await sharp(bytes, { animated: animatable(type), limitInputPixels: false }).metadata()
    const frames = meta.pages ?? 1
    const frameHeight = meta.pageHeight ?? meta.height
    if (!meta.width || !frameHeight) return { ok: false, code: 'unreadable' }
    if (meta.width > MAX_IMAGE_SIDE || frameHeight > MAX_IMAGE_SIDE || meta.width * frameHeight * frames > (type.ext === 'avif' ? MAX_AVIF_PIXELS : MAX_IMAGE_PIXELS)) return { ok: false, code: 'too_large' }
    return { ok: true, frames, orientation: meta.orientation ?? 1, space: meta.space, depth: meta.depth, bits: meta.bitsPerSample }
  } catch {
    return { ok: false, code: 'unreadable' }
  }
}

const STRIPPERS: Partial<Record<MediaType['ext'], (bytes: Buffer) => Buffer | null>> = { jpg: stripJpeg, png: stripPng, webp: stripWebp, gif: stripGif }

/** Encodes anew, the rotation applied and nothing carried over but the colour profile. */
async function encodeUpright(bytes: Buffer, type: MediaType, { space, depth, bits }: Inspected, seconds: number): Promise<Buffer> {
  let image = open(bytes, false, seconds).autoOrient().keepIccProfile()
  const avifDepth = bits === 10 || bits === 12 ? bits : undefined
  if (space === 'cmyk') image = image.toColourspace('cmyk')
  else if (depth === 'ushort') image = image.toColourspace(space === 'grey16' || space === 'b-w' ? 'grey16' : 'rgb16')
  if (type.ext === 'jpg') return image.jpeg({ quality: 95, chromaSubsampling: '4:4:4' }).toBuffer()
  if (type.ext === 'png') return image.png().toBuffer()
  if (type.ext === 'webp') return image.webp(bytes.includes('VP8L') ? { lossless: true } : { quality: 95 }).toBuffer()
  return image.avif({ quality: 90, effort: 3, chromaSubsampling: '4:4:4', ...(avifDepth ? { bitdepth: avifDepth } : {}) }).toBuffer()
}

/** The picture as it is stored and its smaller copies. The caller has run inspectImage. */
export async function prepareImage(bytes: Buffer, type: MediaType, seconds: number = PICTURE_STEP_SECONDS): Promise<{ ok: true; image: PreparedImage } | ImageRefusal> {
  const inspected = await inspectImage(bytes, type)
  if (!inspected.ok) return inspected
  const { frames, orientation } = inspected
  // A turned animation cannot be written frame by frame here.
  if (frames > 1 && orientation !== 1) return { ok: false, code: 'unreadable' }
  try {
    const strip = orientation === 1 ? STRIPPERS[type.ext] : undefined
    const stored = strip ? strip(bytes) : await encodeUpright(bytes, type, inspected, seconds)
    if (!stored) return { ok: false, code: 'unreadable' }

    const meta = await open(stored, animatable(type), seconds).metadata()
    if (meta.exif || meta.xmp || meta.iptc) return { ok: false, code: 'unreadable' }
    const width = meta.width!
    const height = meta.pageHeight ?? meta.height!
    // Decodes every frame once, so that a cut-off or damaged file is found here also where no smaller copy is made.
    // (In one channel, to keep the memory small; the library's statistics could not be given a time limit.)
    await open(stored, animatable(type), seconds).removeAlpha().toColourspace('b-w').raw().toBuffer()

    const derivatives: PreparedImage['derivatives'] = []
    for (const target of IMAGE_WIDTHS.filter((entry) => entry <= width)) {
      derivatives.push({ width: target, format: 'webp', bytes: await open(stored, frames > 1, seconds).resize({ width: target }).webp({ quality: 82 }).toBuffer() })
      derivatives.push({ width: target, format: 'jpeg', bytes: await open(stored, false, seconds).resize({ width: target }).flatten({ background: '#ffffff' }).jpeg({ quality: 82, mozjpeg: true }).toBuffer() })
    }
    return { ok: true, image: { bytes: stored, width, height, derivatives } }
  } catch (error) {
    // The library says `timeout: NN% complete`.
    return { ok: false, code: error instanceof Error && /\btimeout\b/.test(error.message) ? 'too_slow' : 'unreadable' }
  }
}
