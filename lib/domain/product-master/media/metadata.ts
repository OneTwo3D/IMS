import { crc32, deflateSync, inflateSync } from 'node:zlib'

/**
 * TAKING THE METADATA OUT OF A PICTURE WITHOUT TOUCHING ITS PIXELS: the file is rewritten from its own parts, and only the parts that are needed to show the picture are kept. Location, camera,
 * author and comments go, with anything after the end of the picture. What stays is the colour profile (where it is a well formed ICC profile), the animation of a GIF or WebP and its loop, and
 * what a decoder needs; small fields are written from their known values or kept only at their proper length. An animated PNG loses its frames and stays as its still picture. The compressed
 * picture data itself (in a JPEG with whatever stands directly after it), and the inside of a colour profile or of a decoding table, are not examined.
 * Each function answers null for a file it cannot read through; such a file is refused.
 */

const startsWith = (bytes: Buffer, at: number, text: string) => bytes.subarray(at, at + text.length).toString('latin1') === text

/** An ICC profile by its header: it names its own size and carries the signature. */
const isIccProfile = (profile: Buffer) => profile.length >= 132 && profile.readUInt32BE(0) === profile.length && startsWith(profile, 36, 'acsp')

/** Frame, table and scan markers. Everything else outside the JFIF, ICC and Adobe segments goes, DNL among it. */
const isDecodingMarker = (marker: number) => (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc8) || marker === 0xda || marker === 0xdb || marker === 0xdd || marker === 0xde || marker === 0xdf

/**
 * JPEG. The compressed data of a scan is copied whole, to the next marker: it is never cut, since only a decoder knows where the picture in it ends, and a wrong guess damages the picture.
 * Bytes inside it, or directly after it and before the end marker, are therefore not examined. Written into one buffer: a file of millions of empty markers costs no more than any other.
 */
export function stripJpeg(bytes: Buffer): Buffer | null {
  if (bytes[0] !== 0xff || bytes[1] !== 0xd8) return null
  // Never longer than the input: parts are copied, or written shorter.
  const out = Buffer.allocUnsafe(bytes.length)
  let length = bytes.copy(out, 0, 0, 2)
  const icc: { at: number; size: number; sequence: number; count: number }[] = []
  let lastScanEnd: number | null = null
  let i = 2
  while (i + 1 < bytes.length) {
    if (bytes[i] !== 0xff) return null
    const marker = bytes[i + 1]!
    if (marker === 0xff) { i += 1; continue }
    if (marker === 0xd9) {
      // Nothing is needed between the last scan and the end. A profile segment noted there goes with it.
      if (lastScanEnd !== null) {
        length = lastScanEnd
        while (icc.length > 0 && icc[icc.length - 1]!.at >= length) icc.pop()
      }
      out[length] = 0xff
      out[length + 1] = 0xd9
      length += 2
      break
    }
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) { i += 2; continue }
    if (i + 4 > bytes.length) return null
    const size = bytes.readUInt16BE(i + 2)
    const end = i + 2 + size
    if (size < 2 || end > bytes.length) return null
    if (marker === 0xe0) {
      // JFIF: the density is kept, the thumbnail (which may show the picture as it was before an edit) is not.
      if (end - i >= 18 && startsWith(bytes, i + 4, 'JFIF\0')) {
        out.set([0xff, 0xe0, 0, 16], length)
        bytes.copy(out, length + 4, i + 4, i + 16)
        out.set([0, 0], length + 16)
        length += 18
      }
    } else if (marker === 0xe2) {
      if (end - i >= 18 && startsWith(bytes, i + 4, 'ICC_PROFILE\0')) {
        icc.push({ at: length, size: end - i, sequence: bytes[i + 16]!, count: bytes[i + 17]! })
        length += bytes.copy(out, length, i, end)
      }
    } else if (marker === 0xee) {
      // Adobe: version, two flag words and the colour transform, and nothing after them.
      if (end - i >= 16 && startsWith(bytes, i + 4, 'Adobe')) {
        out.set([0xff, 0xee, 0, 14], length)
        bytes.copy(out, length + 4, i + 4, i + 16)
        length += 16
      }
    } else if (isDecodingMarker(marker)) {
      length += bytes.copy(out, length, i, end)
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
      length += bytes.copy(out, length, i, next)
      lastScanEnd = length
      i = next
    }
  }
  if (length < 4 || out[length - 2] !== 0xff || out[length - 1] !== 0xd9) return null

  // The colour profile may be split over segments: they are kept together or not at all.
  const ordered = [...icc].sort((a, b) => a.sequence - b.sequence)
  const whole = ordered.length <= 255 && ordered.every((part, n) => part.sequence === n + 1 && part.count === ordered.length)
  if (icc.length > 0 && !(whole && isIccProfile(Buffer.concat(ordered.map((part) => out.subarray(part.at + 18, part.at + part.size)))))) {
    let write = icc[0]!.at
    for (let n = 0; n < icc.length; n += 1) {
      const from = icc[n]!.at + icc[n]!.size
      const to = icc[n + 1]?.at ?? length
      out.copy(out, write, from, to)
      write += to - from
    }
    length = write
  }
  return out.subarray(0, length)
}

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
/** A profile is far smaller; this bounds what is unpacked to look at it. */
const MAX_PROFILE_BYTES = 4 * 1024 * 1024

