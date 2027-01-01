'use client'

import type { ReactNode } from 'react'
import { Tabs } from '@base-ui/react/tabs'

import { Flag } from '@/components/ui/flag'
import { SHOP_LOCALES, SOURCE_LOCALE, type ShopLocale } from '@/lib/domain/product-master/copy/types'

import { LOCALE_NAMES } from './payloads'

export type LocaleMarks = Partial<Record<ShopLocale, { missing?: boolean; unsaved?: boolean }>>

const words = (mark: { missing?: boolean; unsaved?: boolean } | undefined): string[] => [mark?.missing ? 'not written' : null, mark?.unsaved ? 'not saved' : null].filter((word): word is string => word !== null)

/** One tab per language of the webshop, the same panel for each. A screen opens in English, and only the open language is on it. */
export function LocaleTabs({ locale, onChange, marks, children }: { locale: ShopLocale; onChange: (locale: ShopLocale) => void; marks?: LocaleMarks; children: (locale: ShopLocale) => ReactNode }) {
  const marked = SHOP_LOCALES.filter((entry) => words(marks?.[entry]).length > 0)
  return (
    <Tabs.Root value={locale} onValueChange={(value) => onChange(value as ShopLocale)}>
      <Tabs.List aria-label="Language" className="flex flex-wrap gap-1 border-b">
        {SHOP_LOCALES.map((entry) => {
          const label = words(marks?.[entry]).length > 0 ? `${LOCALE_NAMES[entry]}: ${words(marks?.[entry]).join(', ')}` : LOCALE_NAMES[entry]
          return (
            <Tabs.Tab key={entry} value={entry} aria-label={label} title={label} className="flex min-h-9 items-center gap-1.5 rounded-t-md border-b-2 border-transparent px-2 text-sm aria-selected:border-primary aria-selected:font-semibold">
              <Flag locale={entry} />
              <span>{LOCALE_NAMES[entry]}</span>
              {words(marks?.[entry]).length > 0 ? <span aria-hidden="true" className="h-2 w-2 rounded-full bg-warning-solid" /> : null}
            </Tabs.Tab>
          )
        })}
      </Tabs.List>
      {marked.length > 0 ? <p className="pt-1 text-xs text-muted-foreground">{marked.map((entry) => `${LOCALE_NAMES[entry]}: ${words(marks?.[entry]).join(', ')}`).join('. ')}</p> : null}
      {locale === SOURCE_LOCALE ? null : <button type="button" className="pt-1 text-sm underline" onClick={() => onChange(SOURCE_LOCALE)}>Back to English</button>}
      {SHOP_LOCALES.map((entry) => (
        <Tabs.Panel key={entry} value={entry} className="space-y-3 pt-3">
          {children(entry)}
        </Tabs.Panel>
      ))}
    </Tabs.Root>
  )
}
