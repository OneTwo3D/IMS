import assert from 'node:assert/strict'
import { test } from 'node:test'
import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'

import type { MediaItem } from '@/components/inventory/editor/section-media'

/** What the picture boxes decide, seen in what they render. Dragging, keys and the dialog opening are e2e/product-editor.spec.ts. */

const html = (element: React.ReactElement) => renderToStaticMarkup(element)
const text = (markup: string) => markup.replace(/<!-- -->/g, '').replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ')
const nothing = () => {}
const picture = (id: string, over: Partial<MediaItem> = {}): MediaItem => ({ id, kind: 'image', position: 0, name: `${id}.webp`, bytes: 2048, width: 800, alt: {}, title: {}, shareIn: [], publicUrl: null, ...over })
const file: MediaItem = { ...picture('manual'), kind: 'download', name: 'manual.pdf' }
const items = [picture('one', { alt: { en: 'Front' } }), picture('two'), picture('three'), file]
const base = {
  items, locale: 'en' as const, drafts: {}, filesReadOnly: false, textsReadOnly: false, pending: false, error: null,
  message: null, onOpen: nothing, onText: nothing, onSaveText: nothing, onOrder: nothing, onDelete: nothing, onUpload: nothing,
}

test('the first picture is the product picture, the others are the gallery, each a button that names it', async () => {
  const { ProductPicture, Gallery } = await import('@/components/inventory/editor/gallery')
  const main = html(React.createElement(ProductPicture, base))
  assert.match(main, /src="\/api\/product-media\/one\?width=320"/)
  assert.doesNotMatch(main, /product-media\/two/)
  assert.match(main, /alt="Front"/)
  assert.match(main, />Change picture</)
  assert.match(main, />Alt text</)
  const gallery = html(React.createElement(Gallery, base))
  assert.match(gallery, /aria-label="Picture 2 of 3, two\.webp"[^>]*draggable="true"|draggable="true"[^>]*aria-label="Picture 2 of 3, two\.webp"/)
  assert.match(gallery, /aria-label="Picture 3 of 3, three\.webp"/)
  assert.doesNotMatch(gallery, /manual\.pdf|product-media\/one/)
  assert.match(gallery, /aria-label="Add a picture"/)
})

test('pictures the shop masters are not added, dragged or removed', async () => {
  const { ProductPicture, Gallery, PictureDetails } = await import('@/components/inventory/editor/gallery')
  const off = { ...base, filesReadOnly: true }
  const gallery = html(React.createElement(Gallery, off))
  assert.doesNotMatch(gallery, /Add a picture|draggable="true"/)
  // Said once, above, in the product picture's box.
  assert.doesNotMatch(text(gallery), /WooCommerce is the master/)
  assert.match(text(html(React.createElement(ProductPicture, off))), /WooCommerce is the master of the pictures/)
  assert.doesNotMatch(html(React.createElement(ProductPicture, off)), />Change picture</)
  const details = html(React.createElement(PictureDetails, { ...off, item: items[1]! }))
  assert.doesNotMatch(details, /Make main picture|Move earlier|Delete picture/)
})

test('a picture’s dialog has the file name, size, alt text of the open language and what can be done with it', async () => {
  const { PictureDetails } = await import('@/components/inventory/editor/gallery')
  const long = `${'x'.repeat(200)}.webp`
  const markup = html(React.createElement(PictureDetails, { ...base, locale: 'de', item: picture('two', { name: long, shareIn: ['de'] }), items: [items[0]!, picture('two', { name: long }), items[2]!], drafts: { 'two:de': { base: '', value: 'Vorne' } } }))
  assert.match(markup, new RegExp(`class="[^"]*wrap-anywhere[^"]*"[^>]*>[^<]*<a[^>]*>${long}</a>`))
  assert.match(text(markup), /2 KB.*share picture in German/)
  assert.match(text(markup), /Alt text \(German\)/)
  assert.match(markup, /value="Vorne"/)
  for (const label of ['Save alt text', 'Make main picture', 'Move earlier', 'Move later', 'Delete picture']) assert.match(markup, new RegExp(`>${label}<`))
  const main = html(React.createElement(PictureDetails, { ...base, item: items[0]! }))
  assert.doesNotMatch(main, />Make main picture</)
  assert.match(html(React.createElement(PictureDetails, { ...base, textsReadOnly: true, item: items[1]! })), /<input[^>]*disabled=""/)
})

test('an order names every picture and download, pictures first', async () => {
  const { movedOrder } = await import('@/components/inventory/editor/gallery')
  assert.deepEqual(movedOrder(items, 'three', 0), ['three', 'one', 'two', 'manual'])
  assert.deepEqual(movedOrder(items, 'one', 2), ['two', 'three', 'one', 'manual'])
  assert.deepEqual(movedOrder(items, 'two', 9), ['one', 'three', 'two', 'manual'])
})
