import assert from 'node:assert/strict'
import { randomFillSync } from 'node:crypto'
import { crc32, deflateSync, inflateSync } from 'node:zlib'
import test from 'node:test'
import sharp from 'sharp'

import { prepareImage, sniffMediaType } from '@/lib/domain/product-master/media/derivatives'
import { stripGif } from '@/lib/domain/product-master/media/metadata'
import { withTurn } from '@/lib/domain/product-master/media/turn'
import { animatedGif, assertSameBytes, noise, plain } from '@/tests/support/product-media-fixtures'

/** Files made by hand to carry text past the removal of metadata, and the other fine points of what is stored. */
const PLANT = 'PLANTED-52.2053N'
const plant = Buffer.from(PLANT)

async function prepared(bytes: Buffer) {
  const result = await prepareImage(bytes, sniffMediaType(bytes, 'image')!)
  assert.equal(result.ok, true, result.ok ? '' : result.code)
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

test('JPEG: nothing planted in a segment comes through, and the pixels stay', async () => {
  for (const options of [{}, { progressive: true }, { chromaSubsampling: '4:4:4' }]) {
    const jpeg = await noise(120, 90).jpeg(options).toBuffer()
    for (const [label, source] of [
      ['a segment that only claims to be a colour profile', insert(jpeg, 2, segment(0xe2, Buffer.concat([Buffer.from('ICC_PROFILE\0\x01\x01'), plant])))],
      ['the tail of the Adobe segment', insert(jpeg, 2, segment(0xee, Buffer.concat([Buffer.from('Adobe\0\x64\0\0\0\0\x01'), plant])))],
      ['a DNL segment', insert(jpeg, 2, segment(0xdc, plant))],
    ] as const) {
      const image = await clean(source, `${label} ${JSON.stringify(options)}`)
      assertSameBytes(await pixels(image.bytes), await pixels(jpeg), label)
    }
  }
})

/** 800x600 grey bytes, three channels: noise where `busy` says so, else the one value. */
function picture(busy: (x: number, y: number) => boolean, value: number) {
  const raw = Buffer.alloc(800 * 600 * 3, value)
  let seed = 1
  for (let y = 0; y < 600; y += 1) {
    for (let x = 0; x < 800; x += 1) {
      if (!busy(x, y)) continue
      for (let c = 0; c < 3; c += 1) {
        seed = (seed * 48271) % 2147483647
        raw[(y * 800 + x) * 3 + c] = seed & 0xff
      }
    }
  }
  return sharp(raw, { raw: { width: 800, height: 600, channels: 3 } })
}
const fromFirstScan = (jpeg: Buffer) => jpeg.subarray(jpeg.indexOf(Buffer.from([0xff, 0xda])))

test('JPEG: the compressed picture data of a clean file is stored byte for byte', async () => {
  const top = (_x: number, y: number) => y < 300
  const detail = (x: number, y: number) => x > 100 && x < 300 && y > 100 && y < 200
  for (const [label, source] of [
    ['progressive, detail above white', picture(top, 255).jpeg({ progressive: true })],
    ['progressive, detail above grey', picture(top, 128).jpeg({ progressive: true })],
    ['progressive, detail above orange', picture(top, 255).linear([1, 1, 1], [0, -90, -255]).jpeg({ progressive: true })],
    ['progressive, noise', picture(() => true, 0).jpeg({ progressive: true })],
    ['progressive, detail on white', picture(detail, 255).jpeg({ progressive: true })],
    ['mozjpeg, detail on white', picture(detail, 255).jpeg({ mozjpeg: true })],
    ['baseline, flat grey', picture(() => false, 128).jpeg()],
  ] as const) {
    const jpeg = await source.toBuffer()
    const stored = (await prepared(jpeg)).bytes
    assertSameBytes(fromFirstScan(stored), fromFirstScan(jpeg), label)
    // With the library's own strictness, and with its strictest.
    await sharp(stored).raw().toBuffer()
    await sharp(stored, { failOn: 'warning' }).raw().toBuffer()
  }
})

test('JPEG: bytes directly after the compressed data, before the end marker, are not examined (the stated limit)', async () => {
  const jpeg = await noise(120, 90).jpeg().toBuffer()
  const image = await prepared(insert(jpeg, jpeg.length - 2, plant))
  assert.ok(image.bytes.includes(PLANT))
})

test('JPEG: a false colour profile after the last scan goes, and the data and the end marker stay whole', async () => {
  const late = segment(0xe2, Buffer.concat([Buffer.from('ICC_PROFILE\0\x01\x01'), plant]))
  for (const [label, jpeg] of [['no profile', await noise(120, 90).jpeg().toBuffer()], ['a profile', await noise(120, 90).withIccProfile('p3').jpeg().toBuffer()]] as const) {
    const image = await clean(insert(jpeg, jpeg.length - 2, late), label)
    assertSameBytes(fromFirstScan(image.bytes), fromFirstScan(jpeg), label)
    assertSameBytes((await sharp(image.bytes).metadata()).icc, (await sharp(jpeg).metadata()).icc, label)
  }
})

test('JPEG: two million markers without content are dropped', async () => {
  const jpeg = await noise(40, 40).jpeg().toBuffer()
  const source = insert(jpeg, 2, Buffer.alloc(4_000_000, Buffer.from([0xff, 0x01])))
  const image = await prepared(source)
  assert.ok(image.bytes.length <= jpeg.length, String(image.bytes.length))
  assertSameBytes(await pixels(image.bytes), await pixels(jpeg))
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
      const refused = await prepareImage(source, sniffMediaType(source, 'image')!)
      assert.equal(refused.ok ? 'stored' : refused.code, 'unreadable')
      continue
    }
    assertSameBytes(await pixels((await clean(source, type)).bytes), await pixels(png), type)
  }
  const profiled = await noise(60, 40).withIccProfile('p3').png().toBuffer()
  const iccp = chunks(profiled).find((entry) => entry.type === 'iCCP')!
  const profile = inflateSync(iccp.data.subarray(iccp.data.indexOf(0) + 2))
  const bare = await noise(60, 40).png().toBuffer()
  const named = await clean(withChunk(bare, 'iCCP', Buffer.concat([plant, Buffer.from([0, 0]), deflateSync(profile)])), 'profile name')
  assertSameBytes((await sharp(named.bytes).metadata()).icc, profile)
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
  assert.deepEqual(chunks(image.bytes).map((entry) => entry.type).filter((type) => ['acTL', 'fcTL', 'fdAT'].includes(type)), [])
  assertSameBytes(await pixels(image.bytes), await pixels(png))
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

/** `count` sub-blocks of one byte each. */
const crumbs = (count: number, value: number) => Buffer.alloc(count * 2, Buffer.from([1, value]))

test('GIF: hundreds of thousands of tiny sub-blocks are walked without a buffer for each', async (t) => {
  const gif = await animatedGif(3, 40, 30)
  const loop = gif.indexOf('NETSCAPE2.0')
  const many = 300_000
  const profile = Buffer.concat([Buffer.from([0x21, 0xff, 11]), Buffer.from('ICCRGBG1012'), crumbs(many, 7), Buffer.from([0])])
  const source = insert(insert(gif, loop + 11 + 4, crumbs(many, 2)), loop - 3, profile)
  const cut = t.mock.method(Buffer.prototype, 'subarray')
  const stripped = stripGif(source)
  const made = cut.mock.callCount()
  cut.mock.restore()
  assert.ok(stripped && !stripped.includes('ICCRGBG1012'))
  assert.ok(made < 100, `${made} buffers`)
  assert.equal((await sharp(stripped, { animated: true }).metadata()).loop, 0)
})

test('a step that takes longer than it may is a refusal of its own', async () => {
  // Large and incompressible, so that writing it anew takes several seconds: the library counts whole seconds.
  const raw = randomFillSync(Buffer.alloc(6000 * 6000 * 3))
  const slow = await sharp(raw, { raw: { width: 6000, height: 6000, channels: 3 } }).withMetadata({ orientation: 6 }).png({ compressionLevel: 1 }).toBuffer()
  const result = await prepareImage(slow, sniffMediaType(slow, 'image')!, 1)
  // Only the outcome is compared: a printed difference of picture bytes takes many minutes.
  assert.equal(result.ok ? 'stored' : result.code, 'too_slow')
})

test('a WebP profile that is none is dropped, and a real colour profile is kept in every format', async () => {
  for (const format of ['jpeg', 'png', 'webp', 'avif'] as const) {
    const source = await noise(60, 40).withIccProfile('p3')[format]().toBuffer()
    const profile = (await sharp(source).metadata()).icc
    assert.ok(profile, `PRECONDITION ${format}`)
    assertSameBytes((await sharp((await prepared(source)).bytes).metadata()).icc, profile, format)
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
