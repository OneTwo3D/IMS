import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import test from 'node:test'

import { STYLE_VERSION, systemPrompt, TARGET_LOCALES } from '@/lib/domain/product-master/translate/glossary'

/**
 * The instruction (style, ordered words) belongs to a version: the translation memory is keyed on it. Where this fails, the instruction changed: raise STYLE_VERSION for that language and put
 * the new hash here beside the new number. Never change the hash of an existing number.
 */
const INSTRUCTION: Readonly<Record<string, Readonly<Record<number, string>>>> = {
  de: { 1: '5ca92445e60abf19' },
  fr: { 1: 'e28ed712ad3ccdce' },
  es: { 1: '49edb1339ab757d3' },
}

test('the instruction of each language is the one its style version names', () => {
  for (const locale of TARGET_LOCALES) {
    const hash = createHash('sha256').update(systemPrompt(locale)).digest('hex').slice(0, 16)
    assert.equal(hash, INSTRUCTION[locale]![STYLE_VERSION[locale]], `${locale}: ${hash}`)
  }
})
