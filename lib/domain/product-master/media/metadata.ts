/**
 * TAKING THE METADATA OUT OF A PICTURE WITHOUT TOUCHING ITS PIXELS: the file is rewritten from its own parts, and only the parts that are needed to show the picture are kept. Location, camera,
 * author and comments go, with anything after the end of the picture. What stays is the colour profile, the animation and its loop, and what a decoder needs.
 * Each function answers null for a file it cannot read through; such a file is refused.
 */

const startsWith = (bytes: Buffer, at: number, text: string) => bytes.subarray(at, at + text.length).toString('latin1') === text

/** JPEG: every application segment and comment goes, but for JFIF (without its thumbnail), the ICC profile and Adobe's colour note. */
export function stripJpeg(bytes: Buffer): Buffer | null {
  if (bytes[0] !== 0xff || bytes[1] !== 0xd8) return null
  const out: Buffer[] = [bytes.subarray(0, 2)]
  let i = 2
  while (i + 1 < bytes.length) {
    if (bytes[i] !== 0xff) return null
    const marker = bytes[i + 1]!
    if (marker === 0xff) { i += 1; continue }
    if (marker === 0xd9) return Buffer.concat([...out, bytes.subarray(i, i + 2)])
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) { out.push(bytes.subarray(i, i + 2)); i += 2; continue }
    if (i + 4 > bytes.length) return null
    const end = i + 2 + bytes.readUInt16BE(i + 2)
    if (end < i + 4 || end > bytes.length) return null
    const segment = bytes.subarray(i, end)
    if (marker === 0xe0) {
      // JFIF: the density is kept, the thumbnail (which may show the picture as it was before an edit) is not.
      if (startsWith(segment, 4, 'JFIF\0') && segment.length >= 18) out.push(Buffer.from([0xff, 0xe0, 0, 16, ...segment.subarray(4, 16), 0, 0]))
    } else if (marker === 0xe2) {
      if (startsWith(segment, 4, 'ICC_PROFILE\0')) out.push(segment)
    } else if (marker === 0xee) {
      if (startsWith(segment, 4, 'Adobe')) out.push(segment)
    } else if (!((marker >= 0xe0 && marker <= 0xef) || marker === 0xfe)) {
      out.push(segment)
    }
    i = end
    if (marker === 0xda) {
      // The compressed data runs to the next marker that is neither a stuffed byte nor a restart.
      let next = i
      while (next + 1 < bytes.length) {
        if (bytes[next] === 0xff) {
          const following = bytes[next + 1]!
          if (following !== 0x00 && following !== 0xff && !(following >= 0xd0 && following <= 0xd7)) break
        }
        next += 1
      }
      if (next + 1 >= bytes.length) return null
      out.push(bytes.subarray(i, next))
      i = next
    }
  }
  return null
}

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
/** The optional chunks that change how the picture looks. Every other optional chunk (text, EXIF, time, private) goes. */
const PNG_KEPT = new Set(['tRNS', 'gAMA', 'cHRM', 'sRGB', 'iCCP', 'sBIT', 'bKGD', 'pHYs', 'cICP', 'mDCv', 'cLLi', 'acTL', 'fcTL', 'fdAT'])

export function stripPng(bytes: Buffer): Buffer | null {
  if (!bytes.subarray(0, 8).equals(PNG_SIGNATURE)) return null
  const out: Buffer[] = [PNG_SIGNATURE]
  for (let i = 8; i + 12 <= bytes.length;) {
    const end = i + 12 + bytes.readUInt32BE(i)
    if (end > bytes.length) return null
    const type = bytes.subarray(i + 4, i + 8).toString('latin1')
    // A capital first letter marks a chunk without which the picture cannot be read.
    if (/^[A-Z]/.test(type) || PNG_KEPT.has(type)) out.push(bytes.subarray(i, end))
    if (type === 'IEND') return Buffer.concat(out)
    i = end
  }
  return null
}

