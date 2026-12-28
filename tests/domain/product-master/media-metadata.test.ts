import assert from 'node:assert/strict'
import test from 'node:test'
import sharp from 'sharp'

import { inspectImage, prepareImage, sniffMediaType, MAX_IMAGE_PIXELS } from '@/lib/domain/product-master/media/derivatives'
import { PDF, PLACE, SVG, ZIP, animatedGif, assertSameBytes, giantPng, located, noise, plain } from '@/tests/support/product-media-fixtures'

const pixels = (bytes: Buffer) => sharp(bytes).raw().toBuffer()

async function prepared(bytes: Buffer) {
  const type = sniffMediaType(bytes, 'image')
  assert.ok(type, 'not sniffed')
  const inspected = await inspectImage(bytes, type!)
  assert.equal(inspected.ok, true, JSON.stringify(inspected))
  const result = await prepareImage(bytes, type!)
  assert.equal(result.ok, true, result.ok ? '' : result.code)
  return (result as Extract<typeof result, { ok: true }>).image
}

async function assertClean(bytes: Buffer) {
  const meta = await sharp(bytes).metadata()
  assert.equal(meta.exif, undefined, 'EXIF left')
  assert.equal(meta.xmp, undefined, 'XMP left')
  assert.equal(meta.iptc, undefined, 'IPTC left')
  assert.equal(bytes.includes(PLACE), false, 'the text is still in the file')
  assert.equal(bytes.includes('GPS'), false)
}

test('the type comes from the bytes: the five picture formats, PDF and ZIP, and no SVG', async () => {
  for (const format of ['jpeg', 'png', 'webp', 'avif', 'gif'] as const) {
    const bytes = await plain()[format]().toBuffer()
    assert.equal(sniffMediaType(bytes, 'image')?.mime, `image/${format}`, format)
    assert.equal(sniffMediaType(bytes, 'download'), null)
  }
  // An AVIF may name the general image file brand first and avif among those it is compatible with; a sequence is refused.
  const ftyp = (...brands: string[]) => Buffer.concat([Buffer.from([0, 0, 0, 8 + brands.length * 4 + 4]), Buffer.from(`ftyp${brands[0]}\0\0\0\0${brands.slice(1).join('')}`, 'latin1')])
  assert.equal(sniffMediaType(ftyp('mif1', 'miaf', 'avif'), 'image')?.mime, 'image/avif')
  assert.equal(sniffMediaType(ftyp('avis', 'avif'), 'image'), null)
  assert.equal(sniffMediaType(ftyp('heic', 'mif1'), 'image'), null)
  assert.equal(sniffMediaType(PDF, 'download')?.mime, 'application/pdf')
  assert.equal(sniffMediaType(ZIP, 'download')?.mime, 'application/zip')
  for (const bytes of [SVG, PDF, ZIP, Buffer.from('GIF8'), Buffer.from('<html>'), Buffer.alloc(0)]) assert.equal(sniffMediaType(bytes, 'image'), null, bytes.toString('latin1').slice(0, 20))
  assert.equal(sniffMediaType(SVG, 'download'), null)
})

test('a JPEG, PNG, WebP or GIF loses its location and other metadata and keeps its pixels', async () => {
  for (const [format, lossless] of [['jpeg', false], ['png', false], ['webp', false], ['webp', true], ['gif', false]] as const) {
    const source = await located(format, { lossless })
    assert.equal(source.includes(PLACE), true, `PRECONDITION ${format}`)
    const image = await prepared(source)
    await assertClean(image.bytes)
    assertSameBytes(await pixels(image.bytes), await pixels(source), `${format} pixels changed`)
    assert.deepEqual([image.width, image.height], [64, 48])
  }
})

test('the rotation a camera noted is applied before the note is removed', async () => {
  for (const format of ['jpeg', 'png', 'webp', 'avif'] as const) {
    const source = await located(format, { orientation: 6 })
    const image = await prepared(source)
    await assertClean(image.bytes)
    const meta = await sharp(image.bytes).metadata()
    assert.deepEqual([image.width, image.height, meta.width, meta.height, meta.orientation ?? 1], [48, 64, 48, 64, 1], format)
  }
})

test('an AVIF loses its metadata', async () => {
  const source = await located('avif')
  assert.equal(source.includes(PLACE), true, 'PRECONDITION')
  await assertClean((await prepared(source)).bytes)
})

test('an animated GIF keeps its frames and its loop', async () => {
  const source = await animatedGif(3, 200, 100)
  const image = await prepared(source)
  const meta = await sharp(image.bytes, { animated: true }).metadata()
  assert.deepEqual([meta.pages, meta.loop, image.width, image.height], [3, 0, 200, 100])
  const webp = image.derivatives.find((entry) => entry.width === 160 && entry.format === 'webp')!
  assert.equal((await sharp(webp.bytes, { animated: true }).metadata()).pages, 3)
})

test('derivatives exist for every width not larger than the original, in webp and jpeg, and are never upscaled', async () => {
  for (const [width, expected] of [[100, []], [160, [160]], [700, [160, 320, 640]], [2000, [160, 320, 640, 960, 1600]]] as const) {
    const image = await prepared(await noise(width, 200).png().toBuffer())
    for (const format of ['webp', 'jpeg'] as const) {
      const made = image.derivatives.filter((entry) => entry.format === format)
      assert.deepEqual(made.map((entry) => entry.width), expected, `${width} ${format}`)
      for (const entry of made) {
        const meta = await sharp(entry.bytes).metadata()
        assert.deepEqual([meta.format, meta.width], [format, entry.width])
      }
    }
  }
})

test('a picture with more pixels than the limit is refused from its header, and a broken one is unreadable', async () => {
  const giant = await giantPng(10_000, 6_000)
  assert.ok(giant.length < 1_000_000 && 10_000 * 6_000 > MAX_IMAGE_PIXELS, 'PRECONDITION')
  assert.deepEqual(await inspectImage(giant, sniffMediaType(giant, 'image')!), { ok: false, code: 'too_large' })
  const long = await plain(10, 17_000).png().toBuffer()
  assert.deepEqual(await inspectImage(long, sniffMediaType(long, 'image')!), { ok: false, code: 'too_large' })
  const many = await animatedGif(60, 1000, 1000)
  assert.deepEqual(await inspectImage(many, sniffMediaType(many, 'image')!), { ok: false, code: 'too_large' })
  for (const format of ['jpeg', 'png', 'webp', 'gif'] as const) {
    const whole = await noise(300, 300)[format]().toBuffer()
    const half = whole.subarray(0, Math.floor(whole.length / 2))
    const result = await prepareImage(half, sniffMediaType(half, 'image')!)
    assert.deepEqual(result, { ok: false, code: 'unreadable' }, format)
  }
})

test('an AVIF may hold 16 million pixels and no more; the other formats keep the general limit', async () => {
  const judged = async (width: number, format: 'avif' | 'png') => {
    const bytes = await plain(width, 4000)[format](format === 'avif' ? { effort: 0 } : {}).toBuffer()
    const result = await inspectImage(bytes, sniffMediaType(bytes, 'image')!)
    return result.ok ? 'ok' : result.code
  }
  assert.equal(await judged(4000, 'avif'), 'ok')
  assert.equal(await judged(4001, 'avif'), 'too_large')
  assert.equal(await judged(4001, 'png'), 'ok')
})
