import assert from 'node:assert/strict'
import test from 'node:test'

import type { CopyFields } from '@/lib/domain/product-master/copy/types'
import { GLOSSARY_KEEP } from '@/lib/domain/product-master/translate/glossary'
import { checkText, checkTranslation, type TargetLocale } from '@/lib/domain/product-master/translate/qa'

const glossary = { keep: GLOSSARY_KEEP, skus: ['O3D-1'] }
const codes = (source: string, target: string, locale: TargetLocale = 'de', max?: number) => checkText({ source, target, locale, glossary, max }).map((problem) => problem.code)

test('empty', () => {
  assert.deepEqual(codes('A long enough text', '  '), ['empty'])
  assert.deepEqual(codes('', ''), [])
})

test('unchanged_from_source, but not for names, SKUs and short words', () => {
  const english = 'This part is made of brass and fits most printers.'
  assert.ok(codes(english, english).includes('unchanged_from_source'))
  assert.deepEqual(codes('Voron 2.4 Stealthburner O3D-1 LDO BTT Octopus EBB36 Raspberry Pi', 'Voron 2.4 Stealthburner O3D-1 LDO BTT Octopus EBB36 Raspberry Pi'), [])
  assert.deepEqual(codes('Hotend', 'Hotend'), [])
})

test('length_ratio', () => {
  const english = 'The quick brown fox jumps over the lazy dog again.'
  assert.ok(codes(english, 'Kurz.').includes('length_ratio'))
  assert.ok(codes(english, 'Ein sehr langer Satz. '.repeat(10)).includes('length_ratio'))
  assert.deepEqual(codes('Short', 'Ein langes Wort'), [])
})

test('number_changed: numbers without a unit, whatever the separators and "3D"', () => {
  assert.ok(codes('Pack of 5 pieces', 'Packung mit 6 Stück').includes('number_changed'))
  assert.ok(codes('Pack of 5 pieces', 'Packung mit Stück').includes('number_changed'))
  assert.deepEqual(codes('Over 50,000 prints', 'Mehr als 50.000 Drucke'), [])
  assert.deepEqual(codes('Ratio 1.5 to 1', 'Verhältnis 1,5 zu 1'), [])
  assert.deepEqual(codes('For FDM3D printers', 'Für FDM-Drucker', 'de').filter((code) => code === 'number_changed'), [])
  assert.deepEqual(codes('A 3D printer', 'Ein 3D-Drucker'), [])
  // Character references are not numbers.
  assert.deepEqual(codes('It&#39;s good', "C'est bien", 'fr'), [])
})

test('glossary_term: the ordered word is missing; an inflected one counts', () => {
  assert.deepEqual(codes('Fits the nozzle', 'Passt zur Spitze'), ['glossary_term'])
  assert.deepEqual(codes('Fits the nozzles', 'Passt zu den Düsen'), [])
  assert.deepEqual(codes('Uses a stepper motor', 'Avec des moteurs pas à pas', 'fr'), [])
  // Not inside a community's name, and not from an address.
  assert.deepEqual(codes('Join Voron3D printer Discord', 'Tritt dem Voron3D Discord bei'), [])
  assert.deepEqual(codes('<a href="https://x.example/nozzle">here</a>', '<a href="https://x.example/nozzle">hier</a>'), [])
})

test('address_form: formal German, usted, and tu in French are flagged; the right forms are not', () => {
  const flagged = (locale: TargetLocale, target: string, source = 'You can fit it to your printer.') => codes(source, target, locale).includes('address_form')
  for (const text of ['Damit können Sie drucken.', 'Passt an Ihren Drucker.', 'Wir senden Ihnen alles.', 'Sie können es montieren.', 'Prüfen Sie die Teile.', 'Sie sind aus Messing.']) assert.ok(flagged('de', text), text)
  for (const text of ['Du kannst es an deinen Drucker bauen.', 'Die Düse ist neu. Sie passt an jeden Drucker.', 'Sie ist aus Messing.']) assert.ok(!flagged('de', text), text)
  for (const text of ['Usted puede montarlo.', 'Ustedes pueden.', 'Vd. puede.', 'Compruebe las piezas.', 'Puede montarlo en su impresora.']) assert.ok(flagged('es', text), text)
  for (const text of ['Puedes montarlo en tu impresora.', 'Comprueba las piezas.']) assert.ok(!flagged('es', text), text)
  // "su" that is "his" or "its": the English addresses nobody.
  assert.ok(!flagged('es', 'La boquilla y su rosca.', 'The nozzle and its thread.'))
  for (const text of ['Tu peux le monter.', 'Monte-le sur ton imprimante.', 'Vérifie tes pièces.', 'Cela t’aide.', 'Ta buse est prête.', 'Pour toi.']) assert.ok(flagged('fr', text), text)
  for (const text of ['Vous pouvez le monter sur votre imprimante.', 'Le taux est élevé, tout va bien.', 'Qu’est-ce que c’est ? Va-t-il ?']) assert.ok(!flagged('fr', text), text)
})