function riffChunks(bytes: Buffer): { type: string; data: Buffer }[] | null {
  const chunks: { type: string; data: Buffer }[] = []
  for (let i = 0; i < bytes.length;) {
    if (i + 8 > bytes.length) return null
    const size = bytes.readUInt32LE(i + 4)
    if (i + 8 + size > bytes.length) return null
    chunks.push({ type: bytes.subarray(i, i + 4).toString('latin1'), data: bytes.subarray(i + 8, i + 8 + size) })
    i += 8 + size + (size % 2)
  }
  return chunks
}

function riffChunk(type: string, data: Buffer): Buffer {
  const head = Buffer.alloc(8)
  head.write(type, 0, 'latin1')
  head.writeUInt32LE(data.length, 4)
  return Buffer.concat([head, data, Buffer.alloc(data.length % 2)])
}

const FRAME_PARTS = new Set(['ALPH', 'VP8 ', 'VP8L'])
const WEBP_KEPT = new Set([...FRAME_PARTS, 'VP8X', 'ANIM', 'ANMF', 'ICCP'])

export function stripWebp(bytes: Buffer): Buffer | null {
  if (!startsWith(bytes, 0, 'RIFF') || !startsWith(bytes, 8, 'WEBP')) return null
  const chunks = riffChunks(bytes.subarray(12, 8 + bytes.readUInt32LE(4)))
  if (!chunks) return null
  const out: Buffer[] = []
  for (const { type, data } of chunks) {
    if (!WEBP_KEPT.has(type)) continue
    if (type === 'VP8X') {
      const flags = Buffer.from(data)
      flags[0] = flags[0]! & ~0x0c // no EXIF, no XMP
      out.push(riffChunk(type, flags))
    } else if (type === 'ANMF') {
      const parts = riffChunks(data.subarray(16))
      if (!parts) return null
      out.push(riffChunk(type, Buffer.concat([data.subarray(0, 16), ...parts.filter((part) => FRAME_PARTS.has(part.type)).map((part) => riffChunk(part.type, part.data))])))
    } else {
      out.push(riffChunk(type, data))
    }
  }
  const body = Buffer.concat([Buffer.from('WEBP'), ...out])
  return riffChunk('RIFF', body)
}

/** Application blocks that change what is shown: the loop count and the colour profile. */
const GIF_APPLICATIONS = new Set(['NETSCAPE2.0', 'ANIMEXTS1.0', 'ICCRGBG1012'])

export function stripGif(bytes: Buffer): Buffer | null {
  if (bytes.length < 13 || !(startsWith(bytes, 0, 'GIF87a') || startsWith(bytes, 0, 'GIF89a'))) return null
  const table = (flags: number) => (flags & 0x80 ? 3 * 2 ** ((flags & 7) + 1) : 0)
  let i = 13 + table(bytes[10]!)
  const out: Buffer[] = [bytes.subarray(0, i)]
  /** The end of a run of length-prefixed blocks, or -1. */
  const afterBlocks = (from: number): number => {
    for (let at = from; at < bytes.length; at += 1 + bytes[at]!) {
      if (bytes[at] === 0) return at + 1
    }
    return -1
  }
  while (i < bytes.length) {
    const start = i
    if (bytes[i] === 0x3b) return Buffer.concat([...out, bytes.subarray(i, i + 1)])
    if (bytes[i] === 0x2c && i + 10 <= bytes.length) {
      i = afterBlocks(i + 10 + table(bytes[i + 9]!) + 1)
      if (i < 0) return null
      out.push(bytes.subarray(start, i))
    } else if (bytes[i] === 0x21 && i + 2 < bytes.length) {
      const label = bytes[i + 1]
      const application = label === 0xff ? bytes.subarray(i + 3, i + 3 + bytes[i + 2]!).toString('latin1') : ''
      i = afterBlocks(i + 2)
      if (i < 0) return null
      if (label === 0xf9 || GIF_APPLICATIONS.has(application)) out.push(bytes.subarray(start, i))
    } else {
      return null
    }
  }
  return null
}
