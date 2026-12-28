import assert from 'node:assert/strict'
import { crc32, deflateSync, inflateSync } from 'node:zlib'
import test from 'node:test'
import sharp from 'sharp'

import { prepareImage, sniffMediaType } from '@/lib/domain/product-master/media/derivatives'
import { withTurn } from '@/lib/domain/product-master/media/turn'
import { animatedGif, noise, plain } from '@/tests/support/product-media-fixtures'

/** Files made by hand to carry text past the removal of metadata, and the other fine points of what is stored. */
const PLANT = 'PLANTED-52.2053N'
const plant = Buffer.from(PLANT)

async function prepared(bytes: Buffer) {
  const result = await prepareImage(bytes, sniffMediaType(bytes, 'image')!)
  assert.equal(result.ok, true, JSON.stringify(result))
  return (result as Extract<typeof result, { ok: true }>).image
}
const pixels = (bytes: Buffer) => sharp(bytes).raw().toBuffer()
async function clean(source: Buffer, label: string) {
  assert.ok(source.includes(PLANT), `PRECONDITION ${label}`)
  const image = await prepared(source)
  assert.equal(image.bytes.includes(PLANT), false, label)
  return image
}

const segment = (marker: number, data: Buffer) => Buffer.concat([Buffer.from([0xff, marker, (data.length + 2) >> 8, (data.length + 2) & 0xff]), data])
const insert = (bytes: Buffer, at: number, part: Buffer) => Buffer.concat([bytes.subarray(0, at), part, bytes.subarray(at)])

test('JPEG: nothing planted in a segment or before the end marker comes through, and the pixels stay', async () => {
  for (const options of [{}, { progressive: true }, { chromaSubsampling: '4:4:4' }]) {
    const jpeg = await noise(120, 90).jpeg(options).toBuffer()
    for (const [label, source] of [
      ['a segment that only claims to be a colour profile', insert(jpeg, 2, segment(0xe2, Buffer.concat([Buffer.from('ICC_PROFILE\0\x01\x01'), plant])))],
      ['the tail of the Adobe segment', insert(jpeg, 2, segment(0xee, Buffer.concat([Buffer.from('Adobe\0\x64\0\0\0\0\x01'), plant])))],
      ['a DNL segment', insert(jpeg, 2, segment(0xdc, plant))],
      ['bytes before the end marker', insert(jpeg, jpeg.length - 2, plant)],
      ['many bytes before the end marker', insert(jpeg, jpeg.length - 2, Buffer.alloc(5000, PLANT))],
    ] as const) {
      const image = await clean(source, `${label} ${JSON.stringify(options)}`)
      assert.deepEqual(await pixels(image.bytes), await pixels(jpeg), label)
    }
  }
  // A flat picture, whose data ends in bytes a decoder can do without.
  const flat = await plain(64, 64).jpeg({ chromaSubsampling: '4:4:4' }).toBuffer()
  assert.deepEqual(await pixels((await prepared(flat)).bytes), await pixels(flat))
})

test('JPEG: two million markers without content are dropped', async () => {
  const jpeg = await noise(40, 40).jpeg().toBuffer()
  const source = insert(jpeg, 2, Buffer.alloc(4_000_000, Buffer.from([0xff, 0x01])))
  const image = await prepared(source)
  assert.ok(image.bytes.length <= jpeg.length, String(image.bytes.length))
  assert.deepEqual(await pixels(image.bytes), await pixels(jpeg))
})

function chunk(type: string, data: Buffer): Buffer {
  const body = Buffer.concat([Buffer.from(type, 'latin1'), data])
  const out = Buffer.alloc(body.length + 8)
  out.writeUInt32BE(data.length, 0)
  body.copy(out, 4)
  out.writeUInt32BE(crc32(body), body.length + 4)
  return out
}
function chunks(png: Buffer): { type: string; data: Buffer }[] {
  const found = []
  for (let i = 8; i < png.length; i += 12 + png.readUInt32BE(i)) found.push({ type: png.toString('latin1', i + 4, i + 8), data: png.subarray(i + 8, i + 8 + png.readUInt32BE(i)) })
  return found
}
/** After the header chunk. */
const withChunk = (png: Buffer, type: string, data: Buffer) => insert(png, 33, chunk(type, data))

test('PNG: small chunks of the wrong length, stray frame data and a profile name carry nothing', async () => {
  const png = await noise(60, 40).png().toBuffer()
  for (const type of ['pHYs', 'gAMA', 'cHRM', 'sRGB', 'sBIT', 'bKGD', 'tRNS', 'cICP', 'mDCV', 'cLLI', 'fdAT', 'acTL', 'fcTL', 'quUx', 'QuUx']) {
    const source = withChunk(png, type, plant)
    if (type === 'QuUx') {
      // A chunk marked as needed that nobody knows: the file is refused.
      assert.deepEqual(await prepareImage(source, sniffMediaType(source, 'image')!), { ok: false, code: 'unreadable' })
      continue
    }
    assert.deepEqual(await pixels((await clean(source, type)).bytes), await pixels(png), type)
  }
  const profiled = await noise(60, 40).withIccProfile('p3').png().toBuffer()
  const iccp = chunks(profiled).find((entry) => entry.type === 'iCCP')!
  const profile = inflateSync(iccp.data.subarray(iccp.data.indexOf(0) + 2))
  const bare = await noise(60, 40).png().toBuffer()
  const named = await clean(withChunk(bare, 'iCCP', Buffer.concat([plant, Buffer.from([0, 0]), deflateSync(profile)])), 'profile name')
  assert.deepEqual((await sharp(named.bytes).metadata()).icc, profile)
  const fake = withChunk(bare, 'iCCP', Buffer.concat([Buffer.from('icc\0\0'), deflateSync(Buffer.alloc(200, PLANT))]))
  const without = await prepared(fake)
  assert.equal(chunks(without.bytes).some((entry) => entry.type === 'iCCP'), false)
})

