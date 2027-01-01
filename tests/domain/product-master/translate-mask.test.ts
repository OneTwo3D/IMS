import assert from 'node:assert/strict'
import test from 'node:test'

import { GLOSSARY_KEEP } from '@/lib/domain/product-master/translate/glossary'
import { attributeTexts, maskForTranslation, nestingDiffers, replaceAttributeTexts, splitAtBlocks, tokenFailures, unmask, type Masked } from '@/lib/domain/product-master/translate/mask'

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

test('character references are read before anything is counted, in descriptions too', () => {
  for (const added of ['https&#58;//evil.example/x', 'https&#x3a;&#x2F;&#x2F;evil.example/x', '&#91;gallery&#93;', 'a&#64;evil.com', '&#10214;1&#10215;']) {
    assert.notDeepEqual(tokenFailures('See the manual.', `Siehe das Handbuch. ${added}`, true), [], added)
  }
  // The same character written one way or the other is no difference.
  assert.deepEqual(tokenFailures('Nuts &amp; bolts &lt; 5', 'Muttern & Schrauben &lt; 5', true), [])
})

test('an address, mail address or placeholder the English does not have is refused', () => {
  for (const added of ['evil-shop.example.com/x', 'evil-shop.com', 'a@evil.com', '//evil.io', '10.0.0.1/pay', '{customer_name}', '%s', '%1$d']) {
    for (const html of [true, false]) assert.notDeepEqual(tokenFailures('Read the manual first.', `Lies ${added} zuerst.`, html), [], `${added} ${html}`)
  }
  // What the English has may stand in the translation.
  // A domain the English has may stand in any letter case, and more than once.
  assert.deepEqual(tokenFailures('Sold on example.com only.', 'Nur auf Example.com und example.COM.', false), [])
})

test('file names, sizes, abbreviations, decimals and a full stop without a space are not addresses', () => {
  for (const text of ['Datei printer.cfg und teil.stl', 'Schrauben M3x8, z.B. im Set, e.g. hier', 'Etwa 2.5 oder 3.14.', 'Ende des Satzes.Dann weiter.', 'Version 1.2.3 (s.o.)', 'Fin.De plus', 'Voron2.4r2']) {
    assert.deepEqual(tokenFailures('Plain English text.', text, false), [], text)
  }
})

test('tags that are wrongly nested are told apart from tags in another order', () => {
  const source = '<p>One <strong>two</strong> and <a href="/a">three</a> <a href="/b">four</a></p><ul><li>five</li></ul>'
  assert.equal(nestingDiffers(source, source), false)
  assert.equal(nestingDiffers(source, '<p>Un <a href="/b">quatre</a> <a href="/a">trois</a> <strong>deux</strong></p><ul><li>cinq</li></ul>'), false)
  assert.equal(nestingDiffers('<p>Alpha<strong> here</strong></p>', '<p>Alpha</strong> here<strong></p>'), true)
  assert.equal(nestingDiffers(source, source.replace('<strong>two</strong>', '<strong></strong>two')), true)
  assert.equal(nestingDiffers('<p><em>a <strong>b</strong></em></p>', '<p><em>a <strong>b</em></strong></p>'), true)
  assert.equal(nestingDiffers('<p>a<br>b <img src="/x.png"></p>', '<p>a<br />b <img src="/x.png"></p>'), false)
})

test('hidden and direction-turning characters are refused in descriptions where the English has none', () => {
  assert.deepEqual(tokenFailures('Text', 'Te\u202ext', true), ['html_changed'])
  assert.deepEqual(tokenFailures('Text', 'Te&#x202e;xt', true), ['html_changed'])
  assert.deepEqual(tokenFailures('Te\u200ext\u202c', 'Te\u200ext\u202c', true), [])
})

test('a long text is not cut inside a tag or a comment', () => {
  const alt = Array.from({ length: 40 }, (_, line) => `line ${line} of the picture text`).join('\n')
  const html = `<p>${'word '.repeat(30)}</p>\n<img src="/x.png" alt="${alt}">\n<!-- one\ntwo -->\n<p>${'more '.repeat(30)}</p>`
  const pieces = splitAtBlocks(html, 200)
  assert.equal(pieces.join(''), html)
  assert.ok(pieces.length > 1)
  for (const piece of pieces) assert.equal(piece.lastIndexOf('<') < piece.lastIndexOf('>') || !piece.includes('<'), true, piece)
})

