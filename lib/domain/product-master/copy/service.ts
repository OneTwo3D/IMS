import { z } from 'zod'

import { Prisma, type ProductCopy } from '@/app/generated/prisma/client'
import { db } from '@/lib/db'
import { isUniqueConstraintViolation } from '@/lib/db/prisma-unique-violation'
import { canonicalJson, sha256Hex } from '@/lib/first-load/snapshot'
import { groupOfField, type ProductMasterMap } from '../groups'
import { mastersIn } from '../settings'
import { cleanAlt } from '../media/text'
import { raiseMediaVersion } from '../media/version'
import type { TargetLocale } from '../translate/glossary'
import type { QaFinding } from '../translate/qa'
import { translationSwitchesOn } from '../translate/settings'
import { safePublicAddress, sanitiseDescriptionHtml } from './sanitise'
import { slugFrom } from './slug'
import {
  COPY_FIELD_KEYS,
  SEO_FIELD_KEYS,
  SHOP_LOCALES,
  SOURCE_LOCALE,
  type ApprovedMediaText,
  type CopyFields,
  type CopyOrigin,
  type CopyResult,
  type CopyState,
  type ProductCopyView,
  type ProposedMediaText,
  type ShopLocale,
  type SpecRow,
  proposalApplies,
} from './types'

/**
 * EVERY WRITE OF `product_copies`. Each one locks the product row first, so that the writes and the publish of one product (publish.ts) happen one after the other: a version check cannot pass
 * twice, and the translations are marked stale against the English text that is really stored.
 *
 * A TRANSLATION IS `stale` WHEN THE ENGLISH TEXT IT WAS MADE FROM (`sourceHash`) IS NOT THE CURRENT ONE, and only then. Whoever saves a translation says which English text it was made from (null: there
 * was no English copy), so that text worked out from English that has changed meanwhile is marked, not taken as current. The hash is replaced only when a translatable field of the translation changes.
 * A change of the English copy marks, and unmarks, the translations by the same comparison and leaves their versions alone: somebody who has one open can still save it.
 */

const UNSTORABLE = /[\u0000\p{Cs}]/u
/** Control characters and those that turn the direction of the text around: a one-line value holds none. */
const HIDDEN = /[\p{Cc}\p{Cs}\u202a-\u202e\u2066-\u2069]/u
/** One line: line breaks and runs of white space become one space (a no-break space stays as it is). */
const line = (max: number) =>
  z
    .string()
    .max(max)
    .transform((value) => value.replace(/[^\S\u00a0]+/g, ' ').trim())
    .refine((value) => !HIDDEN.test(value), 'holds a control or text direction character')
const optionalLine = (max: number) => line(max).nullable().transform((value) => value || null)

export const oneLineOfAtMost = line

/** Markup with neither text nor a picture says nothing: stored as no description. */
function contentOrNull(markup: string): string | null {
  if (markup.includes('<img ')) return markup
  return markup.replace(/<[^>]*>|&nbsp;|[\s\u200b-\u200d\u2060\ufeff]/g, '') ? markup : null
}
const html = z
  .string()
  .max(1_000_000)
  .refine((value) => !UNSTORABLE.test(value), 'holds a character that cannot be stored')
  .nullable()
  .transform((value) => (value === null ? null : contentOrNull(sanitiseDescriptionHtml(value).trim())))

/** The same address rule as a picture in a description: https, or a path of this site. */
const canonical = optionalLine(2000).transform((value, context) => {
  if (value === null) return null
  const address = safePublicAddress(value)
  if (address) return address
  context.addIssue({ code: 'custom', message: 'give an https address or a path that starts with /' })
  return z.NEVER
})

export const copyFieldsSchema = z.strictObject({
  name: line(500).pipe(z.string().min(1)),
  slug: z.string().regex(/^[a-z0-9-]{1,200}$/, 'lower case a-z, 0-9 and hyphens, 1 to 200 characters'),
  shortDescription: html,
  description: html,
  specs: z.array(z.strictObject({ label: line(200).pipe(z.string().min(1)), value: line(2000) })).max(200),
  seo: z.strictObject({
    titleOverride: optionalLine(500),
    description: optionalLine(2000),
    shareImageMediaId: optionalLine(200),
    noindex: z.boolean(),
    canonicalOverride: canonical,
    focusKeyphrase: optionalLine(200),
  }),
})

const target = {
  productId: z.string().min(1),
  locale: z.enum(SHOP_LOCALES),
}
const versioned = { ...target, expectedVersion: z.number().int().min(0), userId: z.string().min(1) }
const hash = z.string().regex(/^[0-9a-f]{64}$/, 'the SHA-256 of the English text, in hex')
/** A translation names the English text it was made from, null where there was none. The English copy names nothing. */
const named = (value: { locale: ShopLocale; sourceHash?: string | null }) => value.locale === SOURCE_LOCALE || value.sourceHash !== undefined
const UNNAMED = { path: ['sourceHash'], message: 'say which English text this translation was made from (null if there was none)' }
const draftSchema = z.object({ ...versioned, fields: copyFieldsSchema, sourceHash: hash.nullable().optional() }).refine(named, UNNAMED)
const importSchema = z.object({
  ...target,
  fields: copyFieldsSchema,
  userId: z.string().min(1).optional(),
  sourceHash: hash.nullable().optional(),
  origin: z.enum(['imported', 'machine', 'person']).default('imported'),
  approve: z.boolean().default(false),
  originUnknown: z.boolean().default(false),
}).refine(named, UNNAMED)
const stateSchema = z.object({ ...versioned, to: z.enum(['IN_REVIEW', 'APPROVED', 'DRAFT']), sourceHash: hash.nullable().optional(), sourceHashMustBeCurrent: z.boolean().default(false) })

