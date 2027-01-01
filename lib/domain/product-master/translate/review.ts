import { WEBSHOP_STATUS_NOT_HIDDEN } from '@/lib/products/lifecycle'
import { compareNameSkuId } from '@/lib/ui/by-product-name'
import { logActivity } from '@/lib/activity-log'
import { db } from '@/lib/db'
import { sanitiseDescriptionHtml } from '../copy/sanitise'
import { proposalApplies, SOURCE_LOCALE, type CopyFields, type CopyResult, type ProposedMediaText, type PublishedProduct } from '../copy/types'
import { getProductEditor, type ProductEditor } from '../editor'
import { createTranslateClient } from './client'
import { draftTranslation, type DraftFailureCode } from './draft'
import { TARGET_LOCALES, type TargetLocale } from './glossary'
import { getTranslationConfig } from './settings'
import type { QaFinding } from './qa'

/**
 * WHAT THE TRANSLATION REVIEW SCREEN READS, AND "DRAFT AGAIN", for one person (app/actions/product-translations.ts, which checks the switches and the permission: nothing here does).
 * Approving, saving and sending back are the product editor's own (editor.ts). AN ACTIVITY ENTRY CARRIES VERSIONS AND FIELD NAMES, NEVER PRODUCT TEXT.
 */

export type ReviewView = 'in_review' | 'sent_back'
export const REVIEW_PAGE_SIZE = 50
/** A draft a person asks for: as long as a run of the job, so that the request ends within the 300 s the shortest proxy set-up waits. No call starts with less than 90 s of it left. */
export const DRAFT_AGAIN_MS = 4 * 60_000
const CALL_MS = 120_000
/** Drafts asked for by hand at once, in this process: each holds a lock connection for its whole length, and the pool of those is shared. */
const HAND_DRAFTS = 2
let byHand = 0

/** One row of the list. English only: the translated text is shown where a copy is opened. */
export type ReviewRow = { productId: string; locale: TargetLocale; sku: string; name: string; findings: number; changedAt: string }
export type ReviewList = { rows: ReviewRow[]; total: number; page: number; pages: number }

export async function listTranslationReviews({ locale, view = 'in_review', page = 1 }: { locale?: TargetLocale | null; view?: ReviewView; page?: number }): Promise<ReviewList> {
  const found = await db.productCopy.findMany({
    where: {
      locale: { in: locale ? [locale] : [...TARGET_LOCALES] },
      product: WEBSHOP_STATUS_NOT_HIDDEN,
      // Sent back: a machine draft a person did not want, which nothing drafts again before its English changes.
      ...(view === 'sent_back' ? { state: 'DRAFT' as const, origin: 'machine', sentBackSourceHash: { not: null } } : { state: 'IN_REVIEW' as const }),
    },
    select: { id: true, productId: true, locale: true, updatedAt: true, product: { select: { sku: true, name: true, copies: { where: { locale: SOURCE_LOCALE }, select: { name: true } } } } },
  })
  const named = found
    .map((copy) => ({ copy, name: copy.product.copies[0]?.name ?? copy.product.name }))
    // The product's name as the other lists sort it, then the SKU, then the language.
    .map((row) => ({ ...row, sku: row.copy.product.sku, id: `${row.copy.productId} ${TARGET_LOCALES.indexOf(row.copy.locale as TargetLocale)}` }))
    .sort(compareNameSkuId)
  const pages = Math.max(1, Math.ceil(named.length / REVIEW_PAGE_SIZE))
  const at = Math.min(Math.max(1, Math.trunc(page) || 1), pages)
  const shown = named.slice((at - 1) * REVIEW_PAGE_SIZE, at * REVIEW_PAGE_SIZE)
  const findings = new Map(
    (await db.productCopy.findMany({ where: { id: { in: shown.map((row) => row.copy.id) } }, select: { id: true, findings: true } }))
      .map((row) => [row.id, ((row.findings ?? []) as unknown[]).length]),
  )
  return {
    rows: shown.map(({ copy, name }) => ({ productId: copy.productId, locale: copy.locale as TargetLocale, sku: copy.product.sku, name, findings: findings.get(copy.id) ?? 0, changedAt: copy.updatedAt.toISOString() })),
    total: named.length,
    page: at,
    pages,
  }
}