/** Chunks without which the picture cannot be read, with the length each may have. */
const PNG_CRITICAL: Record<string, (length: number) => boolean> = {
  IHDR: (length) => length === 13,
  PLTE: (length) => length <= 768 && length % 3 === 0,
  IDAT: () => true,
  IEND: (length) => length === 0,
}
/** The optional chunks that change how the picture looks, kept at their proper length only. Every other optional chunk (text, EXIF, time, animation, private) goes. */
const PNG_OPTIONAL: Record<string, (length: number, colourType: number, palette: number) => boolean> = {
  tRNS: (length, type, palette) => (type === 0 ? length === 2 : type === 2 ? length === 6 : type === 3 && length <= palette),
  gAMA: (length) => length === 4,
  cHRM: (length) => length === 32,
  sRGB: (length) => length === 1,
  sBIT: (length, type) => length === [1, 0, 3, 3, 2, 0, 4][type],
  bKGD: (length, type) => length === (type === 3 ? 1 : type === 2 || type === 6 ? 6 : 2),
  pHYs: (length) => length === 9,
  cICP: (length) => length === 4,
  // The published names of the high range notes, and those of the drafts before them.
  mDCV: (length) => length === 24,
  cLLI: (length) => length === 8,
  mDCv: (length) => length === 24,
  cLLi: (length) => length === 8,
}

function pngChunk(type: string, data: Buffer): Buffer {
  const out = Buffer.alloc(data.length + 12)
  out.writeUInt32BE(data.length, 0)
  out.write(type, 4, 'latin1')
  data.copy(out, 8)
  out.writeUInt32BE(crc32(out.subarray(4, data.length + 8)), data.length + 8)
  return out
}

/** The colour profile chunk written anew under a fixed name (the name is free text), or null where it holds no profile. */
function pngProfile(data: Buffer): Buffer | null {
  const name = data.subarray(0, 80).indexOf(0)
  if (name < 1 || data[name + 1] !== 0) return null
  try {
    const profile = inflateSync(data.subarray(name + 2), { maxOutputLength: MAX_PROFILE_BYTES })
    return isIccProfile(profile) ? pngChunk('iCCP', Buffer.concat([Buffer.from('icc\0\0'), deflateSync(profile)])) : null
  } catch {
    return null
  }
}

