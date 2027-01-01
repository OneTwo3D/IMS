import assert from 'node:assert/strict'
import path from 'node:path'
import test from 'node:test'

import { mediaFileName, mediaSlug, nextMediaNumber, publicMediaUrl, resolveMediaPath, ProductMediaNotConfigured } from '@/lib/domain/product-master/media/naming'

test('a media file is named after the slug and a number of at least two digits', () => {
  assert.equal(mediaFileName({ slug: 'voron-2-4-kit', position: 3, ext: 'webp' }), 'voron-2-4-kit_03.webp')
  assert.equal(mediaFileName({ slug: 'a', position: 1, ext: 'jpg' }), 'a_01.jpg')
  assert.equal(mediaFileName({ slug: 'a', position: 123, ext: 'pdf' }), 'a_123.pdf')
})

test('a name cannot hold a path: dot-dot, separators, an absolute path and a NUL byte are refused', () => {
  for (const slug of ['..', '../x', 'a/b', 'a\\b', '/etc/passwd', 'a\0b', '', 'A', 'a.b', 'a'.repeat(201)]) {
    assert.throws(() => mediaFileName({ slug, position: 1, ext: 'jpg' }), Error, JSON.stringify(slug))
  }
  for (const ext of ['', '../jpg', 'jpg\0', 'exe']) assert.throws(() => mediaFileName({ slug: 'a', position: 1, ext }), Error, JSON.stringify(ext))
  for (const position of [0, -1, 1.5, Number.NaN]) assert.throws(() => mediaFileName({ slug: 'a', position, ext: 'jpg' }), Error, String(position))
})

test('a storage key resolves inside the root or not at all', () => {
  const root = '/srv/media'
  const good = 'p/ckabc123/0f8fad5b-d9cb-469f-a165-70867728950e/a-nozzle_01.jpg'
  assert.equal(resolveMediaPath(root, good), path.join(root, good))
  assert.equal(resolveMediaPath(root, good.replace('_01.jpg', '_01-640.webp')), path.join(root, good.replace('_01.jpg', '_01-640.webp')))
  for (const key of [
    '../x.jpg', 'p/../../etc/passwd', '/etc/passwd', `/srv/media/${good}`, `${good}\0.png`, good.replace('a-nozzle', '..'),
    'p/ckabc123/../a_01.jpg', 'p//a_01.jpg', 'a_01.jpg', good.replace('p/', 'q/'), good + '/x',
  ]) assert.equal(resolveMediaPath(root, key), null, JSON.stringify(key))
})

test('slugs are made from a name, and numbers follow the highest one taken', () => {
  assert.equal(mediaSlug('Düse 0,4 mm – “Hardened”'), 'duse-0-4-mm-hardened')
  assert.equal(mediaSlug('../..'), 'product')
  assert.ok(mediaSlug('x'.repeat(500)).length <= 150)
  assert.equal(nextMediaNumber([]), 1)
  assert.equal(nextMediaNumber(['p/a/b/x_02.jpg', 'p/a/c/y_11.pdf', 'p/a/d/z_03.png']), 12)
})

test('no address is made that cannot exist: a width of a download, or a key that is not one of the store', () => {
  const env = { PRODUCT_MEDIA_PUBLIC_BASE_URL: 'https://media.example.test' }
  for (const ext of ['pdf', 'zip']) {
    assert.ok(publicMediaUrl({ storageKey: `p/pid/mid/a_01.${ext}` }, undefined, undefined, env).endsWith(`a_01.${ext}`))
    assert.throws(() => publicMediaUrl({ storageKey: `p/pid/mid/a_01.${ext}` }, 640, undefined, env), /picture/i, ext)
  }
  for (const storageKey of ['../x.png', 'p/a/../b_01.png', 'x', 'p/pid/mid/a_01-640.webp']) assert.throws(() => publicMediaUrl({ storageKey }, undefined, undefined, env), Error, storageKey)
})

test('a public address comes from the configured base, and is never made up', () => {
  const media = { storageKey: 'p/pid/mid/a_01.png' }
  const env = { PRODUCT_MEDIA_PUBLIC_BASE_URL: 'https://media.example.test/m/' }
  assert.equal(publicMediaUrl(media, undefined, undefined, env), 'https://media.example.test/m/p/pid/mid/a_01.png')
  assert.equal(publicMediaUrl(media, 640, undefined, env), 'https://media.example.test/m/p/pid/mid/a_01-640.webp')
  assert.equal(publicMediaUrl(media, 160, 'jpeg', env), 'https://media.example.test/m/p/pid/mid/a_01-160.jpg')
  assert.throws(() => publicMediaUrl(media, 640, 'avif', env), /avif/i)
  assert.throws(() => publicMediaUrl(media, undefined, 'webp', env), /width/i)
  for (const bad of [undefined, '', '  ', 'not a url', '/relative', 'ftp://x/y', 'https://u:p@x.test/', 'https://x.test/?a=1']) {
    assert.throws(() => publicMediaUrl(media, undefined, undefined, { PRODUCT_MEDIA_PUBLIC_BASE_URL: bad }), ProductMediaNotConfigured, String(bad))
  }
})
