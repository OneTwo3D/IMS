import assert from 'node:assert/strict'
import sharp from 'sharp'

/** Pictures made for the media store tests. PLACE stands for where a photograph was taken: it must not survive storing. */
export const PLACE = 'SECRET-PLACE-52.2053N-0.1218E'

export const plain = (width = 400, height = 300, background = { r: 200, g: 40, b: 40 }) => sharp({ create: { width, height, channels: 3, background } })

/** Noise, so that a lossy re-encode would change pixels. */
export function noise(width: number, height: number) {
  const raw = Buffer.alloc(width * height * 3)
  for (let i = 0; i < raw.length; i += 1) raw[i] = (i * 7919 + (i >> 5) * 31) & 0xff
  return sharp(raw, { raw: { width, height, channels: 3 } })
}

const exif = {
  IFD0: { ImageDescription: PLACE, Artist: PLACE },
  IFD3: { GPSLatitudeRef: 'N', GPSLatitude: '52/1 12/1 19/1', GPSLongitudeRef: 'E', GPSLongitude: '0/1 7/1 18/1' },
}

export const xmp = `<x:xmpmeta xmlns:x="adobe:ns:meta/"><rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#"><rdf:Description rdf:about="" xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:title>${PLACE}</dc:title></rdf:Description></rdf:RDF></x:xmpmeta>`

export async function located(format: 'jpeg' | 'png' | 'webp' | 'avif' | 'gif', options: { orientation?: number; width?: number; height?: number; lossless?: boolean } = {}): Promise<Buffer> {
  const image = noise(options.width ?? 64, options.height ?? 48)
  if (format === 'gif') return withGifComment(await image.gif().toBuffer())
  const described = image.withExif(exif).withXmp(xmp)
  const tagged = options.orientation ? described.withMetadata({ orientation: options.orientation }) : described
  if (format === 'jpeg') return withJpegTrailer(await tagged.jpeg({ quality: 90 }).toBuffer())
  if (format === 'png') return tagged.png().toBuffer()
  if (format === 'webp') return tagged.webp({ lossless: options.lossless ?? false }).toBuffer()
  return tagged.avif({ quality: 70 }).toBuffer()
}

/** A comment segment, and bytes after the end of the picture (where phones put a second picture and its data). */
function withJpegTrailer(jpeg: Buffer): Buffer {
  const text = Buffer.from(PLACE)
  const comment = Buffer.concat([Buffer.from([0xff, 0xfe, 0, text.length + 2]), text])
  return Buffer.concat([jpeg.subarray(0, 2), comment, jpeg.subarray(2), Buffer.from(`trailer ${PLACE}`)])
}

/** A comment block after the header and colour table, and bytes after the end. */
export function withGifComment(gif: Buffer): Buffer {
  const start = 13 + (gif[10]! & 0x80 ? 3 * 2 ** ((gif[10]! & 7) + 1) : 0)
  const text = Buffer.from(PLACE)
  return Buffer.concat([gif.subarray(0, start), Buffer.from([0x21, 0xfe, text.length]), text, Buffer.from([0]), gif.subarray(start), Buffer.from(PLACE)])
}

export async function animatedGif(frames = 3, width = 200, height = 100): Promise<Buffer> {
  const raw = Buffer.alloc(width * height * frames * 3)
  for (let frame = 0; frame < frames; frame += 1) raw.fill((frame * 90) & 0xff, frame * width * height * 3, (frame + 1) * width * height * 3)
  return sharp(raw, { raw: { width, height: height * frames, channels: 3, pageHeight: height } }).gif({ loop: 0, delay: Array.from({ length: frames }, () => 100) }).toBuffer()
}

/** A PNG that says it is huge: a small file, a giant picture. */
export async function giantPng(width: number, height: number): Promise<Buffer> {
  return sharp({ create: { width, height, channels: 3, background: { r: 0, g: 0, b: 0 } }, limitInputPixels: false }).png({ compressionLevel: 9 }).toBuffer()
}

export const PDF = Buffer.from('%PDF-1.7\n1 0 obj<<>>endobj\ntrailer<<>>\n%%EOF\n')
export const ZIP = Buffer.concat([Buffer.from('PK\x05\x06', 'latin1'), Buffer.alloc(18)])
export const SVG = Buffer.from('<?xml version="1.0"?><svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"><script>alert(1)</script></svg>')

/** Never deepEqual on pictures: a failing one prints a difference that takes gigabytes. */
export function assertSameBytes(actual: Buffer | undefined, expected: Buffer | undefined, label = 'bytes'): void {
  assert.ok(actual === expected || (actual !== undefined && expected !== undefined && actual.equals(expected)), `${label}: the bytes differ (${actual?.length} and ${expected?.length})`)
}
