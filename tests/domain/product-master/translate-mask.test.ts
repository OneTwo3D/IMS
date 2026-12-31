import assert from 'node:assert/strict'
import test from 'node:test'

import { GLOSSARY_KEEP } from '@/lib/domain/product-master/translate/glossary'
import { attributeTexts, maskForTranslation, replaceAttributeTexts, splitAtBlocks, unmask, type Masked } from '@/lib/domain/product-master/translate/mask'

const glossary = { keep: GLOSSARY_KEEP, skus: ['O3D-NOZ-04', 'O3D-NOZ'] }
const mask = (text: string) => maskForTranslation(text, glossary)
const originals = (masked: Masked) => masked.tokens.map((token) => token.original)
const roundTrip = (text: string) => {
  const masked = mask(text)
  const back = unmask(masked.text, masked.tokens)
  assert.deepEqual(back, { ok: true, text })
  return masked
}

test('tags, comments, shortcodes, addresses and placeholders survive a round trip untouched and are not in the masked text', () => {
  const html = '<!-- wp:paragraph --><p><a href="https://x.example/a?b=1">see</a> [gallery ids="1,2"] {name} %1$s at www.example.com, or mail sales@example.com.</p>'
  const masked = roundTrip(html)
  assert.equal(masked.text.replace(/⟦\d+⟧/g, '|'), '|||see| | | | at |, or mail |.|')
  assert.ok(originals(masked).includes('<a href="https://x.example/a?b=1">'))
  assert.ok(originals(masked).includes('www.example.com'))
  assert.ok(originals(masked).includes('sales@example.com'))
})

test('SKUs, numbers with units and the keep names are masked', () => {
  const masked = roundTrip('The O3D-NOZ-04 (and O3D-NOZ) heats at 24 V and 2.5A to 300 °C, is 1.75mm, 300 x 300 x 5 mm, 50,000 h; for a Voron 2.4 with PETG and M3 screws.')
  assert.deepEqual(originals(masked), ['O3D-NOZ-04', 'O3D-NOZ', '24 V', '2.5A', '300 °C', '1.75mm', '300 x 300 x 5 mm', '50,000 h', 'Voron 2.4', 'PETG', 'M3'])
})

test('a number without a unit, a part name with digits and a word that only starts like a unit stay readable', () => {
  const masked = roundTrip('Pack of 5 for the V6 hotend, a 3D printer, 3 in 1, M3x10, 2 spools.')
  assert.deepEqual(originals(masked), [])
})

test('a glossary TERM is not masked: it has to inflect', () => {
  assert.equal(mask('A brass nozzle for the hotend').text, 'A brass nozzle for the hotend')
})

test('text typed by someone that looks like a token is not confused with one', () => {
  const masked = roundTrip('Odd ⟦1⟧ and ⟧ text with 5 mm and <b>x</b>')
  assert.doesNotMatch(masked.text.replace(/⟦\d+⟧/g, ''), /[⟦⟧]/)
  const numbers = masked.tokens.map((token) => token.placeholder)
  assert.equal(new Set(numbers).size, numbers.length)
})

test('unmask reports a placeholder the model dropped, doubled or invented', () => {
  const masked = mask('A 5 mm and a 6 mm part')
  assert.deepEqual(unmask('Ein ⟦1⟧ Teil', masked.tokens), { ok: false, missing: ['⟦2⟧'], extra: [] })
  assert.deepEqual(unmask('⟦1⟧ ⟦2⟧ ⟦2⟧ ⟦9⟧', masked.tokens), { ok: false, missing: [], extra: ['⟦2⟧', '⟦9⟧'] })
  assert.deepEqual(unmask('⟦2⟧ vor ⟦1⟧', masked.tokens), { ok: true, text: '6 mm vor 5 mm' })
})

test('alt and title values inside a description are texts of their own, put back escaped', () => {
  const html = '<p>A <img src="/a.png" alt="Brass &amp; steel nozzle"> and <img src="/b.png" alt="Brass &amp; steel nozzle"><img src="/c.png" alt="12"></p>'
  assert.deepEqual(attributeTexts(html), ['Brass & steel nozzle'])
  assert.equal(
    replaceAttributeTexts(html, new Map([['Brass & steel nozzle', 'Düse "A" <neu>']])),
    html.replaceAll('alt="Brass &amp; steel nozzle"', 'alt="Düse &quot;A&quot; &lt;neu&gt;"'),
  )
  assert.deepEqual(attributeTexts('<a href="/x" title=\'Ein Titel\'>x</a>'), ['Ein Titel'])
})

test('a long text is split at block borders, without losing a character', () => {
  const paragraph = `<p>${'word '.repeat(200)}</p>\n`
  const html = paragraph.repeat(7)
  const parts = splitAtBlocks(html)
  assert.equal(parts.join(''), html)
  assert.ok(parts.length > 1)
  for (const part of parts) {
    assert.ok(part.length <= 2500, String(part.length))
    assert.match(part.trim(), /^<p>[\s\S]*<\/p>$/)
  }
  const one = `<p>${'x'.repeat(6000)}</p>`
  assert.deepEqual(splitAtBlocks(one), [one])
  assert.deepEqual(splitAtBlocks('short'), ['short'])
})
