import assert from 'node:assert/strict'
import test from 'node:test'
import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'

import { RichTextField } from '@/components/inventory/editor/rich-text-field'
import { editedHtml, joinSegments, lockedBlock, pastedHtml, splitRichText, notKept } from '@/components/inventory/editor/rich-text-model'
import { sanitiseDescriptionHtml } from '@/lib/domain/product-master/copy/sanitise'

// The formatted-text field of the product editor. What the browser does with it (typing, pasting, saving) is in e2e/product-editor.spec.ts.

const stored = (html: string) => sanitiseDescriptionHtml(html).trim()
const TABLE = '<table><tbody><tr><th>Temp</th><td>230</td></tr></tbody></table>'
const RICH = stored(`<h2>Print settings</h2>\n<p>Some <strong>bold</strong> and <a href="https://x.example/a?b=1&c=2">a link</a>.</p>\n${TABLE}\n<p>[gswpts_table id="3"]</p>\n<p>[stepper_z] stays &amp; so does "this"</p>\n<p><img src="/wp-content/uploads/a.jpg" alt="a"></p>\n<pre>code\n  here</pre>\n<ul>\n<li>one</li>\n</ul>`)

test('a stored text comes back from its segments unchanged, and tables, pictures and kept shortcodes are not editable', () => {
  assert.ok(RICH.includes('[gswpts_table id=&quot;3&quot;]'), RICH)
  const segments = splitRichText(RICH)
  assert.equal(joinSegments(segments), RICH)
  assert.deepEqual(segments.map((segment) => segment.kind), segments.map((_, index) => (index % 2 === 0 ? 'text' : 'locked')), 'there is room to write around every kept block')
  const locked = segments.filter((segment) => segment.kind === 'locked').map((segment) => segment.html)
  assert.deepEqual(locked, [TABLE, '<p>[gswpts_table id=&quot;3&quot;]</p>', '<p><img src="/wp-content/uploads/a.jpg" alt="a"></p>', '<pre>code\n  here</pre>'])
  const editable = segments.filter((segment) => segment.kind === 'text').map((segment) => segment.html).join('')
  assert.ok(editable.includes('<h2>') && editable.includes('[stepper_z]') && !/<table|<img|gswpts|<pre/.test(editable), editable)
})

test('editing elsewhere returns the kept blocks byte for byte', () => {
  const segments = splitRichText(RICH)
  segments[0] = { kind: 'text', html: editedHtml('<h2>Other title</h2><p>new</p>') }
  const next = joinSegments(segments)
  for (const kept of [TABLE, '<p>[gswpts_table id=&quot;3&quot;]</p>', '<pre>code\n  here</pre>', '<p><img src="/wp-content/uploads/a.jpg" alt="a"></p>']) assert.ok(next.includes(kept), kept)
  // And the server stores that as it is.
  assert.equal(stored(next), next)
})

test('a shortcode outside a paragraph, a picture among words and a quote are kept too', () => {
  for (const value of ['before [gswpts_table id=&quot;3&quot;] after', 'word <img src="/a.png"> word', '<blockquote><p>q</p></blockquote><hr>', '[gswpts_table <em>id</em>=&quot;3&quot;]', '<p>a</p>[gswpts_table id=&quot;4&quot;]<p>b</p>']) {
    const clean = stored(value)
    const segments = splitRichText(clean)
    assert.equal(joinSegments(segments), clean, value)
    assert.ok(segments.some((segment) => segment.kind === 'locked'), value)
    assert.ok(!segments.some((segment) => segment.kind === 'text' && /gswpts|<img|<hr|<blockquote/.test(segment.html)), value)
  }
  assert.deepEqual(splitRichText(''), [{ kind: 'text', html: '' }])
})

test('what the browser writes is turned into the stored form', () => {
  assert.equal(editedHtml('<p>a</p><div><b>b</b> <i>c</i></div><p><span style="color:red">d</span></p>'), '<p>a</p><p><strong>b</strong> <em>c</em></p><p>d</p>')
  assert.equal(editedHtml('<p><br></p>'), '')
  assert.equal(editedHtml('<p>x<img src="y" onerror="z"><script>alert(1)</script></p>').includes('onerror'), false)
  // The quotes of a kept shortcode a browser writes unescaped are stored as before.
  assert.equal(editedHtml('<p>[gswpts_table id="3"]</p>'), '<p>[gswpts_table id=&quot;3&quot;]</p>')
})

