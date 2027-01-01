import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import path from 'node:path'
import test from 'node:test'

import { VAT_WORDING } from '@/lib/domain/customer-documents/vat-wording'
import { RETURN_STATE_TEXTS, RETURN_STATE_TEXTS_WITHOUT_ADDRESS } from '@/lib/domain/returns/state-text'
import { SHOP_LANGUAGES, SHOP_MESSAGES, formatDayIn, formatMoneyIn, formatRateIn, resolveShopLanguage, translator, type MessageKey } from '@/lib/domain/shop-emails/locale'

const keys = Object.keys(SHOP_MESSAGES.en).sort()
const placeholders = (message: string) => [...message.matchAll(/\{(\w+)\}/g)].map((match) => match[1]).sort()

test('every language has the same keys, each with the same placeholders, none empty', () => {
  assert.ok(keys.length > 50, 'precondition: the messages were read')
  for (const language of SHOP_LANGUAGES) {
    assert.deepEqual(Object.keys(SHOP_MESSAGES[language]).sort(), keys, language)
    for (const key of keys) {
      assert.ok(SHOP_MESSAGES[language][key].trim(), `${language} ${key}`)
      assert.deepEqual(placeholders(SHOP_MESSAGES[language][key]), placeholders(SHOP_MESSAGES.en[key]), `${language} ${key}`)
    }
  }
})

function sources(directory: string): string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const file = path.join(directory, entry.name)
    if (entry.isDirectory()) return sources(file)
    return file.endsWith('.ts') ? [readFileSync(file, 'utf8')] : []
  })
}

test('every key the code names exists, and every key is used', () => {
  const code = [...sources('lib/domain/shop-emails'), ...sources('lib/domain/customer-documents')].join('\n')
  // `t('key')` and `t(condition ? 'key' : 'key')`.
  const named = [...code.matchAll(/'((?:common|confirmation|totals|dispatched|part|parcel|tracking|delivered|refund|invoice|quotation|doc)\.[\w.]+)'/g)].map((match) => match[1])
  assert.ok(named.length > 50, 'precondition: the keys were found in the code')
  for (const key of named) assert.ok(keys.includes(key), `the code names "${key}", which no language has`)
  // Built from the line's kind: t(`doc.line.${kind}`).
  const unused = keys.filter((key) => !named.includes(key) && !key.startsWith('doc.line.'))
  assert.deepEqual(unused, [])
})