type Refusal = Extract<CopyResult<never>, { ok: false }>
const refuse = (code: Refusal['code'], message: string): Refusal => ({ ok: false, code, message })
const invalid = (error: z.ZodError): Refusal => refuse('invalid', error.issues.map((issue) => `${issue.path.join('.')}: ${issue.message}`).join('; '))

const EMPTY_FIELDS: CopyFields = {
  name: '', slug: '', shortDescription: null, description: null, specs: [],
  seo: { titleOverride: null, description: null, shareImageMediaId: null, noindex: false, canonicalOverride: null, focusKeyphrase: null },
}

export function fieldsOf(copy: ProductCopy): CopyFields {
  return {
    name: copy.name,
    slug: copy.slug,
    shortDescription: copy.shortDescription,
    description: copy.description,
    specs: copy.specs as SpecRow[],
    seo: { ...EMPTY_FIELDS.seo, ...(copy.seo as Partial<CopyFields['seo']>) },
  }
}

function viewOf(copy: ProductCopy, englishHash: string | null): ProductCopyView {
  return {
    ...fieldsOf(copy),
    productId: copy.productId,
    locale: copy.locale as ShopLocale,
    state: copy.state,
    origin: copy.origin as CopyOrigin,
    stale: copy.stale,
    sourceHash: copy.sourceHash,
    currentSourceHash: englishHash,
    lockedByPerson: copy.lockedByPerson,
    version: copy.version,
    findings: (copy.findings ?? []) as QaFinding[],
  }
}

/** The fields that differ, as groupOfField names them (`seo.<key>` for a search field). Nothing stored counts as every field empty. */
export function changedFields(before: CopyFields, after: CopyFields): string[] {
  const differs = (a: unknown, b: unknown) => canonicalJson(a) !== canonicalJson(b)
  return [
    ...COPY_FIELD_KEYS.filter((key) => key !== 'seo' && differs(before[key], after[key])),
    ...SEO_FIELD_KEYS.filter((key) => differs(before.seo[key], after.seo[key])).map((key) => `seo.${key}`),
  ]
}

/**
 * SHA-256 of what a translation is made from: the name, the two descriptions, the specifications and the search title and description. Not the slug, the share picture, noindex, the canonical
 * address or the focus keyphrase (reference only): a change to one of those leaves the translated text right.
 */
export function sourceHashOf(fields: CopyFields): string {
  const { name, shortDescription, description, specs, seo } = fields
  return sha256Hex(canonicalJson({ name, shortDescription, description, specs, seo: { titleOverride: seo.titleOverride, description: seo.description } }))
}

/** The hash of each text a translation is made from (the ones of sourceHashOf), by the name changedFields gives it. */
function sourcePartsOf(fields: CopyFields): Record<string, string> {
  const { name, shortDescription, description, specs, seo } = fields
  const parts = { name, shortDescription, description, specs, 'seo.titleOverride': seo.titleOverride, 'seo.description': seo.description }
  return Object.fromEntries(Object.entries(parts).map(([key, value]) => [key, sha256Hex(canonicalJson(value))]))
}

/** Which of those texts of the English copy differ from what a translation was made from; null where that was not recorded. */
export function changedSourceFields(recorded: unknown, english: CopyFields): string[] | null {
  if (recorded === null || typeof recorded !== 'object') return null
  return Object.entries(sourcePartsOf(english)).filter(([key, value]) => (recorded as Record<string, unknown>)[key] !== value).map(([key]) => key)
}

/**
 * The name a copy was moved to while two slugs were swapped, by an earlier import that committed it between two steps. Nothing writes it any more; a copy that still has one is listed by the
 * import and is not published.
 */
export const TEMPORARY_SLUG_PREFIX = 'moving-'
export const isTemporarySlug = (slug: string): boolean => /^moving-c[a-z0-9]{24}$/.test(slug)

/** Locks the product row until the transaction ends. False where there is no such product. NO KEY: rows that only refer to the product (order lines, stock movements) are not held up. */
export async function lockProductRow(tx: Prisma.TransactionClient, productId: string): Promise<boolean> {
  const rows = await tx.$queryRaw<{ id: string }[]>`SELECT id FROM "products" WHERE id = ${productId} FOR NO KEY UPDATE`
  return rows.length > 0
}

const NO_PRODUCT = refuse('not_found', 'There is no such product.')
const MOVED_ON = refuse('conflict', 'The copy has changed since it was opened. Nothing was saved.')

function copyOf(tx: Prisma.TransactionClient, productId: string, locale: ShopLocale) {
  return tx.productCopy.findUnique({ where: { productId_locale: { productId, locale } } })
}

