'use client'

import { Tabs } from '@base-ui/react/tabs'

import { Flag } from '@/components/ui/flag'
import { SHOP_LOCALES, SOURCE_LOCALE, type ShopLocale } from '@/lib/domain/product-master/copy/types'
import type { ProductEditor } from '@/lib/domain/product-master/editor'

import { Box } from './box'
import { copyState, LANGUAGE_NAMES } from './editor-model'

export type LanguageMarks = { missing: boolean; stale: boolean; unsaved: boolean }

/** What a language's flag says beside its name, in words. */
export const markWords = ({ missing, stale, unsaved }: LanguageMarks): string[] => [missing ? 'not started' : null, stale ? 'out of date' : null, unsaved ? 'not saved' : null].filter((word): word is string => word !== null)

/** Around the whole tab: the flags are its tabs, and the middle column is the panel of the language open. */
export const LanguageRoot = Tabs.Root
export const LanguagePanel = Tabs.Panel

/** What the closed box says: which language is being edited, and which have something typed and not saved or out of date. */
export function languageNotes(locale: ShopLocale, copies: ProductEditor['copies'], unsaved: ReadonlySet<ShopLocale>): string[] {
  return [
    ...(locale === SOURCE_LOCALE ? [] : [`editing ${LANGUAGE_NAMES[locale]}`]),
    ...SHOP_LOCALES.flatMap((entry) => {
      const words = markWords({ missing: false, stale: Boolean(copies[entry]?.stale), unsaved: unsaved.has(entry) })
      return words.length > 0 ? [`${LANGUAGE_NAMES[entry]}: ${words.join(', ')}`] : []
    }),
  ]
}

/** The languages as flags. A tab list of the surrounding `LanguageRoot`. */
export function LanguageBox({ locale, onChange, copies, unsaved }: {
  locale: ShopLocale
  onChange: (locale: ShopLocale) => void
  copies: ProductEditor['copies']
  unsaved: ReadonlySet<ShopLocale>
}) {
  const entries = SHOP_LOCALES.map((entry) => {
    const words = markWords({ missing: !copies[entry], stale: Boolean(copies[entry]?.stale), unsaved: unsaved.has(entry) })
    // The state of a text that is there, and what is marked.
    const label = [copies[entry] ? copyState(copies[entry]).text : null, ...words].filter(Boolean).join(', ')
    return { entry, words, label: `${LANGUAGE_NAMES[entry]}: ${label}` }
  })
  const marked = entries.filter((each) => each.words.length > 0)
  return (
    <Box id="languages" title="Languages" notes={languageNotes(locale, copies, unsaved)}>
      <Tabs.List aria-label="Language" className="grid grid-cols-4 gap-1">
        {entries.map(({ entry, words, label }) => (
          <Tabs.Tab key={entry} value={entry} aria-label={label} title={label} className="relative flex min-h-14 flex-col items-center justify-center gap-1 rounded-md border border-transparent px-1 py-1 text-xs aria-selected:border-primary aria-selected:bg-info-soft aria-selected:font-semibold">
            <Flag locale={entry} className="h-5 w-8" />
            <span>{LANGUAGE_NAMES[entry]}</span>
            {words.length > 0 ? <span aria-hidden="true" className="absolute top-0.5 right-1 h-2.5 w-2.5 rounded-full bg-warning-solid" /> : null}
          </Tabs.Tab>
        ))}
      </Tabs.List>
      {marked.length > 0 ? (
        <ul className="mt-2 space-y-0.5 text-xs text-muted-foreground">
          {marked.map(({ entry, words }) => <li key={entry}>{LANGUAGE_NAMES[entry]}: {words.join(', ')}</li>)}
        </ul>
      ) : null}
      {locale === SOURCE_LOCALE ? null : <button type="button" className="mt-2 text-sm underline" onClick={() => onChange(SOURCE_LOCALE)}>Back to English</button>}
    </Box>
  )
}
