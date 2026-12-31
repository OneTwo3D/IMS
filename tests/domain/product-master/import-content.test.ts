import assert from 'node:assert/strict'
import test from 'node:test'

import { slugFrom } from '@/lib/domain/product-master/copy/slug'
import { lossesOf, replaceEmbeds } from '@/lib/domain/product-master/import/content'

/** What the shop's text becomes on the way in, apart from the sanitiser (import/content.ts). */

test('a video, a frame and the two shortcodes become a paragraph holding only the address', () => {
  const html = '<p>a</p><video controls src="https://shop.example/v.mp4"></video><iframe src="https://www.youtube.com/embed/x" allowfullscreen></iframe>[video mp4="https://shop.example/w.mp4"][/video][embed]https://vimeo.com/1[/embed]<video><source src="https://shop.example/s.webm"></video><p>b</p>'
  const result = replaceEmbeds(html, ['shop.example'])
  assert.equal(result.html, '<p>a</p><p>https://shop.example/v.mp4</p><p>https://www.youtube.com/embed/x</p><p>https://shop.example/w.mp4</p><p>https://vimeo.com/1</p><p>https://shop.example/s.webm</p><p>b</p>')
  assert.deepEqual([result.kept.length, result.leftOut], [5, []])
})

test('an address that is not https, or not an allowed host, or that carries a login is left out and listed without its query', () => {
  const html = '<iframe src="http://www.youtube.com/x"></iframe><video src="https://elsewhere.example/v.mp4?sig=abc"></video><iframe src="https://u:p@vimeo.com/1"></iframe><iframe></iframe>[Video]'
  const result = replaceEmbeds(html, ['shop.example'])
  assert.equal(result.html, '[Video]')
  assert.deepEqual(result.leftOut, ['http://www.youtube.com/x', 'https://elsewhere.example/v.mp4', 'https://u:p@vimeo.com/1', '(no address)'])
})

test('a great many unclosed angle brackets stay quick', () => {
  const started = Date.now()
  replaceEmbeds('<video '.repeat(20_000), [])
  assert.ok(Date.now() - started < 5000)
})

test('a slug of the shop becomes one the IMS takes', () => {
  assert.deepEqual(['gr%C3%BCn-pla', 'Weiß_Größe', '--a--', '★'].map(slugFrom), ['grun-pla', 'weiss-grosse', 'a', ''])
})

test('lost words, links, pictures and unknown tags are named; a shortcode that is removed is not a lost word', () => {
  assert.equal(lossesOf('<div><p>Hello <span>there</span></p></div>', '<p>Hello there</p>'), null)
  assert.equal(lossesOf('<p>a [gallery ids="1"] b</p>', '<p>a b</p>', ['gallery']), null)
  const lost = lossesOf('<p>a gone <a href="https://x.example/p?q=1">link</a></p><img src="https://x.example/i.jpg"><blink>a</blink>', '<p>a link</p>')!
  assert.match(lost, /text \(2 words\): gone a/)
  assert.match(lost, /links: \/\/x\.example\/p/)
  assert.match(lost, /pictures: \/\/x\.example\/i\.jpg/)
  assert.match(lost, /tags: blink x1/)
})

test('a video that WordPress saved as a player around one link keeps the address of the link', () => {
  const html = '<video class="wp-video-shortcode" id="video-1-1" width="640" preload="metadata" controls="controls"><a href="https://shop.example/wp-content/uploads/v.mp4">https://shop.example/wp-content/uploads/v.mp4</a></video><p>b</p>'
  const result = replaceEmbeds(html, ['shop.example'])
  assert.equal(result.html, '<p>https://shop.example/wp-content/uploads/v.mp4</p><p>b</p>')
  assert.deepEqual([result.kept, result.leftOut], [['https://shop.example/wp-content/uploads/v.mp4'], []])
  // As any other video: another host is left out by its address, and two links say nothing about which.
  assert.deepEqual(replaceEmbeds('<video><a href="https://elsewhere.example/v.mp4">v</a></video>', ['shop.example']).leftOut, ['https://elsewhere.example/v.mp4'])
  assert.deepEqual(replaceEmbeds('<video><a href="https://shop.example/a.mp4">a</a><a href="https://shop.example/b.mp4">b</a></video>', ['shop.example']).leftOut, ['(no address)'])
  assert.deepEqual(replaceEmbeds('<iframe><a href="https://vimeo.com/1">v</a></iframe>', ['shop.example']).leftOut, ['(no address)'])
})