/** The hash of the English copy as it is now, or null where there is none. */
async function englishHash(tx: Prisma.TransactionClient, productId: string): Promise<string | null> {
  const source = await copyOf(tx, productId, SOURCE_LOCALE)
  return source ? sourceHashOf(fieldsOf(source)) : null
}

/** Of a write of texts. `typed`: a person typed them. `machine`: a machine draft, which is stored in review with its findings and the English text that was sent. */
type Write = { fields: CopyFields; typed?: boolean; machine?: { sourceHash: string; sourceParts: Record<string, string>; findings: QaFinding[]; mediaTexts: ProposedMediaText[] } }
/**
 * Of a write that changes no text: the state to follow the shop with, the English text the translation was made from, and that its origin is now known. `release`: the state that goes was a
 * person's approval, which holds nothing (R287), so their mark goes with it.
 */
type Adjust = { adjust: { restate: CopyState | null; release: boolean; rehash: boolean; known: boolean } }

const storedList = <T extends object>(list: T[]) => (list.length > 0 ? (list as Prisma.InputJsonValue) : Prisma.DbNull)

/**
 * WRITES THE PROPOSED PICTURE TEXTS A PERSON APPROVED, in the approval's own transaction and under the product's lock: only those the copy proposes, as the approver had them (`given`), only
 * where the language still has none and the English text is the one they were made from, and only while the IMS masters translations. The answer names what was written; null where this
 * approval was not one of the proposals, which then stay on the copy.
 */
async function writeMediaTexts(tx: Prisma.TransactionClient, copy: ProductCopy, given: ApprovedMediaText[] | undefined): Promise<string[] | null> {
  if (given === undefined || (await mastersIn(tx)).translations !== 'ims') return null
  const written: string[] = []
  for (const proposal of (copy.mediaTexts ?? []) as ProposedMediaText[]) {
    const text = cleanAlt(given.find((each) => each.mediaId === proposal.mediaId && each.field === proposal.field)?.text)
    if (!text) continue
    const row = await tx.productMedia.findFirst({ where: { id: proposal.mediaId, productId: copy.productId, kind: proposal.field === 'alt' ? 'image' : 'download' }, select: { kind: true, alt: true, title: true } })
    if (!row || !proposalApplies(proposal, row, copy.locale as ShopLocale)) continue
    const texts = { ...(row[proposal.field] as Partial<Record<ShopLocale, string>>) }
    texts[copy.locale as ShopLocale] = text
    await tx.productMedia.update({ where: { id: proposal.mediaId }, data: { [proposal.field]: texts } })
    written.push(`${proposal.field}.${copy.locale}:${proposal.mediaId}`)
  }
  if (written.length > 0) await raiseMediaVersion(tx, copy.productId)
  return written
}

/** The findings of the picture texts the copy still proposes. */
function findingsOfProposals(copy: ProductCopy): QaFinding[] {
  const proposed = new Set(((copy.mediaTexts ?? []) as ProposedMediaText[]).map((each) => `${each.mediaId} ${each.field}`))
  return ((copy.findings ?? []) as QaFinding[]).filter((finding) => finding.mediaId && proposed.has(`${finding.mediaId} ${finding.field}`))
}

/** Marks the translations that were not made from this English text, and unmarks those that were. Their versions stay. */
async function markTranslations(tx: Prisma.TransactionClient, productId: string, current: string): Promise<void> {
  const translations = { productId, locale: { not: SOURCE_LOCALE } }
  await tx.productCopy.updateMany({ where: { ...translations, stale: false, OR: [{ sourceHash: null }, { sourceHash: { not: current } }] }, data: { stale: true } })
  await tx.productCopy.updateMany({ where: { ...translations, stale: true, sourceHash: current }, data: { stale: false } })
}

/** The refusal where a share picture is named that is not a picture of the product (any more). Judged under the product's lock. */
export async function shareImageRefusal(tx: Prisma.TransactionClient, productId: string, share: string | null): Promise<Refusal | null> {
  if (!share || (await tx.productMedia.count({ where: { id: share, productId, kind: 'image' } })) > 0) return null
  return refuse('invalid', 'seo.shareImageMediaId: there is no picture of this product with that id.')
}

const setByPerson = (copy: Pick<ProductCopy, 'state' | 'updatedById'>) => copy.state !== 'APPROVED' && copy.updatedById !== null

