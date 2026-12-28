import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { mkdtemp, readdir, rm } from 'node:fs/promises'
import type { LookupAddress } from 'node:dns'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test, { mock } from 'node:test'
import { config } from 'dotenv'

import { PDF, SVG, plain } from '@/tests/support/product-media-fixtures'

/**
 * FETCHING A PICTURE BY ADDRESS (lib/domain/product-master/media/ingest.ts). `node:https` is replaced, so nothing leaves; connectorFetch and everything above it run as written. The replaced
 * request asks the caller's DNS lookup as Node does, so a refusal there is the real one. GATED on RUN_DB_RETENTION_TESTS (npm run test:db).
 */
const skip = process.env.RUN_DB_RETENTION_TESTS !== '1'
if (skip && process.env.REQUIRE_DB_RETENTION_TESTS === '1') {
  throw new Error('REQUIRE_DB_RETENTION_TESTS=1 but RUN_DB_RETENTION_TESTS is not 1, so every test in tests/db/product-media-ingest.test.ts would have been skipped')
}

type Answer = { status?: number; body?: Buffer; headers?: Record<string, string>; hang?: boolean; before?: () => Promise<unknown> }
const answers: Answer[] = []
/** Every request that reached the wire: host, path and the address the socket would connect to. */
const sent: { host: string; path: string; address: string }[] = []

function request(options: { hostname: string; path: string; lookup: (host: string, o: unknown, cb: (e: Error | null, address: string, family: number) => void) => void }, onResponse: (message: EventEmitter) => void) {
  const req = Object.assign(new EventEmitter(), {
    write: () => {},
    destroy: (error: Error) => { queueMicrotask(() => { req.emit('error', error); req.emit('close') }) },
    end: () => {
      const answer = answers.shift() ?? {}
      const go = (address: string) => {
        sent.push({ host: options.hostname, path: options.path, address })
        if (answer.hang) return
        const message = Object.assign(new EventEmitter(), { statusCode: answer.status ?? 200, statusMessage: '', headers: answer.headers ?? {}, destroy: () => {} })
        void (answer.before?.() ?? Promise.resolve()).then(() => { void onResponse(message); message.emit('data', answer.body ?? Buffer.alloc(0)); message.emit('end'); req.emit('close') })
      }
      // An address literal is not looked up by Node.
      if (/^[\d.]+$|:/.test(options.hostname)) return go(options.hostname)
      options.lookup(options.hostname, {}, (error, address) => (error ? req.destroy(error) : go(address)))
    },
  })
  return req
}
mock.module('node:https', { namedExports: { request } })

const dns = (...addresses: string[]) => async (): Promise<LookupAddress[]> => addresses.map((address) => ({ address, family: address.includes(':') ? 6 : 4 }))
const PUBLIC = dns('93.184.216.34')