export type ReviewProposal = ProposedMediaText & { name: string; thumb: string | null }
export type ReviewRefused = { mediaId: string; field: 'alt' | 'title'; name: string; thumb: string | null; stale: boolean }
export type TranslationReview = {
  editor: ProductEditor
  locale: TargetLocale
  /** This language as the newest publication shows it. */
  published: CopyFields | null
  /** The proposed texts an approval would write now. */
  proposals: ReviewProposal[]
  /** The pictures and downloads whose text the checks found something in and no approval would write: none was proposed, or (`stale`) the proposal no longer applies. */
  refused: ReviewRefused[]
  /** Why no machine draft replaces this copy, as a sentence; null where "draft again" can. */
  held: string | null
}

const NOT_FOUND = { ok: false, code: 'not_found', message: 'There is no such translation.' } as const

function heldBecause(copy: { lockedByPerson: boolean; editedHere: boolean; originUnknown: boolean; origin: string }): string | null {
  if (copy.editedHere) return 'A person has typed this text in the IMS, so no machine draft replaces it.'
  if (copy.originUnknown) return 'The shop could not say where this text comes from, so no machine draft replaces it.'
  if (copy.lockedByPerson) return 'This text is a person’s own, so no machine draft replaces it.'
  if (copy.origin !== 'machine') return 'This text was not drafted by the machine, so no machine draft replaces it.'
  return null
}

/** The smallest stored copy of a picture, by the route that serves it to staff (as the editor's boxes do). */
const thumbnailOf = (media: { id: string; width: number | null }): string => `/api/product-media/${encodeURIComponent(media.id)}${(media.width ?? 0) >= 320 ? '?width=320' : ''}`

const shownAs = (row: { id: string; kind: string; storageKey: string; width: number | null }) => ({ name: row.storageKey.slice(row.storageKey.lastIndexOf('/') + 1), thumb: row.kind === 'image' ? thumbnailOf(row) : null })

const shownHtml = (html: string | null): string | null => (html === null ? null : sanitiseDescriptionHtml(html))

export async function getTranslationReview(productId: string, locale: TargetLocale): Promise<CopyResult<TranslationReview>> {
  const read = await getProductEditor(productId)
  if (!read.ok) return NOT_FOUND
  const editor = read.value
  if (!editor.copies[locale]) return NOT_FOUND
  const copy = await db.productCopy.findUnique({ where: { productId_locale: { productId, locale } } })
  if (!copy) return NOT_FOUND
  const latest = await db.productPublication.findFirst({ where: { productId }, orderBy: { version: 'desc' }, select: { snapshot: true } })
  const published = (latest?.snapshot as PublishedProduct | undefined)?.locales?.[locale] ?? null
  const media = await db.productMedia.findMany({ where: { productId }, select: { id: true, kind: true, storageKey: true, width: true, alt: true, title: true } })
  const proposals = editor.masters.translations !== 'ims' ? [] : ((copy.mediaTexts ?? []) as ProposedMediaText[]).flatMap((proposal) => {
    const row = media.find((each) => each.id === proposal.mediaId)
    if (!row || !proposalApplies(proposal, row, locale)) return []
    return [{ ...proposal, ...shownAs(row) }]
  })
  const listed = new Set(proposals.map((each) => `${each.mediaId} ${each.field}`))
  const refused: ReviewRefused[] = []
  for (const finding of (copy.findings ?? []) as QaFinding[]) {
    const row = finding.mediaId ? media.find((each) => each.id === finding.mediaId) : undefined
    if (!row || (finding.field !== 'alt' && finding.field !== 'title') || listed.has(`${row.id} ${finding.field}`)) continue
    listed.add(`${row.id} ${finding.field}`)
    // A proposal may be stored for it all the same, one no approval would write any more.
    const stale = ((copy.mediaTexts ?? []) as ProposedMediaText[]).some((each) => each.mediaId === row.id && each.field === finding.field)
    refused.push({ mediaId: row.id, field: finding.field, stale, ...shownAs(row) })
  }
  return {
    ok: true,
    value: {
      editor,
      locale,
      published: published && { ...published, shortDescription: shownHtml(published.shortDescription), description: shownHtml(published.description) },
      proposals,
      refused,
      held: heldBecause(copy),
    },
  }
}