async function writeCopy(args: {
  productId: string
  locale: ShopLocale
  fields: CopyFields
  userId: string | null
  origin: CopyOrigin
  /** The English text a translation was made from. Not used for the English copy. */
  sourceHash: string | null | undefined
  /** Only the import gives it: stored as approved (with no approver) or as a draft. A state a person has set stays. */
  approve?: boolean
  /** Of an import: the shop could not say where the translation comes from. */
  originUnknown?: boolean
  /** Judged under the lock. `unchanged` keeps the stored copy as it is; `rehash` only records the English text a translation was made from. */
  judge: (current: ProductCopy | null, english: string | null, masters: ProductMasterMap, tx: Prisma.TransactionClient) => Refusal | 'unchanged' | Adjust | Write | Promise<Refusal | 'unchanged' | Adjust | Write>
  /** Told when a row was written. */
  written?: () => void
  /** Told when the write took back an approval a person had given (R289). */
  released?: () => void
  /** Written as part of this transaction, which the caller commits or rolls back. A violation of the unique slug is then thrown to the caller. */
  tx?: Prisma.TransactionClient
}): Promise<CopyResult<ProductCopyView>> {
  const { productId, locale, userId, origin } = args
  const translation = locale !== SOURCE_LOCALE
  const slugTaken = (slug: string) => refuse('slug_taken', `Another product already uses the slug ${slug} in this language.`)
  let slug = args.fields.slug
  const work = async (tx: Prisma.TransactionClient): Promise<CopyResult<ProductCopyView>> => {
    if (!(await lockProductRow(tx, productId))) return NO_PRODUCT
    const current = await copyOf(tx, productId, locale)
    const before = await englishHash(tx, productId)
    // Read after the product's lock, the order every writer takes them in.
    const verdict = await args.judge(current, before, await mastersIn(tx), tx)
    if (verdict === 'unchanged') return { ok: true, value: viewOf(current!, before) }
    if ('ok' in verdict) return verdict
    if ('adjust' in verdict) {
      const { restate, release, rehash, known } = verdict.adjust
      const adjusted = await tx.productCopy.update({
        where: { id: current!.id },
        data: {
          version: { increment: 1 },
          ...(restate && { state: restate, approvedById: null, approvedAt: restate === 'APPROVED' ? new Date() : null }),
          ...(release && { updatedById: null }),
          ...(rehash && { sourceHash: args.sourceHash, sourceParts: Prisma.DbNull, stale: args.sourceHash !== before }),
          // The shop can now say where the translation comes from.
          ...(known && { originUnknown: false, origin, lockedByPerson: origin === 'person' }),
        },
      })
      args.written?.()
      if (release && current!.state === 'APPROVED' && restate !== 'APPROVED') args.released?.()
      return { ok: true, value: viewOf(adjusted, before) }
    }
    const { fields, machine } = verdict
    slug = fields.slug
    const noPicture = await shareImageRefusal(tx, productId, fields.seo.shareImageMediaId)
    if (noPicture) return noPicture
    const holder = await tx.productCopy.findUnique({ where: { locale_slug: { locale, slug } }, select: { productId: true } })
    if (holder && holder.productId !== productId) return slugTaken(slug)

    const english = translation ? await englishHash(tx, productId) : sourceHashOf(fields)
    const worked = !current || sourceHashOf(fieldsOf(current)) !== sourceHashOf(fields)
    // A machine draft was made from the text that was sent, also where it came out as it was.
    const sourceHash = !translation ? null : machine ? machine.sourceHash : worked ? (args.sourceHash ?? null) : current.sourceHash
    // What a person set back to draft (or sent to review) stays so, whatever the shop says.
    const state = (machine ? 'IN_REVIEW' : args.approve !== undefined && current && setByPerson(current) ? current.state : args.approve ? 'APPROVED' : 'DRAFT') as CopyState
    const data = {
      ...fields,
      state,
      origin,
      lockedByPerson: origin === 'person',
      editedHere: verdict.typed === true,
      stale: translation && sourceHash !== english,
      sourceHash,
      // What was recorded of another English text says nothing about this one.
      ...(current && sourceHash !== current.sourceHash ? { sourceParts: Prisma.DbNull } : {}),
      // A draft made from English that moved during the call keeps the parts of what was sent, so that the next draft redoes only what differs.
      ...(machine ? { sourceParts: machine.sourceHash === english ? Prisma.DbNull : machine.sourceParts } : {}),
      // Findings are of one text: a later write that changes it empties them, a change of state does not. Those of a picture text live exactly as long as its proposal on the copy.
      ...(machine ? { findings: storedList(machine.findings), mediaTexts: storedList(machine.mediaTexts) } : worked && current?.findings ? { findings: storedList(findingsOfProposals(current)) } : {}),
      originUnknown: args.originUnknown ?? false,
      // A text written anew is no longer the one that was sent back.
      ...(worked || machine ? { sentBackSourceHash: null } : {}),
      approvedById: null,
      approvedAt: state === 'APPROVED' ? new Date() : null,
      // An import keeps the mark that a person has had the copy in hand, but not where it takes their approval away (R287): that would read as a state the person set.
      updatedById: userId ?? (args.approve !== undefined && !(current?.state === 'APPROVED' && state !== 'APPROVED') ? (current?.updatedById ?? null) : null),
    }
    const saved = current
      ? await tx.productCopy.update({ where: { id: current.id }, data: { ...data, version: { increment: 1 } } })
      : await tx.productCopy.create({ data: { ...data, productId, locale } })
    if (!translation) {
      // The English text moves on: the translations made from the one that goes keep a note of its parts, so that the editor can say which fields moved.
      const previous = current ? fieldsOf(current) : null
      if (previous && sourceHashOf(previous) !== english) {
        await tx.productCopy.updateMany({ where: { productId, locale: { not: SOURCE_LOCALE }, sourceHash: sourceHashOf(previous) }, data: { sourceParts: sourcePartsOf(previous) } })
      }
      await markTranslations(tx, productId, english!)
    }
    args.written?.()
    // Of an import: the approval that goes with the text was a person's (their mark was on the copy).
    if (args.approve !== undefined && current?.state === 'APPROVED' && state !== 'APPROVED' && current.updatedById !== null) args.released?.()
    return { ok: true, value: viewOf(saved, english) }
  }
  if (args.tx) return work(args.tx)
  try {
    return await db.$transaction(work)
  } catch (error) {
    // Another product took the slug between the check and the write: the two hold different product locks.
    if (isUniqueConstraintViolation(error) && (await db.productCopy.count({ where: { locale, slug, productId: { not: productId } } })) > 0) return slugTaken(slug)
    throw error
  }
}

