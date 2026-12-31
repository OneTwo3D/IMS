import assert from 'node:assert/strict'
import { test } from 'node:test'
import { decodeHtmlEntities } from '../../lib/products/category-name.ts'
import { cleanShopName } from '../../lib/products/shop-name.ts'
import { cleanShopDescription } from '../../lib/products/shop-description.ts'

test('entities are decoded once, and named codes are case sensitive', () => {
  assert.equal(cleanShopName('A &amp;lt; B'), 'A &lt; B')
  assert.equal(cleanShopDescription('<p>A &amp;amp; B</p>'), 'A &amp; B')
  assert.equal(decodeHtmlEntities('&Uuml; &uuml; &szlig; &AMP;'), 'Ü ü ß &')
  assert.equal(
    decodeHtmlEntities('&ndash;&mdash;&lsquo;&rsquo;&ldquo;&rdquo;&times;&deg;&micro;&plusmn;&hellip;&euro;&pound;&copy;&reg;&trade;&frac12;&ouml;&auml;'),
    '–—‘’“”×°µ±…€£©®™½öä',
  )
  assert.equal(decodeHtmlEntities('&unknown; R&D'), '&unknown; R&D')
})

test('a name is one line of plain text', () => {
  assert.equal(cleanShopName('Kit&nbsp;&ndash; <strong>2&times;</strong>\n LED&#8217;s'), 'Kit – 2× LED’s')
  assert.equal(cleanShopName('2<sup>nd</sup> gen'), '2nd gen')
  assert.equal(cleanShopName('Line<br/>break'), 'Line break')
})

test('text that only looks like markup survives', () => {
  assert.equal(cleanShopName('a < b, <5 mm, Model <XL>'), 'a < b, <5 mm, Model <XL>')
  assert.equal(cleanShopDescription('Gap <5 mm and a > b'), 'Gap <5 mm and a > b')
})

test('a description keeps its lines', () => {
  const html = '<p>Connector: 2-pin JST-XH&nbsp;<br />\nFunction:   fan</p>\n<p>&nbsp;</p>\n<p></p>\n<h3>In the box</h3>\n<ul>\n<li>Fan</li>\n<li><p>Cable</p></li>\n</ul>\n<script>alert(1)</script><style>p{}</style><!-- note -->'
  assert.equal(cleanShopDescription(html), 'Connector: 2-pin JST-XH\nFunction: fan\n\nIn the box\n\n- Fan\n- Cable')
  assert.equal(cleanShopDescription('<table><tbody><tr><td>Volt</td><td>24</td></tr><tr><td>Watt</td><td>5</td></tr></tbody></table>'), 'Volt 24\nWatt 5')
  assert.equal(cleanShopDescription('<div>One</div><div>Two</div>'), 'One\n\nTwo')
  assert.equal(cleanShopDescription('plain\nlines  here\n\n\n\nend'), 'plain\nlines here\n\nend')
  assert.equal(cleanShopDescription(null), '')
})