/** What a model could add that must not pass, each as it stands in a translation. */
const REFUSED = [
  'EVIL.COM', 'Evil.Com', 'evil.link', 'evil.click', 'evil.travel', 'пример.рф', 'evil。com', 'evil．com', 'evil\u200b.com', 'ev\u00adil.com',
  'evil.de/x', 'EVIL.ES/pay', 'evil.at/a', 'evil.in/a', 'www.evil.de', 'http://1.2.3.4', '1.2.3.4:8080', '1.2.3.4/pay', 'tel:+4912345678', 'data:text/html,x',
]
/** Text that is none of those: a missing space, a file, a number, a word with a colon. */
const PASSING = [
  'Ende.es geht', 'Pieza.es buena', 'Montar.no usar', 'Schraube.at', 'Art.no 5', 'ca.at', 'ABS.to', 'config.in', 'setup.sh', 'Tel:+49 1', 'Metadata:x', 'Version 1.2.3.4',
  'printer.cfg', 'teil.stl', 'main.py', 'README.md', 'M3x8', 'z.B. so', 'd.h. so', 'e.g. here', 'i.e. here', '2.5 und 3.14', 'Ende.dann', '24V//5V', 'Node.js',
]

test('added addresses are refused in every form named, and ordinary text is not taken for one', () => {
  for (const html of [true, false]) {
    for (const added of REFUSED) assert.notDeepEqual(tokenFailures('Read the manual first.', `Lies ${added} zuerst.`, html), [], `passed: ${added} ${html}`)
    for (const text of PASSING) assert.deepEqual(tokenFailures('Read the manual first.', `Lies ${text} zuerst.`, html), [], `refused: ${text} ${html}`)
  }
})

test('characters without width are refused where the English does not have them', () => {
  for (const char of ['\u200b', '\u200c', '\u200d', '\u2060', '\ufeff', '\u00ad']) {
    for (const html of [true, false]) {
      const code = char.codePointAt(0)!.toString(16)
      assert.deepEqual(tokenFailures('Some text', `Ein${char}Text`, html), ['html_changed'], `${code} ${html}`)
      assert.deepEqual(tokenFailures(`So${char}me`, `Ei${char}n`, html), [], `${code} ${html} kept`)
    }
  }
})

test('a character reference left after decoding that the English does not have is refused in descriptions', () => {
  for (const added of ['&lbrack;gallery&rbrack;', 'evil&period;com', '&commat;', '&percnt;s', '&shy;', '&amp;lbrack;']) {
    assert.notDeepEqual(tokenFailures('Read the manual.', `Lies ${added} das.`, true), [], added)
  }
  assert.deepEqual(tokenFailures('A &unknown; word', 'Ein &unknown; Wort', true), [])
})

test('addresses of the further forms are refused: two-part endings, a port or query, one letter with a path, the newer endings', () => {
  const added = [
    'evil.com.au', 'evil.com.es', 'evil.co.za', 'evil.de:8080/x', 'evil.de?x=1', 'evil.de#a', 'evil.de/', 'EVIL.ES:443/a',
    't.me/x', 'x.com/a', 'x.co/y', 'evil.ai', 'evil.vip', 'evil.tech/x', 'evil.cloud/x', 'evil.live/x', 'evil.page/x', 'evil.club/x', 'evil.do/x',
  ]
  for (const html of [true, false]) {
    for (const address of added) assert.notDeepEqual(tokenFailures('Read the manual first.', `Lies ${address} und mehr.`, html), [], `passed: ${address} ${html}`)
    assert.notDeepEqual(tokenFailures('Read it.', 'Siehe evil.de/', html), [], `passed at the end ${html}`)
    for (const text of ['Ende.es: gut', 'Ende.de? Ja', 'z.B./oder', 'i.e./or', 'o.ä./x', 'Data:5 Bit', 'Data:GPIO5', 'Ende.Tech ist', 'Das Ende.Page hier']) {
      assert.deepEqual(tokenFailures('Read the manual first.', `Lies ${text} zuerst.`, html), [], `refused: ${text} ${html}`)
    }
    for (const address of ['data:image/png;base64,AA', 'data:,x', 'data:;base64,AA', 'data:text/html,x']) assert.notDeepEqual(tokenFailures('Read it.', `Lies ${address}`, html), [], `passed: ${address} ${html}`)
  }
})

test('more characters that are not seen are refused, and hide no address', () => {
  for (const char of ['\u034f', '\u115f', '\u1160', '\u2061', '\u2062', '\u2063', '\u2064', '\u3164', '\uffa0', '\u{e0001}', '\u{e007f}']) {
    for (const html of [true, false]) {
      const code = char.codePointAt(0)!.toString(16)
      assert.deepEqual(tokenFailures('Some text', `Ein${char}Text`, html), ['html_changed'], `${code} ${html}`)
      assert.deepEqual(tokenFailures(`So${char}me`, `Ei${char}n`, html), [], `${code} ${html} kept`)
      assert.deepEqual(tokenFailures(`a${char}b`, `evil${char}.com`, html), ['html_changed'], `${code} ${html} in an address`)
    }
  }
})