/**
 * A person's edit. `expectedVersion` is the version that was edited, 0 where there was no copy yet. A change to a field whose group WooCommerce still masters is refused.
 * `sourceHash`, required for every language but English: the `currentSourceHash` of the view that was worked from.
 */
export async function saveCopyDraft(args: {
  productId: string; locale: ShopLocale; fields: CopyFields; expectedVersion: number; userId: string; sourceHash?: string | null; report?: (changed: string[]) => void
  /** As `writeCopy`'s: the caller's transaction. */
  tx?: Prisma.TransactionClient
}): Promise<CopyResult<ProductCopyView>> {
  const parsed = draftSchema.safeParse(args)
  if (!parsed.success) return invalid(parsed.error)
  const { productId, locale, fields, expectedVersion, userId, sourceHash } = parsed.data
  return writeCopy({
    productId,
    locale,
    fields,
    userId,
    origin: 'person',
    sourceHash,
    tx: args.tx,
    // The masters are the ones the write reads, inside its transaction: nothing here asks the pool for a second connection while one is open.
    judge: (current, _english, masters) => {
      if ((current?.version ?? 0) !== expectedVersion) return MOVED_ON
      const changed = changedFields(current ? fieldsOf(current) : EMPTY_FIELDS, fields)
      const held = changed.filter((field) => masters[groupOfField(field, locale)!] === 'woo')
      if (held.length > 0) return refuse('not_master', heldByWoo(held, locale, masters, current !== null))
      // A person's save that changes no text writes nothing: state, version and marks stay. (The English basis of a translation only moves with its text.)
      if (current && changed.length === 0) return 'unchanged'
      args.report?.(changed)
      return { fields, typed: true }
    },
  })
}

/**
 * WHETHER A PERSON HOLDS A TRANSLATION, so that no machine draft replaces it: it is locked, typed or edited in the IMS, not the machine's own (imported, a person's, or of unknown origin),
 * or a person has set it to review or draft. An approval alone holds nothing (R287): the draft that follows a change of the English text waits in review while the published page keeps the
 * approved text. A copy a person sent back to draft is free again only once the English text differs from the one of the moment it was sent back; one sent back before that was recorded
 * stays held.
 */
export function heldByPerson(copy: Pick<ProductCopy, 'lockedByPerson' | 'editedHere' | 'origin' | 'originUnknown' | 'state' | 'updatedById' | 'sentBackSourceHash'>, english: string | null, asked = false): boolean {
  if (copy.lockedByPerson || copy.editedHere || copy.originUnknown || copy.origin !== 'machine') return true
  // `asked`: a person asks for a new draft of this copy, which lifts the hold of their own having set it to review or back to draft.
  if (asked) return false
  return setByPerson(copy) && !(copy.state === 'DRAFT' && copy.sentBackSourceHash !== null && english !== null && copy.sentBackSourceHash !== english)
}

/** The texts a machine translates; everything else of a translation is carried over. */
export type MachineText = { name: string; shortDescription: string | null; description: string | null; specs: SpecRow[]; titleOverride: string | null; seoDescription: string | null }
export type MachineDraftRefusal = { ok: false; code: 'switch_off' | 'locked' | 'conflict' | 'not_found' | 'not_master' | 'not_approved' | 'invalid'; message: string }

/** The first of `base`, `base-2`, ... that no other product has in this language, from `from` on. */
async function freeSlug(productId: string, locale: ShopLocale, base: string, from: number): Promise<{ slug: string; number: number }> {
  for (let number = from; ; number++) {
    const slug = number === 1 ? base : `${base}-${number}`
    if ((await db.productCopy.count({ where: { locale, slug, productId: { not: productId } } })) === 0) return { slug, number }
  }
}

/**
 * THE MACHINE'S WAY IN (translate/draft.ts), and nobody else's: one write, IN_REVIEW, origin `machine`, no user (R322). Judged under the product's lock: the switches, that the IMS masters
 * translations, that no person holds the copy and that it is still the version the translation was made over. `sent`: the English copy that was sent; where English has moved on since, the
 * draft is saved and marked out of date. A new copy gets its slug from the translated name and takes noindex and the share picture from English; an existing one keeps slug, noindex, canonical
 * address, share picture and keyphrase.
 */
