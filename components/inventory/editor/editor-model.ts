import type { PlannedLanguage, PublicationDifference, PublicationPlan } from '@/lib/domain/product-master/copy/publish'
import { COPY_FIELD_KEYS, SHOP_LOCALES, SOURCE_LOCALE, type CopyFields, type ShopLocale } from '@/lib/domain/product-master/copy/types'
import type { DiscontinuedRule } from '@/lib/domain/product-master/copy/visibility'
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
  // The English text a translation was made from (R296): the stored one keeps its own; only a new one takes the English that is on the screen.
  const sourceHash = draft ? draft.sourceHash : copy ? copy.sourceHash : (english?.currentSourceHash ?? null)
  const next = { fields, baseVersion: draft?.baseVersion ?? copy?.version ?? 0, sourceHash }
  return next.baseVersion === (copy?.version ?? 0) && sameFields(fields, fieldsOfCopy(copy)) ? undefined : next
}

/** The stored copy has moved on since the edit began: both texts are shown and the person chooses. An edit over a newer version than the page shows is ahead of the page, not behind it. */
export const conflicting = (draft: Draft | undefined, copy: EditorCopy | null): boolean => draft !== undefined && draft.baseVersion < (copy?.version ?? 0)

/** The draft, kept as typed, now over the stored copy as it is. */
export const rebased = (draft: Draft, copy: EditorCopy | null): Draft => ({ fields: draft.fields, baseVersion: copy?.version ?? 0, sourceHash: draft.sourceHash })

/** A draft that was saved stays on screen until the page holds the version the save made. */
export type ShellDraft = Draft & { savedAs?: number }

/** The draft after its save came back. What was typed while it ran stays, over the version the save made. */
export function afterSave(current: ShellDraft | undefined, sent: CopyFields, saved: CopyFields & { version: number; sourceHash: string | null }): ShellDraft {
  const over = { baseVersion: saved.version, sourceHash: saved.sourceHash }
  if (current && !sameFields(current.fields, sent)) return { fields: current.fields, ...over }
  return { fields: fieldsOfCopy(saved), ...over, savedAs: saved.version }
}

/** Of a change of one's own that leaves the text alone (review, approval, the tick): an edit begun over the version before it goes on over the one after. */
export const carried = (draft: ShellDraft | undefined, from: number, to: { version: number; sourceHash: string | null }): ShellDraft | undefined =>
  (draft && draft.baseVersion === from ? { ...draft, baseVersion: to.version, sourceHash: to.sourceHash } : draft)

export type RulePick = { rule: DiscontinuedRule | 'none'; successor: ProductEditor['successor'] }

/** What is chosen once a rule is saved: nothing of one's own where it is still what was sent. */
export const pickAfterSave = (current: RulePick | null, sent: RulePick | null): RulePick | null => (current === sent ? null : current)

export function discontinuedChanged(pick: RulePick | null, stored: ProductEditor['discontinued']): boolean {
  if (!pick) return false
  return pick.rule !== (stored.rule ?? 'none') || (pick.rule === 'none' ? null : (pick.successor?.id ?? null)) !== stored.successorProductId
}

/** What on the page is not saved: the languages whose text waits, and whether anything at all does. */
export function unsavedOf(state: {
  drafts: Partial<Record<ShopLocale, ShellDraft>>
  copies: ProductEditor['copies']
  mediaDrafts: Record<string, unknown>
  /** Texts typed for a picture or download that is gone by now are not waiting for anything. */
  items: readonly { id: string }[]
  discontinued: boolean
}): { languages: Set<ShopLocale>; page: boolean } {
  const languages = new Set(SHOP_LOCALES.filter((locale) => state.drafts[locale] && state.drafts[locale]!.savedAs === undefined))
  const media = Object.keys(state.mediaDrafts).some((key) => state.items.some((item) => key.startsWith(`${item.id}:`)))
  return { languages, page: languages.size > 0 || media || state.discontinued }
}

const GROUP_NAMES: Record<string, string> = {
  content: 'the name and descriptions', seo: 'the address and search fields', translations: 'the translations', media: 'the pictures and downloads', taxonomy: 'brand, categories, tags and attributes',
}
export const readOnlyNames = (groups: readonly string[]): string => groups.map((group) => GROUP_NAMES[group] ?? group).join(', ')

