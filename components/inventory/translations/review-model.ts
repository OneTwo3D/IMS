import { FIELD_LABELS, LANGUAGE_NAMES } from '@/components/inventory/editor/editor-model'
import type { CopyFields, ShopLocale } from '@/lib/domain/product-master/copy/types'
import type { QaFinding } from '@/lib/domain/product-master/translate/qa'

/** WHAT THE TRANSLATION REVIEW SCREEN DECIDES, without React. The actions judge everything again. */

export type ReviewFieldKey = 'name' | 'slug' | 'shortDescription' | 'description' | 'specs' | 'seo.titleOverride' | 'seo.description'
export const REVIEW_FIELDS: readonly ReviewFieldKey[] = ['name', 'slug', 'shortDescription', 'description', 'specs', 'seo.titleOverride', 'seo.description']

export const fieldLabel = (field: ReviewFieldKey): string => FIELD_LABELS[field]!
/** The id of a field's block, which the jump links go to. */
export const fieldId = (field: string): string => `review-${field.replace('.', '-')}`

const valueOf = (fields: CopyFields, key: ReviewFieldKey): unknown =>
  key === 'seo.titleOverride' ? fields.seo.titleOverride : key === 'seo.description' ? fields.seo.description : fields[key]

const empty = (value: unknown) => value === null || value === undefined || value === '' || (Array.isArray(value) && value.length === 0)
const same = (a: unknown, b: unknown) => (empty(a) && empty(b)) || JSON.stringify(a) === JSON.stringify(b)

export type ReviewField = {
  field: ReviewFieldKey
  /** Against what is published in this language; everything where nothing is. */
  changed: 'new' | 'changed' | null
  englishChanged: boolean
  findings: QaFinding[]
  /** Shown closed: nothing in it differs from what is published, its English is the one it was made from and no check found anything. */
  folded: boolean
}

export function reviewFields({ english, draft, published, changedSourceFields, findings }: {
  english: CopyFields
  draft: CopyFields
  published: CopyFields | null
  /** Of a stale draft: the English fields that moved; null where that was not recorded, which unfolds everything. */
  changedSourceFields: readonly string[] | null
  findings: readonly QaFinding[]
}): ReviewField[] {
  return REVIEW_FIELDS.flatMap((field) => {
    const [source, text, shown] = [valueOf(english, field), valueOf(draft, field), published ? valueOf(published, field) : null]
    const found = findings.filter((finding) => !finding.mediaId && finding.field === field)
    // A field that neither language fills says nothing.
    if (empty(source) && empty(text) && empty(shown) && found.length === 0) return []
    const changed = published === null ? 'new' as const : same(text, shown) ? null : 'changed' as const
    const englishChanged = changedSourceFields === null || changedSourceFields.includes(field)
    return [{ field, changed, englishChanged, findings: found, folded: changed === null && !englishChanged && found.length === 0 }]
  })
}

/** While fields are edited, every search field stands in one block. (No finding is of the address.) */
const EDITED_IN: Partial<Record<string, string>> = { 'seo.description': 'seo.titleOverride' }

export type ListedFinding = { key: string; href: string; where: string; detail: string }

/** Every finding together, each with where it is and what its jump link goes to. */
export function listedFindings(findings: readonly QaFinding[], pictures: readonly { mediaId: string; name: string }[], editing = false): ListedFinding[] {
  return findings.map((finding, index) => {
    const picture = finding.mediaId ? pictures.find((each) => each.mediaId === finding.mediaId) : null
    const where = finding.mediaId
      ? `${finding.field === 'title' ? 'Download title' : 'Picture text'}${picture ? ` of ${picture.name}` : ''}`
      : `${FIELD_LABELS[finding.field] ?? finding.field}${finding.row ? `, row ${finding.row}` : ''}`
    // A proposal that was refused has no box of its own: its link goes to the block of the proposals.
    const target = finding.mediaId ? (picture ? `review-media-${finding.mediaId}` : 'review-media') : fieldId(editing ? EDITED_IN[finding.field] ?? finding.field : finding.field)
    return { key: `${index} ${finding.code}`, href: `#${target}`, where, detail: finding.detail }
  })
}

export type Listed = { productId: string; locale: string }

/** The copy to open once this one is dealt with: the next of the list, else the one before it, else none. */
export function nextAfter<T extends Listed>(rows: readonly T[], current: Listed): T | null {
  const at = rows.findIndex((row) => row.productId === current.productId && row.locale === current.locale)
  if (at < 0) return rows[0] ?? null
  return rows[at + 1] ?? rows[at - 1] ?? null
}

export type ListFilter = { locale: ShopLocale | null; view: 'in_review' | 'sent_back'; page: number }
export const SCREEN = '/inventory/translations'

/** The screen's address: the list with this filter, or with `open` one copy of it. */
export function screenAddress(filter: ListFilter, open?: Listed): string {
  const query = new URLSearchParams()
  if (filter.locale) query.set('lang', filter.locale)
  if (filter.view === 'sent_back') query.set('view', 'sent_back')
  if (filter.page > 1) query.set('page', String(filter.page))
  if (open) {
    query.set('open', open.productId)
    query.set('of', open.locale)
  }
  const text = query.toString()
  return text ? `${SCREEN}?${text}` : SCREEN
}

export const languageName = (locale: ShopLocale): string => LANGUAGE_NAMES[locale]

/** A picture text the person has typed: `over` is the proposal it was typed over, `name` what its box was labelled. */
export type TypedText = { text: string; over: string; name: string }
export type OutdatedText = { key: string; text: string; name: string; proposal: string | null }

/**
 * WHAT IS TYPED AGAINST WHAT IS PROPOSED NOW. Typed over the proposal that is still there: it is what the box holds and what an approval sends. Typed over a proposal that has changed or
 * gone (`proposal` null): shown apart, for the person to use or drop, and never laid over the new one.
 */
export function typedPictureTexts(typed: Readonly<Record<string, TypedText>>, proposals: readonly { mediaId: string; field: string; text: string }[]): { current: Record<string, string>; outdated: OutdatedText[]; names: string[] } {
  const proposed = new Map(proposals.map((each) => [`${each.mediaId} ${each.field}`, each.text]))
  const current: Record<string, string> = {}
  const outdated: OutdatedText[] = []
  for (const [key, entry] of Object.entries(typed)) {
    if (proposed.get(key) === entry.over) current[key] = entry.text
    else outdated.push({ key, text: entry.text, name: entry.name, proposal: proposed.get(key) ?? null })
  }
  return { current, outdated, names: Object.values(typed).map((entry) => entry.name) }
}

/** Whether the screen reads again after a refusal: these say that the server has moved on. */
export const readsAgain = (code: string): boolean => ['conflict', 'findings_open', 'busy', 'stopped'].includes(code)

/**
 * Whether Approve can be pressed. `outdated`: how many typed picture texts stand apart from a proposal that moved. `open`: there are findings, which wait for the tick, given for one version
 * (`accepted`) of the copy.
 */
export const mayApprove = ({ pending, editing, english, outdated, open, accepted, version }: { pending: boolean; editing: boolean; english: boolean; outdated: number; open: boolean; accepted: number | null; version: number }): boolean =>
  !pending && !editing && english && outdated === 0 && (!open || accepted === version)