export async function saveMachineDraft(args: {
  productId: string; locale: TargetLocale; text: MachineText; sent: CopyFields; expectedVersion: number; findings: QaFinding[]
  /** Saved only while the English copy is still approved. */
  approvedOnly?: boolean
  /** The proposed picture texts and download titles, kept on the copy. */
  mediaTexts?: ProposedMediaText[]
  /** A person asked for this draft (heldByPerson). */
  asked?: boolean
}): Promise<{ ok: true; value: ProductCopyView } | MachineDraftRefusal> {
  const { productId, locale, text, sent, expectedVersion } = args
  const { titleOverride, seoDescription, ...texts } = text
  const sourceHash = sourceHashOf(sent)
  // Short enough that a number still fits behind it.
  const base = slugFrom(texts.name).slice(0, 190).replace(/-+$/, '') || slugFrom(sent.slug).slice(0, 190) || 'product'
  let free = await freeSlug(productId, locale, base, 1)
  for (let attempt = 0; ; attempt++) {
    let refusal: MachineDraftRefusal | null = null
    const deny = (code: MachineDraftRefusal['code'], message: string) => {
      refusal = { ok: false, code, message }
      return refuse('conflict', message)
    }
    const result = await writeCopy({
      productId,
      locale,
      fields: { ...texts, slug: free.slug, seo: { ...EMPTY_FIELDS.seo } },
      userId: null,
      origin: 'machine',
      sourceHash,
      judge: async (current, english, masters, tx) => {
        if (!(await translationSwitchesOn(tx))) return deny('switch_off', 'Machine translation is switched off.')
        if (masters.translations !== 'ims') return deny('not_master', 'WooCommerce is still the master of translations.')
        if (args.approvedOnly && (await copyOf(tx, productId, SOURCE_LOCALE))?.state !== 'APPROVED') return deny('not_approved', 'The English copy is no longer approved.')
        if (current && heldByPerson(current, english, args.asked)) return deny('locked', 'A person holds this copy, so no machine draft replaces it.')
        if ((current?.version ?? 0) !== expectedVersion) return deny('conflict', 'The copy has changed since the translation was started. Nothing was saved.')
        const kept = current ? fieldsOf(current) : null
        const seo = kept ? kept.seo : { ...EMPTY_FIELDS.seo, noindex: sent.seo.noindex, shareImageMediaId: sent.seo.shareImageMediaId }
        // A share picture that has gone since is left out: the copy could not be saved with it.
        const share = (await shareImageRefusal(tx, productId, seo.shareImageMediaId)) ? null : seo.shareImageMediaId
        const fields = copyFieldsSchema.safeParse({ ...texts, slug: kept?.slug ?? free.slug, seo: { ...seo, shareImageMediaId: share, titleOverride, description: seoDescription } })
        if (!fields.success) return deny('invalid', invalid(fields.error).message)
        return { fields: fields.data, machine: { sourceHash, sourceParts: sourcePartsOf(sent), findings: args.findings, mediaTexts: args.mediaTexts ?? [] } }
      },
    })
    if (result.ok) return result
    if (refusal) return refusal
    if (result.code === 'not_found') return { ok: false, code: 'not_found', message: result.message }
    if (result.code !== 'slug_taken' || attempt >= 4) return { ok: false, code: 'conflict', message: result.message }
    // Another product took the address between the look and the write.
    free = await freeSlug(productId, locale, base, free.number + 1)
  }
}

/** Which fields are refused because WooCommerce masters their groups, naming the groups. */
function heldByWoo(held: string[], locale: ShopLocale, masters: ProductMasterMap, exists: boolean): string {
  const groups = [...new Set(held.map((field) => groupOfField(field, locale)!))]
  const text = `Not saved: WooCommerce is still the master of ${held.join(', ')} (group ${groups.join(', ')}).`
  // The English address and search fields are their own group: the text can be the IMS's while they are not (and a copy cannot be without an address).
  if (locale !== SOURCE_LOCALE || masters.content !== 'ims' || !groups.includes('seo')) return text
  return `${text} The IMS is the master of content but not of seo, so the address (slug) and the search fields are read only.${exists ? '' : ' A copy needs an address, so there can be no new one until the IMS masters seo too.'}`
}

/** `fields` with the named ones (as changedFields names them) as `stored` has them. */
function keeping(fields: CopyFields, stored: CopyFields, names: readonly string[]): CopyFields {
  const result: CopyFields = { ...fields, seo: { ...fields.seo } }
  for (const name of names) {
    if (name.startsWith('seo.')) Object.assign(result.seo, { [name.slice(4)]: stored.seo[name.slice(4) as keyof CopyFields['seo']] })
    else Object.assign(result, { [name]: stored[name as keyof CopyFields] })
  }
  return result
}

/** The fields as they would be stored (sanitised, lines joined), or null where they are refused. */
export function storedForm(fields: CopyFields): CopyFields | null {
  const parsed = copyFieldsSchema.safeParse(fields)
  return parsed.success ? parsed.data : null
}

/**
 * THE IMPORT'S WAY IN, and nobody else's: no screen or action calls it. It writes what WooCommerce masters: a field whose group the IMS masters keeps its value and is named in
 * `keptFields`. Where the IMS masters the text of the language (`content`, or `translations`) no copy is created; a new copy takes no search fields while the IMS masters `seo` (it takes the slug,
 * which a copy cannot be without). It never replaces a copy a person has typed text of in the IMS (`editedHere`); a translation edited in the shop follows the shop. Run again with the same input it writes nothing (`written` false).
 *
 * `origin`: `machine` for a translation that still is what the machine wrote, `person` for one somebody has edited (it is then locked), else `imported`. `approve`: stored as approved, or with false as a draft;
 * a copy that is not typed here and that no person set to draft or review follows it also where its text is unchanged. `sourceHash`:
 * the English text a translation was made from, null where that is not the present one (the copy is then stale).
 */
