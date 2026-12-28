'use client'

import type { ReactNode } from 'react'
import { Tabs } from '@base-ui/react/tabs'

import { SHOP_LOCALES, type ShopLocale } from '@/lib/domain/product-master/copy/types'

export const LOCALE_NAMES: Record<ShopLocale, string> = { en: 'English', de: 'German', fr: 'French', es: 'Spanish' }

/** One tab per language of the webshop, the same panel for each. */
export function LocaleTabs({ locale, onChange, children }: { locale: ShopLocale; onChange: (locale: ShopLocale) => void; children: (locale: ShopLocale) => ReactNode }) {
  return (
    <Tabs.Root value={locale} onValueChange={(value) => onChange(value as ShopLocale)}>
      <Tabs.List aria-label="Language" className="flex gap-1 border-b">
        {SHOP_LOCALES.map((entry) => (
          <Tabs.Tab key={entry} value={entry} className="min-h-9 rounded-t-md border-b-2 border-transparent px-3 text-sm aria-selected:border-primary aria-selected:font-semibold">
            {LOCALE_NAMES[entry]}
          </Tabs.Tab>
        ))}
      </Tabs.List>
      {SHOP_LOCALES.map((entry) => (
        <Tabs.Panel key={entry} value={entry} className="space-y-3 pt-3">
          {children(entry)}
        </Tabs.Panel>
      ))}
    </Tabs.Root>
  )
}