test('PNG: the high-range notes are kept under their published names and the older ones', async () => {
  const png = await noise(20, 20).png().toBuffer()
  for (const [type, length] of [['mDCV', 24], ['cLLI', 8], ['mDCv', 24], ['cLLi', 8]] as const) {
    const image = await prepared(withChunk(png, type, Buffer.alloc(length, 1)))
    assert.ok(chunks(image.bytes).some((entry) => entry.type === type), type)
  }
})

test('PNG: an animated file is stored as its still picture', async () => {
  const png = await noise(60, 40).png().toBuffer()
  const control = Buffer.alloc(26)
  control.writeUInt32BE(60, 4)
  control.writeUInt32BE(40, 8)
  const idat = chunks(png).find((entry) => entry.type === 'IDAT')!.data
  const sequence = Buffer.from([0, 0, 0, 1])
  const end = png.length - 12
  const animated = insert(withChunk(png, 'acTL', Buffer.from([0, 0, 0, 2, 0, 0, 0, 0])), 33 + 20, chunk('fcTL', control))
  const source = insert(animated, animated.length - (png.length - end), Buffer.concat([chunk('fcTL', control), chunk('fdAT', Buffer.concat([sequence, idat]))]))
  const image = await prepared(source)
  assert.deepEqual(chunks(image.bytes).filter((entry) => ['acTL', 'fcTL', 'fdAT'].includes(entry.type)), [])
  assert.deepEqual(await pixels(image.bytes), await pixels(png))
})

test('GIF: the loop and control blocks are written from their fields alone', async () => {
  const gif = await animatedGif(3, 40, 30)
  const loop = gif.indexOf('NETSCAPE2.0')
  const control = gif.indexOf(Buffer.from([0x21, 0xf9, 0x04]))
  assert.ok(loop > 0 && control > 0, 'PRECONDITION')
  const extra = Buffer.concat([Buffer.from([plant.length]), plant])
  for (const [label, source] of [
    ['extra in the loop block', insert(gif, loop + 11 + 4, extra)],
    ['extra in the control block', insert(gif, control + 7, extra)],
    ['a second identifier for the loop', insert(gif, loop + 11 + 4, Buffer.concat([Buffer.from([plant.length + 1, 2]), plant]))],
  ] as const) {
    const image = await clean(source, label)
    const meta = await sharp(image.bytes, { animated: true }).metadata()
    assert.deepEqual([meta.pages, meta.loop, meta.delay], [3, 0, [100, 100, 100]], label)
  }
})

test('a WebP profile that is none is dropped, and a real colour profile is kept in every format', async () => {
  for (const format of ['jpeg', 'png', 'webp', 'avif'] as const) {
    const source = await noise(60, 40).withIccProfile('p3')[format]().toBuffer()
    const profile = (await sharp(source).metadata()).icc
    assert.ok(profile, `PRECONDITION ${format}`)
    assert.deepEqual((await sharp((await prepared(source)).bytes).metadata()).icc, profile, format)
  }
  const webp = await noise(60, 40).withIccProfile('p3').webp().toBuffer()
  const at = webp.indexOf('ICCP') + 8
  const broken = Buffer.from(webp)
  broken.fill(PLANT, at, at + webp.readUInt32LE(at - 4))
  assert.equal((await sharp((await clean(broken, 'ICCP')).bytes).metadata()).icc, undefined)
})

test('the colour depth stays where a picture is encoded anew', async () => {
  const raw = new Uint16Array(64 * 48 * 3).map((_, i) => (i * 97) % 65536)
  const deep = () => sharp(raw, { raw: { width: 64, height: 48, channels: 3 } }).toColourspace('rgb16')
  const png = await prepared(await deep().withMetadata({ orientation: 6 }).png().toBuffer())
  const pngMeta = await sharp(png.bytes).metadata()
  assert.deepEqual([pngMeta.depth, pngMeta.width, pngMeta.height], ['ushort', 48, 64])
  for (const bitdepth of [10, 12] as const) {
    const avif = await prepared(await deep().avif({ bitdepth }).toBuffer())
    assert.equal((await sharp(avif.bytes).metadata()).bitsPerSample, bitdepth)
  }
})

test('one turn at a time, and waiting for it ends', async () => {
  const order: string[] = []
  let release = () => {}
  const first = withTurn(1000, () => new Promise<void>((resolve) => { order.push('first'); release = resolve }))
  const gaveUp = await withTurn(20, async () => { order.push('never') })
  assert.deepEqual(gaveUp, { ok: false })
  const third = withTurn(1000, async () => { order.push('third'); return 3 })
  await new Promise((resolve) => setTimeout(resolve, 10))
  assert.deepEqual(order, ['first'])
  release()
  await first
  assert.deepEqual(await third, { ok: true, value: 3 })
  await assert.rejects(withTurn(1000, async () => { throw new Error('no') }))
  assert.deepEqual(await withTurn(20, async () => 1), { ok: true, value: 1 })
  assert.deepEqual(order, ['first', 'third'])
})