export async function saveImportedCopy(args: {
  productId: string; locale: ShopLocale; fields: CopyFields; userId?: string; sourceHash?: string | null; origin?: 'imported' | 'machine' | 'person'; approve?: boolean; originUnknown?: boolean
}, within?: Prisma.TransactionClient): Promise<CopyResult<ProductCopyView & { keptFields: string[]; written: boolean; approvalSetBack: boolean }>> {
  const parsed = importSchema.safeParse(args)
  if (!parsed.success) return invalid(parsed.error)
  const { productId, locale, fields, userId, sourceHash, origin, approve, originUnknown } = parsed.data
  let keptFields: string[] = []
  let written = false
  let approvalSetBack = false
  const result = await writeCopy({
    productId,
    locale,
    fields,
    userId: userId ?? null,
    origin,
    sourceHash,
    approve,
    originUnknown,
    written: () => { written = true },
    released: () => { approvalSetBack = true },
    tx: within,
    judge: (current, english, masters) => {
      written = false
      const imsHeld = (field: string) => masters[groupOfField(field, locale)!] === 'ims'
      const language = locale === SOURCE_LOCALE ? 'content' : 'translations'
      if (!current) {
        if (imsHeld('name')) return refuse('not_master', `Not imported: the IMS is the master of ${language}.`)
        keptFields = changedFields(EMPTY_FIELDS, fields).filter((field) => field !== 'slug' && imsHeld(field))
        return { fields: keeping(fields, EMPTY_FIELDS, keptFields) }
      }
      const stored = fieldsOf(current)
      keptFields = changedFields(stored, fields).filter(imsHeld)
      const next = keeping(fields, stored, keptFields)
      if (changedFields(stored, next).length === 0) {
        // The same text, now known to be made from the present English: the mark goes. No text changes, so a lock does not stand in the way.
        // Not where the IMS masters translations: such a copy is kept whole, the mark with it.
        const rehash = Boolean(locale !== SOURCE_LOCALE && masters.translations === 'woo' && sourceHash && sourceHash === english && current.sourceHash !== sourceHash)
        const target: CopyState = approve ? 'APPROVED' : 'DRAFT'
        // A state a person set to draft or review stays. An approval holds nothing where no text was typed here (R287).
        const approvalOnly = current.state === 'APPROVED' && !current.editedHere
        const restate = args.approve !== undefined && (current.updatedById === null || approvalOnly) && current.state !== target && masters[language] === 'woo' ? target : null
        const known = current.originUnknown && args.originUnknown === false && !current.editedHere && masters[language] === 'woo'
        return restate || rehash || known ? { adjust: { restate, release: restate !== null && current.updatedById !== null, rehash, known } } : 'unchanged'
      }
      if (current.editedHere) return refuse('conflict', 'A person has edited this copy in the IMS, so the import does not replace it.')
      return { fields: next }
    },
  })
  return result.ok ? { ok: true, value: { ...result.value, keptFields, written, approvalSetBack } } : result
}

/**
 * GIVES A COPY BACK TO THE IMPORT, while WooCommerce masters its text: the lock and the marks that a person in the IMS has had it in hand go, so that the next run writes the shop's text and
 * follows the shop's status again, and goes on doing so. A copy with no lock and no mark is left as it is.
 */
export async function unlockCopy(args: { productId: string; locale: ShopLocale; expectedVersion: number; userId: string }): Promise<CopyResult<ProductCopyView & { changed: boolean }>> {
  const parsed = z.object(versioned).safeParse(args)
  if (!parsed.success) return invalid(parsed.error)
  const { productId, locale, expectedVersion } = parsed.data
  return db.$transaction(async (tx): Promise<CopyResult<ProductCopyView & { changed: boolean }>> => {
    if (!(await lockProductRow(tx, productId))) return NO_PRODUCT
    const current = await copyOf(tx, productId, locale)
    if (!current) return refuse('not_found', 'There is no copy in this language yet.')
    const group = locale === SOURCE_LOCALE ? 'content' : 'translations'
    if ((await mastersIn(tx))[group] !== 'woo') return refuse('not_master', `Not unlocked: the IMS is the master of ${group}, so the import does not write this copy.`)
    const english = await englishHash(tx, productId)
    if (!current.lockedByPerson && current.updatedById === null && !current.editedHere) return { ok: true, value: { ...viewOf(current, english), changed: false } }
    if (current.version !== expectedVersion) return MOVED_ON
    const saved = await tx.productCopy.update({ where: { id: current.id }, data: { lockedByPerson: false, updatedById: null, originUnknown: false, editedHere: false, version: { increment: 1 } } })
    return { ok: true, value: { ...viewOf(saved, english), changed: true } }
  })
}

/**
 * `sourceHash`: the English text the approver had in front of them, recorded as what the translation is made from. Without it, or for the English copy, the stale mark stays as it is.
 */
