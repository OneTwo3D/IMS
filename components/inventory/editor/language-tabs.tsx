'use client'

import type { ReactNode } from 'react'
import { Tabs } from '@base-ui/react/tabs'

import { SHOP_LOCALES, type ShopLocale } from '@/lib/domain/product-master/copy/types'
import type { ProductEditor } from '@/lib/domain/product-master/editor'

import { copyState, LANGUAGE_NAMES } from './editor-model'

/** One tab per language, over all four sections. Each says its state, and whether something typed there is not saved. */
export function LanguageTabs({ locale, onChange, copies, unsaved, children }: {
  locale: ShopLocale
  onChange: (locale: ShopLocale) => void
  copies: ProductEditor['copies']
  unsaved: ReadonlySet<ShopLocale>
  children: ReactNode
}) {
  return (
    <Tabs.Root value={locale} onValueChange={(value) => onChange(value as ShopLocale)}>
      <Tabs.List aria-label="Language" className="flex flex-wrap gap-1 border-b">
        {SHOP_LOCALES.map((entry) => (
          <Tabs.Tab key={entry} value={entry} className="min-h-11 rounded-t-md border-b-2 border-transparent px-3 text-left text-sm aria-selected:border-primary aria-selected:font-semibold">
            {LANGUAGE_NAMES[entry]}
            <span className="block text-xs font-normal text-muted-foreground">
              {copyState(copies[entry]).text}{copies[entry]?.stale ? ', out of date' : ''}{unsaved.has(entry) ? ', not saved' : ''}
            </span>
          </Tabs.Tab>
        ))}
      </Tabs.List>
      <Tabs.Panel value={locale} className="space-y-4 pt-3">
        {children}
      </Tabs.Panel>
    </Tabs.Root>
  )
}
