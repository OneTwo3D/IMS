import type { PublicationDifference } from '@/lib/domain/product-master/copy/publish'
import { COPY_FIELD_KEYS, SHOP_LOCALES, SOURCE_LOCALE, type CopyFields, type ShopLocale } from '@/lib/domain/product-master/copy/types'
import type { EditorCopy, ProductEditor } from '@/lib/domain/product-master/editor'

/**
 * WHAT THE PRODUCT EDITOR'S SCREEN DECIDES, without React: which edits are waiting to be saved, whether the stored text has moved under one of them, and what each state is called. The actions
 * judge every save again; nothing here is a rule of its own about the data.
 */

export const LANGUAGE_NAMES: Record<ShopLocale, string> = { en: 'English', de: 'German', fr: 'French', es: 'Spanish' }

export const EMPTY_FIELDS: CopyFields = {
  name: '', slug: '', shortDescription: null, description: null, specs: [],
  seo: { titleOverride: null, description: null, shareImageMediaId: null, noindex: false, canonicalOverride: null, focusKeyphrase: null },
}

/** The fields of a copy that a save takes, and nothing else of the view. */
export function fieldsOfCopy(copy: CopyFields | null): CopyFields {
  if (!copy) return EMPTY_FIELDS
  return { ...(Object.fromEntries(COPY_FIELD_KEYS.map((key) => [key, copy[key]])) as CopyFields), seo: { ...copy.seo }, specs: copy.specs.map(({ label, value }) => ({ label, value })) }
}

const canonical = (value: unknown): string => JSON.stringify(value, (_, inner: unknown) =>
  inner && typeof inner === 'object' && !Array.isArray(inner) ? Object.fromEntries(Object.entries(inner).sort(([a], [b]) => (a < b ? -1 : 1))) : inner)

/** An emptied box and nothing are the same. */
const plain = (fields: CopyFields) => ({
  ...fields,
  shortDescription: fields.shortDescription || null,
  description: fields.description || null,
  seo: Object.fromEntries(Object.entries(fields.seo).map(([key, value]) => [key, value === '' ? null : value])),
})

export const sameFields = (a: CopyFields, b: CopyFields): boolean => canonical(plain(a)) === canonical(plain(b))

/** An edit of one language that is not saved: what was typed, and what it was typed over. */
export type Draft = { fields: CopyFields; baseVersion: number; sourceHash: string | null }

/** The draft after a change; undefined where what is typed is what is stored, so that nothing is waiting. */
export function draftAfter(draft: Draft | undefined, copy: EditorCopy | null, english: EditorCopy | null, fields: CopyFields): Draft | undefined {
  const next = { fields, baseVersion: draft?.baseVersion ?? copy?.version ?? 0, sourceHash: draft ? draft.sourceHash : (english?.currentSourceHash ?? null) }
  return next.baseVersion === (copy?.version ?? 0) && sameFields(fields, fieldsOfCopy(copy)) ? undefined : next
}

/** The stored copy has changed since the edit began: both texts are shown and the person chooses. */
export const conflicting = (draft: Draft | undefined, copy: EditorCopy | null): boolean => draft !== undefined && draft.baseVersion !== (copy?.version ?? 0)

/** The draft, kept as typed, now over the stored copy as it is. */
export const rebased = (draft: Draft, copy: EditorCopy | null, english: EditorCopy | null): Draft => ({ fields: draft.fields, baseVersion: copy?.version ?? 0, sourceHash: english?.currentSourceHash ?? null })

export const FIELD_LABELS: Record<string, string> = {
  name: 'Name', slug: 'Address (slug)', shortDescription: 'Short description', description: 'Description', specs: 'Specifications', seo: 'Search and sharing',
  'seo.titleOverride': 'Search title', 'seo.description': 'Search description', 'seo.shareImageMediaId': 'Share picture', 'seo.noindex': 'Hidden from search engines',
  'seo.canonicalOverride': 'Canonical address', 'seo.focusKeyphrase': 'Focus keyphrase',
}

const specLines = (specs: CopyFields['specs']) => specs.map((row) => `${row.label}: ${row.value}`).join('\n')

/** The fields in which two texts differ, each as text. */
export function differences(mine: CopyFields, stored: CopyFields): { field: string; label: string; mine: string; stored: string }[] {
  const flat = (fields: CopyFields): Record<string, string> => ({
    name: fields.name, slug: fields.slug, shortDescription: fields.shortDescription ?? '', description: fields.description ?? '', specs: specLines(fields.specs),
    ...Object.fromEntries(Object.entries(fields.seo).map(([key, value]) => [`seo.${key}`, typeof value === 'boolean' ? (value ? 'yes' : 'no') : (value ?? '')])),
  })
  const [a, b] = [flat(mine), flat(stored)]
  return Object.keys(a).filter((field) => a[field] !== b[field]).map((field) => ({ field, label: FIELD_LABELS[field] ?? field, mine: a[field], stored: b[field] }))
}

export type Tone = 'neutral' | 'info' | 'success' | 'warning' | 'danger'