export function stripPng(bytes: Buffer): Buffer | null {
  if (!bytes.subarray(0, 8).equals(PNG_SIGNATURE)) return null
  const out: Buffer[] = [PNG_SIGNATURE]
  // Kept chunks that follow one another are taken as one piece.
  let from = 8
  let to = 8
  const flush = () => { if (to > from) out.push(bytes.subarray(from, to)) }
  let colourType = 0
  let palette = 0
  let profiled = false
  for (let i = 8; i + 12 <= bytes.length;) {
    const length = bytes.readUInt32BE(i)
    const end = i + 12 + length
    if (end > bytes.length) return null
    const type = bytes.toString('latin1', i + 4, i + 8)
    let keep = false
    // A capital first letter marks a chunk without which the picture cannot be read.
    if (/^[A-Z]/.test(type)) {
      if (!Object.hasOwn(PNG_CRITICAL, type) || !PNG_CRITICAL[type]!(length)) return null
      if (type === 'IHDR') colourType = bytes[i + 17]!
      if (type === 'PLTE') palette = length / 3
      keep = true
    } else if (type === 'iCCP') {
      const chunk = profiled ? null : pngProfile(bytes.subarray(i + 8, end - 4))
      if (chunk) {
        flush()
        out.push(chunk)
        from = to = end
        profiled = true
      }
    } else {
      keep = Object.hasOwn(PNG_OPTIONAL, type) && PNG_OPTIONAL[type]!(length, colourType, palette)
    }
    if (keep) {
      if (to !== i) { flush(); from = i }
      to = end
    }
    if (type === 'IEND') { flush(); return Buffer.concat(out) }
    i = end
  }
  return null
}

/** Calls `visit` for each chunk of a RIFF list; false where the list cannot be read through, or `visit` says so. */
function riffChunks(bytes: Buffer, visit: (type: string, data: Buffer) => boolean): boolean {
  for (let i = 0; i < bytes.length;) {
    if (i + 8 > bytes.length) return false
    const size = bytes.readUInt32LE(i + 4)
    if (i + 8 + size > bytes.length) return false
    if (!visit(bytes.toString('latin1', i, i + 4), bytes.subarray(i + 8, i + 8 + size))) return false
    i += 8 + size + (size % 2)
  }
  return true
}

const FRAME_PARTS = new Set(['ALPH', 'VP8 ', 'VP8L'])
const WEBP_ICC_FLAG = 0x20

export function stripWebp(bytes: Buffer): Buffer | null {
  if (!startsWith(bytes, 0, 'RIFF') || !startsWith(bytes, 8, 'WEBP')) return null
  // At most a pad byte longer than the input.
  const out = Buffer.alloc(bytes.length + 2)
  out.write('RIFF', 0, 'latin1')
  out.write('WEBP', 8, 'latin1')
  let length = 12
  const open = (type: string) => { const at = length; out.write(type, at, 'latin1'); length += 8; return at }
  const close = (at: number) => { out.writeUInt32LE(length - at - 8, at + 4); length += (length - at) % 2 }
  const put = (type: string, data: Buffer) => { const at = open(type); length += data.copy(out, length); close(at) }
  let flagsAt: number | null = null
  let profiled = false
  const read = riffChunks(bytes.subarray(12, 8 + bytes.readUInt32LE(4)), (type, data) => {
    if (type === 'VP8X') {
      if (data.length !== 10 || flagsAt !== null) return false
      flagsAt = length + 8
      put(type, data)
      // No EXIF, no XMP, and the reserved bytes empty.
      out[flagsAt] = out[flagsAt]! & ~0x0c
      out.fill(0, flagsAt + 1, flagsAt + 4)
    } else if (type === 'ANMF') {
      if (data.length < 16) return false
      const at = open(type)
      length += data.copy(out, length, 0, 16)
      if (!riffChunks(data.subarray(16), (part, content) => { if (FRAME_PARTS.has(part)) put(part, content); return true })) return false
      close(at)
    } else if (type === 'ICCP') {
      if (!profiled && isIccProfile(data)) { put(type, data); profiled = true }
    } else if (type === 'ANIM') {
      if (data.length !== 6) return false
      put(type, data)
    } else if (FRAME_PARTS.has(type)) {
      put(type, data)
    }
    return true
  })
  if (!read) return null
  if (flagsAt !== null && !profiled) out[flagsAt] = out[flagsAt]! & ~WEBP_ICC_FLAG
  out.writeUInt32LE(length - 8, 4)
  return out.subarray(0, length)
}

