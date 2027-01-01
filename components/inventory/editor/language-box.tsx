'use client'

import { Tabs } from '@base-ui/react/tabs'
import Link from 'next/link'

import { Flag } from '@/components/ui/flag'
import { SHOP_LOCALES, SOURCE_LOCALE, type ShopLocale } from '@/lib/domain/product-master/copy/types'
import type { ProductEditor } from '@/lib/domain/product-master/editor'

import { Box } from './box'
import { copyState, FIELD_LABELS, LANGUAGE_NAMES } from './editor-model'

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
export function LanguageBox({ locale, onChange, copies, unsaved, reviewOf }: {
  locale: ShopLocale
  onChange: (locale: ShopLocale) => void
  copies: ProductEditor['copies']
  unsaved: ReadonlySet<ShopLocale>
  /** The product id, where the Translations screen is there: a translation with findings or proposed picture texts, or a machine draft in review, then shows the way to that screen. */
  reviewOf?: string
}) {
  const copy = reviewOf && locale !== SOURCE_LOCALE ? copies[locale] : null
  const waiting = copy?.origin === 'machine' && copy.state === 'IN_REVIEW'
  const review = copy && (waiting || copy.findings.length > 0 || copy.proposedTexts > 0) ? copy : null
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
      {review ? (
        <div className="mt-2 space-y-1 text-sm">
          {waiting || review.findings.length > 0 ? (
            <p>
              {waiting
                ? `This ${LANGUAGE_NAMES[locale]} text is a machine draft waiting for review.${review.findings.length === 0 ? ' The checks found nothing.' : ` The checks have ${review.findings.length} ${review.findings.length === 1 ? 'finding' : 'findings'}:`}`
                : `This ${LANGUAGE_NAMES[locale]} text has ${review.findings.length} ${review.findings.length === 1 ? 'finding' : 'findings'} of the checks:`}
            </p>
          ) : null}
          {review.findings.length > 0 ? (
            <ul className="list-disc space-y-0.5 pl-5">
              {review.findings.map((finding, index) => <li key={index} className="wrap-anywhere">{finding.mediaId ? (finding.field === 'title' ? 'Download title' : 'Picture text') : (FIELD_LABELS[finding.field] ?? finding.field)}: {finding.detail}</li>)}
            </ul>
          ) : null}
          {review.proposedTexts > 0 ? (
            <p>{review.proposedTexts} proposed picture {review.proposedTexts === 1 ? 'text or download title has' : 'texts or download titles have'} not been written. {review.state === 'APPROVED' ? 'This text is approved, so it has to go back to draft before the Translations screen can write them.' : 'Only an approval on the Translations screen writes them.'}</p>
          ) : null}
          <p><Link className="underline" href={`/inventory/translations?open=${encodeURIComponent(reviewOf!)}&of=${locale}`}>{waiting ? 'Review it' : 'Open it'} on the Translations screen</Link></p>
        </div>
      ) : null}
      {locale === SOURCE_LOCALE ? null : <button type="button" className="mt-2 text-sm underline" onClick={() => onChange(SOURCE_LOCALE)}>Back to English</button>}
    </Box>
  )
}