test('pasted content is reduced to the elements of the field', () => {
  const word = '<html><head><style>p{}</style></head><body><h1 class="x">Title</h1><div style="a">one</div><table><tr><td>c1</td><td>c2</td></tr></table><img src="https://t.example/p.gif"><blockquote>q</blockquote><iframe src="//x"></iframe><a href="javascript:alert(1)">l</a><ul><li><b>i</b></li></ul></body></html>'
  const pasted = pastedHtml(word, '')
  const tags = [...new Set([...pasted.matchAll(/<\/?([a-z0-9]+)/g)].map((match) => match[1]))].sort()
  assert.ok(tags.every((tag) => ['p', 'h2', 'h3', 'h4', 'ul', 'ol', 'li', 'strong', 'em', 'a', 'br'].includes(tag)), pasted)
  for (const word of ['Title', 'one', 'c1 ', 'c2', 'q', '<strong>i</strong>']) assert.ok(pasted.includes(word), `${word}: ${pasted}`)
  assert.ok(!/javascript|class=|style|iframe/.test(pasted), pasted)
  assert.equal(pastedHtml('', 'a <b> & c'), 'a &lt;b&gt; &amp; c')
  assert.equal(pastedHtml('', 'one\ntwo\n\nthree'), '<p>one<br>two</p><p>three</p>')
})

test('a kept block says what it is', () => {
  assert.equal(lockedBlock(TABLE).label, 'Table')
  assert.deepEqual(lockedBlock('<p>[gswpts_table id=&quot;3&quot;]</p>'), { label: 'Shortcode', excerpt: '[gswpts_table id="3"]' })
  assert.deepEqual(lockedBlock('<p><img src="/a.png"></p>'), { label: 'Picture', excerpt: '/a.png' })
})

test('the field: named commands, a source switch, editable areas with a name, and kept blocks outside them', () => {
  const calls: string[] = []
  const html = renderToStaticMarkup(React.createElement(RichTextField, { label: 'Description', value: RICH, onChange: (value: string) => calls.push(value) }))
  assert.deepEqual(calls, [], 'opening a text does not change it')
  // The paragraph styles are a box; the rest are icons, each with its name.
  for (const name of ['Paragraph', 'Heading 2', 'Heading 3', 'Heading 4']) assert.match(html, new RegExp(`<option[^>]*>${name}</option>`))
  assert.match(html, /<select aria-label="Paragraph style"/)
  for (const name of ['Bold', 'Italic', 'Bulleted list', 'Numbered list', 'Link', 'Remove link', 'Undo']) assert.match(html, new RegExp(`<button[^>]*aria-label="${name}"[^>]*><svg`))
  assert.match(html, /<button[^>]*aria-label="Source"[^>]*aria-pressed="false"/)
  assert.match(html, /role="textbox" aria-multiline="true" aria-label="Description, part 1"/)
  assert.match(html, /contentEditable="true"/i)
  assert.match(html, /Table: kept as it is/)
  assert.ok(!html.includes('<table>') && !html.includes('<img'), 'kept blocks are not drawn as markup')
  const off = renderToStaticMarkup(React.createElement(RichTextField, { label: 'Description', value: '<p>a</p>', onChange: () => {}, disabled: true }))
  assert.match(off, /contentEditable="false"/i)
  assert.match(off, /<button[^>]*disabled=""[^>]*aria-label="Bold"|<button[^>]*aria-label="Bold"[^>]*disabled=""/)
})

test('I2: a run of non-breaking spaces does not freeze the field', () => {
  const started = performance.now()
  editedHtml(`<p>${'\u00a0'.repeat(60)}x</p>`)
  editedHtml(`<p>${'&nbsp;'.repeat(60)}x</p>`)
  assert.ok(performance.now() - started < 1000)
  assert.equal(editedHtml('<p>\u00a0 </p><p><br></p>'), '')
})

test('M12, I1: empty headings are not stored, and a list is not left inside a paragraph', () => {
  assert.equal(editedHtml('<h2></h2><p>a</p><h3><br></h3>'), '<p>a</p>')
  assert.equal(editedHtml('<p><ul><li>one</li></ul></p>'), '<ul><li>one</li></ul>')
  assert.equal(editedHtml('<p><ol><li>one<ul><li>two</li></ul></li></ol></p><p>b</p>'), '<ol><li>one<ul><li>two</li></ul></li></ol><p>b</p>')
})

test('M10: the wrapper Google Docs pastes does not make everything bold', () => {
  const pasted = pastedHtml('<b style="font-weight:normal;" id="docs-internal-guid-1"><p>plain <b>bold</b></p></b>', '')
  assert.equal(pasted, '<p>plain <strong>bold</strong></p>')
})

test('M11: what will not be kept is named', () => {
  assert.deepEqual(notKept('<p><u>a</u><s>b</s><strike>c</strike></p>'), ['underline', 'strikethrough'])
  assert.deepEqual(notKept('<p><b>a</b><i>b</i></p><div>c</div><h1>d</h1><table><caption>e</caption></table>'), [])
  assert.deepEqual(notKept('<p>a</p><iframe src="x"></iframe><marquee>m</marquee>'), ['iframe', 'marquee'])
  assert.deepEqual(notKept('<p>[video src="a"] and [stepper_z]</p>'), ['the shortcode [video]'])
})

test('N5: elements a browser puts in by itself are named in the source view only', () => {
  const html = '<p><span style="color: red">a</span><font size="2">b</font><u>c</u></p>'
  assert.deepEqual(notKept(html), ['underline'])
  assert.deepEqual(notKept(html, { source: true }), ['span', 'font', 'underline'])
})

