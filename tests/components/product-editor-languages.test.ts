import assert from 'node:assert/strict'
import { mock, test } from 'node:test'
import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'

/** The languages on the brand, tag, category and attribute screens (R304): English first and alone on screen, drawn flags with the language's name, what is missing or unsaved in words. */

mock.module('next/navigation', { namedExports: { useRouter: () => ({ refresh() {}, push() {} }) } })
mock.module('@/app/actions/product-taxonomy', { namedExports: { saveBrand: async () => ({}), deleteBrand: async () => ({}), saveTag: async () => ({}), deleteTag: async () => ({}) } })

const html = (element: React.ReactElement) => renderToStaticMarkup(element)
const text = (markup: string) => markup.replace(/<!-- -->/g, '').replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ')

async function tabs(locale: 'en' | 'de', marks?: Record<string, { missing?: boolean; unsaved?: boolean }>) {
  const { LocaleTabs } = await import('@/components/taxonomy/locale-tabs')
  return html(React.createElement(LocaleTabs, { locale, onChange: () => {}, marks, children: (entry: string) => `text of ${entry}` } as never))
}

test('one flag per language, named; only the open language is on screen', async () => {
  const markup = await tabs('en')
  for (const locale of ['en', 'de', 'fr', 'es']) assert.match(markup, new RegExp(`data-flag="${locale}"`))
  assert.match(markup, /aria-label="German"[^>]*title="German"|title="German"[^>]*aria-label="German"/)
  assert.match(markup, /text of en/)
  assert.doesNotMatch(markup, /text of (de|fr|es)/)
  assert.doesNotMatch(markup, /Back to English/)
  assert.doesNotMatch(markup, /\p{Regional_Indicator}/u)
})

test('missing and not saved are a mark and words; another language has a way back to English', async () => {
  const markup = await tabs('de', { de: { unsaved: true }, fr: { missing: true } })
  assert.match(markup, /aria-label="German: not saved"/)
  assert.match(markup, /aria-label="French: not written"/)
  assert.match(text(markup), /German: not saved.*French: not written/)
  assert.match(markup, /<button[^>]*>Back to English<\/button>/)
})

test('a list says of each entry which languages have a page, by flag and name, and which are missing in words', async () => {
  const { BrandsTable } = await import('@/components/taxonomy/brands-table')
  const page = { slug: 's', description: null, seo: { titleOverride: null, description: null, shareImageMediaId: null, noindex: false, canonicalOverride: null, focusKeyphrase: null } }
  const markup = html(React.createElement(BrandsTable, { brands: [{ id: 'b', name: 'Bigtree', copy: { en: page, de: page }, productCount: 1 }] as never }))
  assert.match(markup, /data-flag="en"/)
  assert.match(markup, /data-flag="de"/)
  assert.doesNotMatch(markup, /data-flag="(fr|es)"/)
  assert.match(text(markup), /English, German.*Missing: French, Spanish/)
})