export async function setCopyState(args: {
  productId: string; locale: ShopLocale; to: 'IN_REVIEW' | 'APPROVED' | 'DRAFT'; expectedVersion: number; userId: string; sourceHash?: string | null
  /** Of an approval of a translation: refused unless `sourceHash` is the English copy as it is now (null: there is none). */
  sourceHashMustBeCurrent?: boolean
  /** Of an approval on a screen that showed the proposed picture texts: they as they were there. Without it none is written. */
  mediaTexts?: ApprovedMediaText[]
  /** Told what of them was written. */
  wroteMediaTexts?: (written: string[]) => void
  /**
   * Of a person's approval of a translation while the translations screen is on: refused (`findings_open`) where the checks of a machine draft left findings, unless the approver accepts
   * them (`acceptFindings`), having them in front of them for the version named (R328). The findings of picture texts never hold back a text that is not the machine's.
   */
  guardFindings?: boolean
  acceptFindings?: boolean
  /** Written as part of this transaction, which the caller commits or rolls back. */
  tx?: Prisma.TransactionClient
}): Promise<CopyResult<ProductCopyView>> {
  const parsed = stateSchema.safeParse(args)
  if (!parsed.success) return invalid(parsed.error)
  const { productId, locale, to, expectedVersion, userId, sourceHash, sourceHashMustBeCurrent } = parsed.data
  const work = async (tx: Prisma.TransactionClient): Promise<CopyResult<ProductCopyView>> => {
    if (!(await lockProductRow(tx, productId))) return NO_PRODUCT
    const current = await copyOf(tx, productId, locale)
    if (!current) return refuse('not_found', 'There is no copy in this language yet.')
    if (current.version !== expectedVersion) return MOVED_ON
    const approving = to === 'APPROVED'
    const english = await englishHash(tx, productId)
    if (sourceHashMustBeCurrent && approving && locale !== SOURCE_LOCALE && (sourceHash ?? null) !== english) {
      return refuse('conflict', 'The English text has changed since it was shown for this approval. Nothing was saved.')
    }
    const seen = approving && locale !== SOURCE_LOCALE && sourceHash !== undefined && sourceHash !== current.sourceHash ? sourceHash : null
    if (current.state === to && seen === null) return { ok: true, value: viewOf(current, english) }
    const open = ((current.findings ?? []) as QaFinding[]).filter((finding) => !finding.mediaId || current.origin === 'machine').length
    if (approving && args.guardFindings && !args.acceptFindings && locale !== SOURCE_LOCALE && open > 0 && (await translationSwitchesOn(tx))) {
      return refuse('findings_open', 'Not approved: the checks of this machine draft left open findings. The Translations screen shows them and approves with them accepted.')
    }
    const noPicture = approving ? await shareImageRefusal(tx, productId, fieldsOf(current).seo.shareImageMediaId) : null
    if (noPicture) return noPicture
    const written = approving && locale !== SOURCE_LOCALE ? await writeMediaTexts(tx, current, args.mediaTexts) : null
    if (written) args.wroteMediaTexts?.(written)
    const saved = await tx.productCopy.update({
      where: { id: current.id },
      data: {
        // The proposals are used up, and their findings with them.
        ...(written ? { mediaTexts: Prisma.DbNull, findings: storedList(((current.findings ?? []) as QaFinding[]).filter((finding) => !finding.mediaId)) } : {}),
        state: to,
        approvedById: approving ? userId : null,
        approvedAt: approving ? new Date() : null,
        updatedById: userId,
        version: { increment: 1 },
        ...(to === 'DRAFT' && locale !== SOURCE_LOCALE ? { sentBackSourceHash: english } : {}),
        ...(seen === null ? {} : { sourceHash: seen, sourceParts: Prisma.DbNull, stale: seen !== english }),
      },
    })
    return { ok: true, value: viewOf(saved, english) }
  }
  return args.tx ? work(args.tx) : db.$transaction(work)
}

/**
 * A PERSON SAYS A TRANSLATION IS RIGHT FOR THE ENGLISH TEXT AS IT IS NOW (R296): the one way the out-of-date mark goes without a changed text or an approval. `sourceHash`: the English text
 * they had in front of them; refused where it has changed since. A translation that is not marked is left as it is. State, origin and text stay.
 */
export async function markTranslationChecked(args: { productId: string; locale: ShopLocale; expectedVersion: number; userId: string; sourceHash: string | null }): Promise<CopyResult<ProductCopyView>> {
  const parsed = z.object({ ...versioned, sourceHash: hash.nullable() }).safeParse(args)
  if (!parsed.success) return invalid(parsed.error)
  const { productId, locale, expectedVersion, sourceHash } = parsed.data
  if (locale === SOURCE_LOCALE) return refuse('invalid', 'The English copy is not a translation.')
  return db.$transaction(async (tx): Promise<CopyResult<ProductCopyView>> => {
    if (!(await lockProductRow(tx, productId))) return NO_PRODUCT
    const current = await copyOf(tx, productId, locale)
    if (!current) return refuse('not_found', 'There is no copy in this language yet.')
    if (current.version !== expectedVersion) return MOVED_ON
    const english = await englishHash(tx, productId)
    if (english === null || sourceHash !== english) return refuse('conflict', 'The English text has changed since it was shown. Nothing was saved.')
    if (!current.stale) return { ok: true, value: viewOf(current, english) }
    const saved = await tx.productCopy.update({ where: { id: current.id }, data: { sourceHash: english, sourceParts: Prisma.DbNull, stale: false, version: { increment: 1 } } })
    return { ok: true, value: viewOf(saved, english) }
  })
}