test('tone: German and Spanish informal, French formal', () => {
  const forbidden = {
    de: /(?<![\p{L}])(Sie|Ihr|Ihre|Ihrem|Ihren|Ihrer|Ihres|Ihnen)(?![\p{L}])/u,
    es: /(?<![\p{L}])([Uu]sted|[Uu]stedes|[Ss]u|[Ss]us)(?![\p{L}])/u,
    fr: /(?<![\p{L}])([Tt]u|[Tt]on|[Tt]a|[Tt]es|[Tt]oi)(?![\p{L}'’-])/u,
  }
  for (const [language, pattern] of Object.entries(forbidden) as ['de' | 'es' | 'fr', RegExp][]) {
    const texts = [...Object.values(SHOP_MESSAGES[language]), ...Object.values(VAT_WORDING).flatMap((entry) => [entry.text[language], ...(entry.creditNote ? [entry.creditNote[language]] : [])]), ...[...Object.values(RETURN_STATE_TEXTS), ...Object.values(RETURN_STATE_TEXTS_WITHOUT_ADDRESS)].map((entry) => entry![language])]
    for (const text of texts) assert.doesNotMatch(text, pattern, `${language}: ${text}`)
  }
  // The check can fail.
  assert.match('Bitte senden Sie', forbidden.de)
  assert.match('su pedido', forbidden.es)
  assert.match('ta commande', forbidden.fr)
})

test('the German credit note is not called "Gutschrift" as a document (that word is the self-billing mention in German VAT law)', () => {
  assert.equal(SHOP_MESSAGES.de['doc.title.creditNote'], 'Rechnungskorrektur')
})

test('a missing key or value throws instead of reaching a customer', () => {
  const t = translator('de')
  assert.throws(() => t('no.such.key' as MessageKey), /Missing message/)
  assert.throws(() => t('toString' as MessageKey), /Missing message/)
  assert.throws(() => t('common.greetingNamed'), /Missing value "name"/)
})

test('the language is the order\'s, English where there is none or it is not spoken', () => {
  assert.deepEqual([null, undefined, '', 'de', 'de_DE', 'fr-CA', 'ES', 'nl', 'xx-yy'].map((value) => resolveShopLanguage(value)), ['en', 'en', 'en', 'de', 'de', 'fr', 'es', 'en', 'en'])
})

test('the symbol or code stands where the currency puts it, in every language; digits stay as the language writes them', () => {
  const shown = (amount: string, currency: string) => SHOP_LANGUAGES.map((language) => formatMoneyIn(amount, currency, language))
  // en, de, fr, es. A no-break space is written out: it is what keeps a figure and its mark together.
  const grouped = ['1,190.00', '1.190,00', '1\u00a0190,00', '1190,00']
  const small = ['5.00', '5,00', '5,00', '5,00']
  for (const [amount, sign, digits] of [['1190', '', grouped], ['-5', '-', small]] as const) {
    assert.deepEqual(shown(amount, 'GBP'), digits.map((figure) => `${sign}£${figure}`))
    assert.deepEqual(shown(amount, 'USD'), digits.map((figure) => `${sign}$${figure}`))
    assert.deepEqual(shown(amount, 'EUR'), digits.map((figure) => `${sign}${figure}\u00a0€`))
    assert.deepEqual(shown(amount, 'NOK'), digits.map((figure) => `${sign}${figure}\u00a0NOK`))
    assert.deepEqual(shown(amount, 'CAD'), digits.map((figure) => `${sign}CAD\u00a0${figure}`))
  }
  for (const code of ['SEK', 'DKK', 'CHF', 'PLN', 'CZK']) assert.equal(formatMoneyIn('5', code, 'en'), `5.00\u00a0${code}`)
  assert.equal(formatMoneyIn('5', 'HUF', 'en').endsWith('\u00a0HUF'), true)
  assert.equal(formatMoneyIn('5', 'AUD', 'de'), 'AUD\u00a05,00')
})

test('money, rates and dates as each language writes them', () => {
  const nbsp = (text: string) => text.replace(/\u00a0/g, ' ')
  assert.deepEqual(SHOP_LANGUAGES.map((language) => nbsp(formatMoneyIn('-1234.5', 'EUR', language))), ['-1,234.50 €', '-1.234,50 €', '-1 234,50 €', '-1234,50 €'])
  assert.equal(nbsp(formatMoneyIn('12345.005', 'GBP', 'es')), '£12.345,01')
  assert.equal(nbsp(formatMoneyIn('1500', 'JPY', 'en')), 'JPY 1,500')
  assert.equal(formatMoneyIn('-0.001', 'GBP', 'en'), '£0.00')
  // No float on the way: this figure is not representable as one.
  assert.equal(formatMoneyIn('12345678901234567.89', 'GBP', 'en'), '£12,345,678,901,234,567.89')
  assert.deepEqual(SHOP_LANGUAGES.map((language) => nbsp(formatRateIn('0.055', language))), ['5.5%', '5,5 %', '5,5 %', '5,5 %'])
  assert.deepEqual(SHOP_LANGUAGES.map((language) => formatDayIn('2027-01-01', language)), ['1 January 2027', '1. Januar 2027', '1er janvier 2027', '1 de enero de 2027'])
  assert.throws(() => formatDayIn('2027-02-30', 'en'), /calendar day/)
})