/** A refusal of the server as the screen says it: fields by the names over their boxes, and the checker's phrases in plain words. */
export function plainRefusal(message: string): string {
  return message
    .replace(/fields\.specs\.(\d+)\.(label|value): /g, (_, row: string, part: string) => `Specifications, row ${Number(row) + 1}, ${part}: `)
    .replace(/fields\.([A-Za-z]+(?:\.[A-Za-z]+)?): /g, (all, field: string) => (FIELD_LABELS[field] ? `${FIELD_LABELS[field]}: ` : all))
    .replace(/Too big: expected \w+ to have <=(\d+) characters/g, 'at most $1 characters')
    .replace(/Too big: expected \w+ to have <=(\d+) items/g, 'at most $1 rows')
    .replace(/Too small: expected string to have >=1 characters/g, 'must not be empty')
}

const PLANNED: Record<PlannedLanguage['what'], string> = {
  new: 'new on the page', changed: 'the text changes', address: 'only the address changes', same: 'unchanged', kept: 'stays as published, the working copy is not approved',
}

/** What one product's publication puts out, a line each. */
export function planLines(plan: PublicationPlan): string[] {
  return [
    ...plan.languages.map(({ locale, what }) => `${LANGUAGE_NAMES[locale]}: ${PLANNED[what]}`),
    ...plan.stayOut.map(({ locale, why }) => `${LANGUAGE_NAMES[locale]}: stays out, ${why === 'no_text' ? 'there is no text' : 'not approved'}`),
    plan.media ? 'Pictures and downloads change' : null,
    plan.taxonomy ? 'Brand, categories, tags or attributes change' : null,
    plan.product ? 'Visibility in the catalogue or the discontinued rule changes' : null,
    plan.changed ? null : 'Nothing new: no new version.',
  ].filter((line): line is string => line !== null)
}

/** The result of a publication, naming every product where there are several. */
export function publishedText(published: readonly { productId: string; version: number; changed: boolean }[], plans: readonly PublicationPlan[], productId: string): string {
  if (published.length === 1 && published[0]!.productId === productId) {
    return published[0]!.changed ? `Published, version ${published[0]!.version}.` : 'Nothing had changed since the last publication.'
  }
  const sku = (id: string) => plans.find((plan) => plan.productId === id)?.sku ?? id
  const changed = published.filter((each) => each.changed)
  const same = published.filter((each) => !each.changed)
  return [
    changed.length > 0 ? `Published: ${changed.map((each) => `${sku(each.productId)} version ${each.version}`).join(', ')}.` : null,
    same.length > 0 ? `Nothing new for ${same.map((each) => sku(each.productId)).join(', ')}.` : null,
  ].filter(Boolean).join(' ')
}

export const FIELD_LABELS: Record<string, string> = {
  name: 'Name', slug: 'Address (slug)', shortDescription: 'Product short description', description: 'Product description', specs: 'Specifications', seo: 'Search engines (SEO)',
  'seo.titleOverride': 'Title in search results', 'seo.description': 'Description in search results', 'seo.shareImageMediaId': 'Picture when shared', 'seo.noindex': 'Show in search engines',
  'seo.canonicalOverride': 'Canonical address', 'seo.focusKeyphrase': 'Focus keyphrase',
}

const specLines = (specs: CopyFields['specs']) => specs.map((row) => `${row.label}: ${row.value}`).join('\n')