export type DraftAgainResult = { ok: true; value: { findings: QaFinding[] } } | { ok: false; code: DraftFailureCode | 'invalid'; message: string }

/** What a refusal of "draft again" says. Every code has one. */
export const DRAFT_AGAIN_REFUSALS: Readonly<Record<DraftFailureCode, string>> = {
  switch_off: 'Machine translation is switched off.',
  locked: 'A person holds this copy, so no machine draft replaces it.',
  busy: 'A draft of this translation is already being made. Nothing was sent a second time.',
  no_source: 'There is no English copy to translate.',
  not_approved: 'The English copy is not approved.',
  not_master: 'WooCommerce is still the master of translations, so the IMS makes no draft.',
  not_configured: 'Machine translation is not set up: the settings lack the key, the model or its prices, or the service did not accept them.',
  settings_unreadable: 'The settings of machine translation could not be read. Nothing was sent.',
  not_found: 'There is no such translation.',
  conflict: 'The copy has changed since it was opened. Nothing was saved.',
  budget_spent: 'The translation budget of today does not hold this draft.',
  model_error: 'The translation service gave no usable answer. The text is as it was.',
  stopped: 'The draft was stopped before it was finished: it took too long, or its hold on the copy was lost. The text is as it was; what was already paid for is remembered for the next draft.',
}
const TOO_LARGE = 'This product costs more in one call than the whole budget of a day, so it cannot be drafted with that budget.'

/** Everything anew, past the memory, over the version that was on the screen. Also for a draft a person sent back; never for a text a person has made their own. */
export async function draftTranslationAgain(args: { productId: string; locale: TargetLocale; expectedVersion: number; userId: string }): Promise<DraftAgainResult> {
  const { productId, locale, expectedVersion, userId } = args
  const copy = await db.productCopy.findUnique({ where: { productId_locale: { productId, locale } } })
  if (!copy) return { ok: false, code: 'not_found', message: DRAFT_AGAIN_REFUSALS.not_found }
  const held = heldBecause(copy)
  if (held) return { ok: false, code: 'locked', message: held }
  // As the list: a product the webshop does not show by its status is not paid for.
  if ((await db.product.count({ where: { AND: [{ id: productId }, WEBSHOP_STATUS_NOT_HIDDEN] } })) === 0) {
    return { ok: false, code: 'not_found', message: 'This product is Archived or Component, so the webshop does not show it and no draft is made.' }
  }
  const configured = await getTranslationConfig()
  if (!configured.ok) {
    const code = configured.unreadable ? 'settings_unreadable' : 'not_configured'
    return { ok: false, code, message: DRAFT_AGAIN_REFUSALS[code] }
  }
  const { config } = configured
  const client = createTranslateClient({ apiKey: config.apiKey, model: config.model, timeoutMs: CALL_MS })
  if (byHand >= HAND_DRAFTS) return { ok: false, code: 'busy', message: 'Two drafts are already being made by hand. This one can be started once one of them has finished.' }
  byHand += 1
  let result
  try {
    result = await draftTranslation({ productId, locale, client, config, fresh: true, asked: true, expectedVersion, deadline: Date.now() + DRAFT_AGAIN_MS })
  } finally {
    byHand -= 1
  }
  if (!result.ok) return { ok: false, code: result.code, message: result.tooLarge ? TOO_LARGE : DRAFT_AGAIN_REFUSALS[result.code] }
  const [product, saved] = await Promise.all([
    db.product.findUnique({ where: { id: productId }, select: { sku: true } }),
    db.productCopy.findUnique({ where: { productId_locale: { productId, locale } }, select: { version: true } }),
  ])
  await logActivity({ entityType: 'PRODUCT', entityId: productId, userId, tag: 'inventory', action: 'copy_drafted_again', description: `Had the webshop text drafted again of product ${product?.sku ?? productId}`, metadata: { locale, version: saved?.version } })
  return { ok: true, value: { findings: result.findings } }
}