test('fetching a product picture', { skip }, async (t) => {
  config({ path: '.env.local', quiet: true })
  config({ quiet: true })
  const { db } = await import('@/lib/db')
  const { ingestMediaFromUrl } = await import('@/lib/domain/product-master/media/ingest')
  const { MAX_IMAGE_BYTES } = await import('@/lib/domain/product-master/media/store')
  const RUN = `ingest-${process.pid}-${randomUUID().slice(0, 8)}`.toLowerCase()
  const root = await mkdtemp(path.join(tmpdir(), 'media-ingest-'))
  const env = { ...process.env }
  const SETTING = 'product_master_groups'
  const previous = await db.setting.findUnique({ where: { key: SETTING } })
  const productIds: string[] = []
  const product = async (suffix: string) => {
    const created = await db.product.create({ data: { sku: `${RUN}-${suffix}`, name: 'Nozzle' }, select: { id: true } })
    productIds.push(created.id)
    return created.id
  }
  t.beforeEach(async () => {
    process.env.PRODUCT_MEDIA_STORAGE_DIR = root
    // Neither a private-address allowance of the connectors nor a wide response limit reaches this fetch.
    process.env.CONNECTOR_PRIVATE_IP_ALLOWLIST = '10.0.0.0/8,192.168.0.0/16'
    process.env.CONNECTOR_FETCH_MAX_RESPONSE_BYTES = String(500 * 1024 * 1024)
    await db.setting.deleteMany({ where: { key: SETTING } })
    answers.length = 0
    sent.length = 0
  })
  t.after(async () => {
    process.env = env
    await db.product.deleteMany({ where: { id: { in: productIds } } })
    await db.setting.deleteMany({ where: { key: SETTING } })
    if (previous) await db.setting.create({ data: { key: previous.key, value: previous.value } })
    await rm(root, { recursive: true, force: true })
  })

  const URL_ = 'https://shop.example.test/wp-content/uploads/a.jpg'
  const ingest = (productId: string, url: string, lookup = PUBLIC, more: { externalImageId?: string; alt?: string } = {}) =>
    ingestMediaFromUrl({ productId, url, externalImageId: more.externalImageId ?? null, alt: more.alt ?? null }, { lookup })
  const code = async (result: ReturnType<typeof ingest>) => {
    const value = await result
    return value.ok ? 'ok' : value.code
  }

  await t.test('a picture is fetched and stored with its address, the shop id and the English alt text; the same one again adds nothing', async () => {
    const id = await product('ok')
    const body = await plain().jpeg().toBuffer()
    answers.push({ body, headers: { 'content-type': 'text/html' } }, { body })
    const first = await ingest(id, URL_, PUBLIC, { externalImageId: '4711', alt: ' A\nnozzle ' })
    assert.equal(first.ok, true, JSON.stringify(first))
    const again = await ingest(id, URL_, PUBLIC, { externalImageId: '4711', alt: 'Another' })
    assert.deepEqual([again.ok && again.deduplicated, again.ok && again.mediaId], [true, first.ok && first.mediaId])
    const row = await db.productMedia.findFirstOrThrow({ where: { productId: id } })
    assert.deepEqual([row.sourceUrl, row.externalImageId, row.alt, row.mime, await db.productMedia.count({ where: { productId: id } })], [URL_, '4711', { en: 'A nozzle' }, 'image/jpeg', 1])
    assert.deepEqual(sent.map((entry) => entry.address), ['93.184.216.34', '93.184.216.34'])
  })

  await t.test('only https addresses of an ordinary shape are asked for', async () => {
    const id = await product('url')
    for (const url of ['http://shop.example.test/a.jpg', 'file:///etc/passwd', 'ftp://shop.example.test/a', 'data:image/png;base64,AA==', 'not a url', 'https://user:pw@shop.example.test/a.jpg', 'https://shop.example.test:8443/a.jpg', `https://shop.example.test/${'a'.repeat(3000)}`]) {
      assert.equal(await code(ingest(id, url)), 'bad_url', url.slice(0, 60))
    }
    assert.equal(sent.length, 0)
  })

  await t.test('a private, local or special address is refused, written as an address or answered by DNS', async () => {
    const id = await product('private')
    for (const host of ['127.0.0.1', '10.1.2.3', '192.168.1.10', '172.16.0.1', '169.254.169.254', '0.0.0.0', '100.64.0.1', '192.0.0.8', '2130706433', '0x7f.1', '[::1]', '[fd00::1]', '[::ffff:10.0.0.1]', '[::ffff:a00:1]', '[64:ff9b::a00:1]', '[2002:a00:1::]', '[ff02::1]', 'localhost', 'metadata.google.internal']) {
      assert.equal(await code(ingest(id, `https://${host}/a.jpg`)), 'blocked_address', host)
    }
    for (const answer of [['10.0.0.5'], ['93.184.216.34', '192.168.0.1'], ['::1'], ['fe80::1'], ['2002:c0a8:101::1'], ['169.254.169.254']]) {
      assert.equal(await code(ingest(id, URL_, dns(...answer))), 'blocked_address', answer.join(','))
    }
    assert.equal(sent.length, 0)
  })

  await t.test('a redirect to another host is refused and not asked for, one on the same host is followed, and DNS is judged again on it', async () => {
    const id = await product('redirect')
    const body = await plain().png().toBuffer()
    for (const location of ['https://other.example.test/a.jpg', 'https://10.0.0.1/a.jpg', 'http://shop.example.test/a.jpg', 'https://shop.example.test:8443/a.jpg']) {
      sent.length = 0
      answers.push({ status: 302, headers: { location } })
      assert.equal(await code(ingest(id, URL_)), 'redirect_refused', location)
      assert.equal(sent.length, 1, location)
    }
    answers.push({ status: 301, headers: { location: '/b.png' } }, { body })
    assert.equal(await code(ingest(id, URL_)), 'ok')
    // The name answers a public address first and a private one for the second request.
    let calls = 0
    sent.length = 0
    answers.push({ status: 302, headers: { location: '/c.png' } }, { body })
    assert.equal(await code(ingest(id, URL_, async () => (calls++ === 0 ? PUBLIC() : dns('127.0.0.1')()))), 'blocked_address')
    assert.equal(sent.length, 1)
  })

  await t.test('what answers is judged by its bytes, its size and its status', async () => {
    const id = await product('answers')
    for (const [answer, expected] of [
      [{ body: Buffer.from('<html>no</html>'), headers: { 'content-type': 'image/jpeg' } }, 'not_a_picture'],
      [{ body: SVG, headers: { 'content-type': 'image/png' } }, 'bad_type'],
      [{ body: PDF }, 'not_a_picture'],
      [{ body: Buffer.alloc(0) }, 'not_a_picture'],
      // A picture format that is not taken is a picture.
      [{ body: Buffer.concat([Buffer.from('BM'), Buffer.alloc(60)]) }, 'bad_type'],
      [{ status: 404, body: await plain().png().toBuffer() }, 'gone'],
      [{ status: 410 }, 'gone'],
      [{ status: 500 }, 'fetch_failed'],
      [{ body: Buffer.alloc(MAX_IMAGE_BYTES + 1) }, 'too_large'],
      [{ headers: { 'content-length': String(MAX_IMAGE_BYTES + 1) } }, 'too_large'],
    ] as const) {
      answers.push(answer)
      assert.equal(await code(ingest(id, URL_)), expected, JSON.stringify(answer.headers ?? answer.status ?? expected))
    }
    assert.equal(await db.productMedia.count({ where: { productId: id } }), 0)
    assert.deepEqual((await readdir(root)).filter((name) => name !== 'p'), [])
  })

  await t.test('an answer that does not come ends at the time limit', async () => {
    const id = await product('slow')
    process.env.CONNECTOR_FETCH_TIMEOUT_MS = '600000'
    answers.push({ hang: true })
    const result = await ingestMediaFromUrl({ productId: id, url: URL_, externalImageId: null, alt: null }, { lookup: PUBLIC, timeoutMs: 50 })
    assert.deepEqual(result, { ok: false, code: 'timeout' })
  })

  await t.test('the code comes from what happened, not from words in an address', async () => {
    const id = await product('codes')
    for (const host of ['redirect.example.test', 'blocked.example.test', 'timed-out-bytes.example.test']) {
      assert.equal(await code(ingest(id, `https://${host}/a.jpg`, async () => { throw new Error(`getaddrinfo ENOTFOUND ${host}`) })), 'fetch_failed', host)
    }
    sent.length = 0
    for (let n = 0; n < 10; n += 1) answers.push({ status: 302, headers: { location: `/again-${n}.png` } })
    assert.equal(await code(ingest(id, URL_)), 'redirect_refused')
    assert.ok(sent.length <= 5, String(sent.length))
  })

  await t.test('pictures moved to the IMS while one was on its way are not taken', async () => {
    const id = await product('late')
    answers.push({ body: await plain().png().toBuffer(), before: () => db.setting.create({ data: { key: SETTING, value: JSON.stringify({ media: 'ims' }) } }) })
    assert.equal(await code(ingest(id, URL_)), 'not_master')
    assert.equal(await db.productMedia.count({ where: { productId: id } }), 0)
  })

  await t.test('a long alt text is cut between characters', async () => {
    const id = await product('long-alt')
    answers.push({ body: await plain().png().toBuffer() })
    assert.equal(await code(ingest(id, URL_, PUBLIC, { alt: `${'a'.repeat(499)}\u{1F600}tail` })), 'ok')
    const row = await db.productMedia.findFirstOrThrow({ where: { productId: id } })
    assert.equal((row.alt as { en: string }).en, `${'a'.repeat(499)}\u{1F600}`)
  })

  await t.test('nothing is asked for where the IMS masters pictures, there is no folder or no product', async () => {
    const id = await product('master')
    await db.setting.create({ data: { key: SETTING, value: JSON.stringify({ media: 'ims' }) } })
    assert.equal(await code(ingest(id, URL_)), 'not_master')
    await db.setting.deleteMany({ where: { key: SETTING } })
    assert.equal(await code(ingest('nothing-here', URL_)), 'not_found')
    delete process.env.PRODUCT_MEDIA_STORAGE_DIR
    assert.equal(await code(ingest(id, URL_)), 'not_configured')
    assert.equal(sent.length, 0)
  })
})