test('too_long', () => {
  assert.ok(codes('abc', 'abcdefghij', 'de', 5).includes('too_long'))
})

const fields = (over: Partial<CopyFields> = {}): CopyFields => ({
  name: 'Brass nozzle', slug: 'brass-nozzle', shortDescription: null, description: '<p>Fits the <strong>nozzle</strong>.</p>', specs: [{ label: 'Pack', value: '5 pieces' }],
  seo: { titleOverride: null, description: null, shareImageMediaId: null, noindex: false, canonicalOverride: null, focusKeyphrase: null }, ...over,
})

test('a finding names the field and, for specifications, the row; markup that changed is html_changed', () => {
  const target = fields({ name: 'Messingdüse', description: '<p>Passt zur <a href="/x">Düse</a>.</p>', specs: [{ label: 'Packung', value: '6 Stück' }] })
  const findings = checkTranslation(fields(), target, 'de', glossary)
  assert.ok(findings.some((finding) => finding.field === 'specs' && finding.row === 1 && finding.code === 'number_changed'), JSON.stringify(findings))
  assert.ok(findings.some((finding) => finding.field === 'description' && finding.code === 'html_changed'), JSON.stringify(findings))
  assert.ok(findings.every((finding) => finding.detail.length > 0))
  assert.deepEqual(checkTranslation(fields(), fields({ name: 'Messingdüse', description: '<p>Passt zur <strong>Düse</strong>.</p>', specs: [{ label: 'Packung', value: '5 Stück' }] }), 'de', glossary), [])
})

test('a picture text inside a description is checked too', () => {
  const source = fields({ description: '<p><img src="/a.png" alt="Pack of 5"></p>' })
  const findings = checkTranslation(source, fields({ name: 'Messingdüse', description: '<p><img src="/a.png" alt="Packung mit 9"></p>', specs: [{ label: 'Packung', value: '5 Stück' }] }), 'de', glossary)
  assert.deepEqual(findings.map((finding) => [finding.field, finding.code]), [['description', 'number_changed']])
})

test('French "tu", "toi" and "te" are seen behind a hyphen too', () => {
  for (const text of ['Peux-tu le monter ?', 'Assure-toi que la buse est froide.', 'Règle-toi là-dessus.']) assert.ok(codes('Can you mount it?', text, 'fr').includes('address_form'), text)
})

const copy = (description: string, specs: CopyFields['specs'] = []): CopyFields => ({
  name: 'N', slug: 'n', shortDescription: null, description, specs,
  seo: { titleOverride: null, description: null, shareImageMediaId: null, noindex: false, canonicalOverride: null, focusKeyphrase: null },
})

test('links in another order are a finding', () => {
  const english = copy('<p><a href="/one">first manual</a> <a href="/two">second manual</a></p>')
  const swapped = copy('<p><a href="/two">erste Anleitung</a> <a href="/one">zweite Anleitung</a></p>')
  const findings = checkTranslation(english, swapped, 'de', glossary)
  assert.ok(findings.some((finding) => finding.code === 'html_changed' && /order/.test(finding.detail)), JSON.stringify(findings))
  assert.deepEqual(checkTranslation(english, english, 'de', glossary).filter((finding) => finding.code === 'html_changed'), [])
})

test('a finding of a specification says whether it is the label or the value', () => {
  const findings = checkTranslation(copy('', [{ label: 'Weight 5', value: '7 pieces' }]), copy('', [{ label: 'Gewicht 6', value: '8 Stück' }]), 'de', glossary)
  assert.deepEqual(findings.map((finding) => finding.detail.split(':')[0]), ['Label', 'Value'])
})