const GIF_LOOPS = new Set(['NETSCAPE2.0', 'ANIMEXTS1.0'])

export function stripGif(bytes: Buffer): Buffer | null {
  if (bytes.length < 13 || !(startsWith(bytes, 0, 'GIF87a') || startsWith(bytes, 0, 'GIF89a'))) return null
  const table = (flags: number) => (flags & 0x80 ? 3 * 2 ** ((flags & 7) + 1) : 0)
  let i = 13 + table(bytes[10]!)
  // Never longer than the input: blocks are copied, or written shorter.
  const out = Buffer.allocUnsafe(bytes.length)
  let length = bytes.copy(out, 0, 0, i)
  /** The end of a run of length-prefixed blocks, or -1. */
  const afterBlocks = (from: number): number => {
    for (let at = from; at < bytes.length; at += 1 + bytes[at]!) {
      if (bytes[at] === 0) return at + 1
    }
    return -1
  }
  // Both walk a run that afterBlocks has passed, without a buffer for each block: a file can hold millions of them.
  /** Where the content of the loop block begins, or -1. */
  const loopBlock = (from: number): number => {
    for (let at = from; bytes[at] !== 0; at += 1 + bytes[at]!) {
      if (bytes[at]! >= 3 && bytes[at + 1] === 1) return at + 1
    }
    return -1
  }
  /** The content of all the blocks in one buffer. */
  const joined = (from: number): Buffer => {
    let size = 0
    for (let at = from; bytes[at] !== 0; at += 1 + bytes[at]!) size += bytes[at]!
    const content = Buffer.allocUnsafe(size)
    let written = 0
    for (let at = from; bytes[at] !== 0; at += 1 + bytes[at]!) {
      for (let byte = at + 1; byte <= at + bytes[at]!; byte += 1) content[written++] = bytes[byte]!
    }
    return content
  }
  while (i < bytes.length) {
    const start = i
    if (bytes[i] === 0x3b) {
      out[length] = 0x3b
      return out.subarray(0, length + 1)
    }
    if (bytes[i] === 0x2c && i + 10 <= bytes.length) {
      i = afterBlocks(i + 10 + table(bytes[i + 9]!) + 1)
      if (i < 0) return null
      length += bytes.copy(out, length, start, i)
    } else if (bytes[i] === 0x21 && i + 2 < bytes.length) {
      const label = bytes[i + 1]
      i = afterBlocks(i + 2)
      if (i < 0) return null
      if (label === 0xf9 && bytes[start + 2] === 4) {
        // Graphic control, from its fields: disposal and flags, delay, and the transparent index where there is one.
        const flags = bytes[start + 3]! & 0x1f
        out.set([0x21, 0xf9, 4, flags, bytes[start + 4]!, bytes[start + 5]!, flags & 1 ? bytes[start + 6]! : 0, 0], length)
        length += 8
      } else if (label === 0xff && bytes[start + 2] === 11) {
        const name = bytes.toString('latin1', start + 3, start + 14)
        if (GIF_LOOPS.has(name)) {
          const loop = loopBlock(start + 14)
          if (loop >= 0) {
            length += bytes.copy(out, length, start, start + 14)
            out.set([3, 1, bytes[loop + 1]!, bytes[loop + 2]!, 0], length)
            length += 5
          }
        } else if (name === 'ICCRGBG1012' && isIccProfile(joined(start + 14))) {
          length += bytes.copy(out, length, start, i)
        }
      }
    } else {
      return null
    }
  }
  return null
}