export function copyState(copy: EditorCopy | null): { tone: Tone; text: string } {
  if (!copy) return { tone: 'neutral', text: 'Not started' }
  if (copy.state === 'APPROVED') return { tone: 'success', text: 'Approved' }
  return copy.state === 'IN_REVIEW' ? { tone: 'info', text: 'In review' } : { tone: 'neutral', text: 'Draft' }
}

/** What has to be said about a language besides its state, in plain words. */
export function copyNotes(copy: EditorCopy | null): { tone: Tone; text: string }[] {
  if (!copy) return []
  const notes: { tone: Tone; text: string }[] = []
  if (copy.stale) {
    const changed = copy.changedSourceFields
    const what = changed === null ? 'Which fields changed was not recorded.' : changed.length === 0 ? '' : `Changed in English: ${changed.map((field) => FIELD_LABELS[field] ?? field).join(', ')}.`
    notes.push({ tone: 'warning', text: `Translation out of date: the English text has changed since it was made. ${what}`.trim() })
  }
  if (copy.lock === 'edited_here') notes.push({ tone: 'info', text: 'Typed here: the import from the shop leaves this text as it is.' })
  if (copy.lock === 'edited_in_shop') notes.push({ tone: 'info', text: 'Edited in the shop: machine translation keeps off it. The import still brings the shop\'s newer text.' })
  if (copy.lock === 'origin_unknown') notes.push({ tone: 'info', text: 'The shop could not say where this translation comes from: machine translation keeps off it. The import still brings the shop\'s newer text.' })
  if (copy.temporarySlug) notes.push({ tone: 'danger', text: 'The address is a temporary one (moving-...) left by an earlier import. It is not published like this: give the copy a proper address.' })
  return notes
}

const listed = (locales: readonly ShopLocale[]) => locales.map((locale) => LANGUAGE_NAMES[locale]).join(', ')

/**
 * What a publication would change, a line each. `publishable`: there is something that publishing would put right; a language that is merely not approved is not. `except`: the language a
 * person is about to take off.
 */
export function waitingChanges(waiting: PublicationDifference | null, except?: ShopLocale): { publishable: boolean; lines: string[]; notes: string[] } {
  if (!waiting) return { publishable: false, lines: [], notes: [] }
  const texts = waiting.texts.filter((locale) => locale !== except)
  const slugOnly = texts.filter((locale) => waiting.slugOnly.includes(locale))
  const full = texts.filter((locale) => !slugOnly.includes(locale))
  const lines = [
    full.length > 0 ? `Text: ${listed(full)}` : null,
    slugOnly.length > 0 ? `Address only: ${listed(slugOnly)}` : null,
    waiting.media ? 'Pictures and downloads (which, their order or their texts)' : null,
    waiting.taxonomy ? 'Brand, categories, tags or attributes' : null,
    waiting.product ? 'Visibility in the catalogue or the discontinued rule' : null,
  ].filter((line): line is string => line !== null)
  const notApproved = waiting.notApproved.filter((locale) => locale !== except)
  const notes = [
    notApproved.length > 0 ? `${listed(notApproved)}: published, but the working copy is no longer approved. The page keeps what was published until it is approved again.` : null,
    waiting.removed.length > 0 ? `${listed(waiting.removed)}: on the published page, but the shop no longer shows it.` : null,
  ].filter((line): line is string => line !== null)
  return { publishable: lines.length > 0, lines, notes }
}

const textGroup = (locale: ShopLocale): 'content' | 'translations' => (locale === SOURCE_LOCALE ? 'content' : 'translations')

/** Said beside the approve button (R1): an approval that the next import can take back. */
export function approveWarning(editor: ProductEditor, locale: ShopLocale): string | null {
  const copy = editor.copies[locale]
  if (!copy || copy.lock === 'edited_here' || editor.masters[textGroup(locale)] !== 'woo') return null
  return `WooCommerce is the master of this text. The approval lasts only while the shop shows the ${LANGUAGE_NAMES[locale]} page: if that page is a draft there, the next import sets the copy back to draft. A language already published stays on the published page.`
}

export const canUnlock = (editor: ProductEditor, locale: ShopLocale): boolean => {
  const copy = editor.copies[locale]
  return Boolean(copy && editor.masters[textGroup(locale)] === 'woo' && (copy.lock !== null || copy.touchedHere))
}

export const canTakeOff = (editor: ProductEditor, locale: ShopLocale): boolean => locale !== SOURCE_LOCALE && Boolean(editor.publication?.languages.includes(locale))

export const allWoo = (editor: ProductEditor): boolean => Object.values(editor.masters).every((master) => master === 'woo')

export function discontinuedProblem(discontinued: ProductEditor['discontinued']): string | null {
  return discontinued.rule === 'redirect' && discontinued.successorProductId === null
    ? 'To put right: this product redirects, but it has no successor (it may have been deleted). Choose one, or another rule.'
    : null
}

/** What a set of unsaved edits is called in the warning. */
export function unsavedLanguages(drafts: Partial<Record<ShopLocale, Draft>>): string {
  return listed(SHOP_LOCALES.filter((locale) => drafts[locale]))
}