/** The fields in which two texts differ, each as text. */
export function differences(mine: CopyFields, stored: CopyFields): { field: string; label: string; mine: string; stored: string }[] {
  const flat = (fields: CopyFields): Record<string, string> => ({
    name: fields.name, slug: fields.slug, shortDescription: fields.shortDescription ?? '', description: fields.description ?? '', specs: specLines(fields.specs),
    ...Object.fromEntries(Object.entries(fields.seo).map(([key, value]) => // `noindex` is said as the screen asks it, the other way round.
      [`seo.${key}`, typeof value === 'boolean' ? (value === (key === 'noindex') ? 'no' : 'yes') : (value ?? '')])),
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

export type Finding = { code: string; severity: 'block' | 'warn'; detail: string }

type Pictures = { items: readonly { id: string; kind: string; alt: Partial<Record<ShopLocale, string>> }[]; locale: ShopLocale }

/** The id of the field a finding of the SEO check is about. A missing alt text is the product picture's where that one has none, else the gallery's. */
export function findingField(code: string, pictures?: Pictures): string {
  if (code.startsWith('title_')) return 'copy-title'
  if (code.startsWith('description_')) return 'copy-search-description'
  if (code.startsWith('canonical_')) return 'copy-canonical'
  if (code === 'alt_missing') {
    const main = pictures?.items.find((item) => item.kind === 'image')
    return main && !main.alt[pictures!.locale] ? 'box-picture-title' : 'box-gallery-title'
  }
  if (code === 'no_internal_link') return 'field-description'
  return 'copy-title'
}

/** The words of a formatted text, without its elements. */
export function plainText(html: string): string {
  const named: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', nbsp: ' ', '#39': "'" }
  return html.replace(/<[^>]*>/g, ' ').replace(/&(amp|lt|gt|quot|nbsp|#39);/g, (_, name: string) => named[name]!).replace(/\s+/g, ' ').replace(/ ([.,;:!?])/g, '$1').trim()
}

/** The fields a refusal of the server names (`fields.<name>: ...`), by their first part. */
export function refusedFields(message: string): Set<string> {
  return new Set([...message.matchAll(/fields\.([A-Za-z]+)/g)].map((match) => match[1]!))
}

const FIELDS_OF: Record<string, readonly string[]> = { description: ['field-description'], shortDescription: [], specs: [], seo: ['copy-title', 'copy-search-description', 'copy-keyphrase', 'copy-canonical'] }

/** What a box (or a tab) holding these fields says while it is closed: something typed there and not saved, a refusal about it, a finding that blocks approval. */
export function boxNotes(names: readonly string[], state: { fields: CopyFields; stored: CopyFields; typed: boolean; refused: ReadonlySet<string>; findings: readonly Finding[] }): string[] {
  const [mine, stored] = [plain(state.fields), plain(state.stored)]
  const changed = state.typed && names.some((name) => canonical(mine[name as keyof CopyFields]) !== canonical(stored[name as keyof CopyFields]))
  const refused = names.some((name) => state.refused.has(name))
  const blocked = state.findings.some((finding) => finding.severity === 'block' && names.some((name) => FIELDS_OF[name]?.includes(findingField(finding.code))))
  return [changed ? 'not saved' : null, refused ? 'refused' : null, blocked ? 'blocked by a check' : null].filter((note): note is string => note !== null)
}

/** What the "Product picture" or the "Gallery" box says while it is closed, each of its own pictures. `refused`: an action started there was refused. */
export function pictureNotes(box: 'picture' | 'gallery', state: Pictures & { drafts: Record<string, unknown>; refused: boolean; findings: readonly Finding[] }): string[] {
  const images = state.items.filter((item) => item.kind === 'image')
  const own = box === 'picture' ? images.slice(0, 1) : images.slice(1)
  const typed = own.some((item) => Object.keys(state.drafts).some((key) => key.startsWith(`${item.id}:`)))
  const blocked = state.findings.some((finding) => finding.severity === 'block' && finding.code === 'alt_missing') && findingField('alt_missing', state) === `box-${box}-title`
  return [typed ? 'not saved' : null, state.refused ? 'refused' : null, blocked ? 'blocked by a check' : null].filter((note): note is string => note !== null)
}

/** What "Delete picture" adds where a description of the product shows the picture; null where none does. */
export function deleteWarning(textIn: readonly ShopLocale[] | undefined): string | null {
  if (!textIn?.length) return null
  return `A description of this product shows the picture (${textIn.map((locale) => LANGUAGE_NAMES[locale]).join(', ')}). Deleting it here does not change the text: take it out there too.`
}

/** What is said once the server has taken a new order. */
export function movedText(items: readonly { id: string; kind: string; name: string }[], orderedIds: readonly string[], movedId: string): string {
  const moved = items.find((item) => item.id === movedId)
  if (!moved) return 'Moved.'
  const own = orderedIds.filter((id) => items.find((item) => item.id === id)?.kind === moved.kind)
  return `${moved.name} moved to position ${own.indexOf(movedId) + 1} of ${own.length}.`
}
