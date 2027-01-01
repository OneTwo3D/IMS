import { Flag } from '@/components/ui/flag'
import { SHOP_LOCALES, type ShopLocale } from '@/lib/domain/product-master/copy/types'

import { LOCALE_NAMES } from './payloads'

/** In a list: the languages an entry has a page in, as flags with their names, and the others in words. */
export function LanguagePages({ copy }: { copy: Partial<Record<ShopLocale, unknown>> }) {
  const present = SHOP_LOCALES.filter((entry) => copy[entry])
  const missing = SHOP_LOCALES.filter((entry) => !copy[entry])
  const names = present.map((entry) => LOCALE_NAMES[entry]).join(', ')
  return (
    <div className="space-y-0.5">
      {present.length === 0 ? null : (
        <div title={names} className="flex gap-1">
          {present.map((entry) => <Flag key={entry} locale={entry} />)}
          <span className="sr-only">{names}</span>
        </div>
      )}
      {missing.length === 0 ? null : <div className="text-xs text-muted-foreground">Missing: {missing.map((entry) => LOCALE_NAMES[entry]).join(', ')}</div>}
    </div>
  )
}
