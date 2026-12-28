import { z } from 'zod'

import type { Prisma, ProductCopy } from '@/app/generated/prisma/client'
import { db } from '@/lib/db'
import { isUniqueConstraintViolation } from '@/lib/db/prisma-unique-violation'
import { canonicalJson, sha256Hex } from '@/lib/first-load/snapshot'
import { groupOfField } from '../groups'
import { getProductMasterMap } from '../settings'
import { sanitiseDescriptionHtml } from './sanitise'
import {
  COPY_FIELD_KEYS,
  SEO_FIELD_KEYS,
  SHOP_LOCALES,
  SOURCE_LOCALE,
  type CopyFields,
  type CopyOrigin,
  type CopyResult,
  type CopyState,
  type ProductCopyView,
  type ShopLocale,
  type SpecRow,
} from './types'

/**
 * EVERY WRITE OF `product_copies`. Each one locks the product row first, so that the writes and the publish of one product (publish.ts) happen one after the other: a version check cannot pass
 * twice, and the translations are marked stale against the English text that is really stored.
 *
 * A translation remembers the English text it was made from (`sourceHash`). Saving or approving it records the English text of that moment and clears `stale`; a change of the English
 * translatable fields sets `stale` and adds 1 to the translation's version, so that somebody (or a draft job) who read it before the change cannot mark it up to date without seeing it.
 */

const UNSTORABLE = /[\u0000\p{Cs}]/u
const line = (max: number) => z.string().max(max).refine((value) => !UNSTORABLE.test(value), 'holds a character that cannot be stored').transform((value) => value.trim())
const optionalLine = (max: number) => line(max).nullable().transform((value) => value || null)
const html = z.string().max(1_000_000).nullable().transform((value) => (value === null ? null : sanitiseDescriptionHtml(value).trim() || null))

const copyFieldsSchema = z.strictObject({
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
    canonicalOverride: optionalLine(2000),
    focusKeyphrase: optionalLine(200),
  }),
})

const target = {
  productId: z.string().min(1),
  locale: z.enum(SHOP_LOCALES),
}
const versioned = { ...target, expectedVersion: z.number().int().min(0), userId: z.string().min(1) }
const draftSchema = z.object({ ...versioned, fields: copyFieldsSchema, origin: z.enum(['person', 'machine']).default('person') })
const importSchema = z.object({ ...target, fields: copyFieldsSchema, userId: z.string().min(1).optional() })
const stateSchema = z.object({ ...versioned, to: z.enum(['IN_REVIEW', 'APPROVED', 'DRAFT']) })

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

function viewOf(copy: ProductCopy): ProductCopyView {
  return {
    ...fieldsOf(copy),
    productId: copy.productId,
    locale: copy.locale as ShopLocale,
    state: copy.state,
    origin: copy.origin as CopyOrigin,
    stale: copy.stale,
    lockedByPerson: copy.lockedByPerson,
    version: copy.version,
  }
}

/** The fields that differ, as groupOfField names them (`seo.<key>` for a search field). Nothing stored counts as every field empty. */
function changedFields(before: CopyFields, after: CopyFields): string[] {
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

/** Locks the product row until the transaction ends. False where there is no such product. */
export async function lockProductRow(tx: Prisma.TransactionClient, productId: string): Promise<boolean> {
  const rows = await tx.$queryRaw<{ id: string }[]>`SELECT id FROM "products" WHERE id = ${productId} FOR UPDATE`
  return rows.length > 0
}

const NO_PRODUCT = refuse('not_found', 'There is no such product.')
const MOVED_ON = refuse('conflict', 'The copy has changed since it was opened. Nothing was saved.')

function copyOf(tx: Prisma.TransactionClient, productId: string, locale: ShopLocale) {
  return tx.productCopy.findUnique({ where: { productId_locale: { productId, locale } } })
}

/** The hash a translation records: of the English copy as it is now. The English copy itself records none. */
async function currentSourceHash(tx: Prisma.TransactionClient, productId: string, locale: ShopLocale): Promise<string | null> {
  if (locale === SOURCE_LOCALE) return null
  const source = await copyOf(tx, productId, SOURCE_LOCALE)
  return source ? sourceHashOf(fieldsOf(source)) : null
}

async function writeCopy(args: {
  productId: string
  locale: ShopLocale
  fields: CopyFields
  userId: string | null
  origin: CopyOrigin
  /** Judged under the lock. `unchanged` keeps the stored copy as it is. */
  judge: (current: ProductCopy | null, changed: string[]) => Refusal | 'unchanged' | null
}): Promise<CopyResult<ProductCopyView>> {
  const { productId, locale, fields, userId, origin } = args
  const slugTaken = refuse('slug_taken', `Another product already uses the slug ${fields.slug} in this language.`)
  try {
    return await db.$transaction(async (tx): Promise<CopyResult<ProductCopyView>> => {
      if (!(await lockProductRow(tx, productId))) return NO_PRODUCT
      const current = await copyOf(tx, productId, locale)
      const verdict = args.judge(current, changedFields(current ? fieldsOf(current) : EMPTY_FIELDS, fields))
      if (verdict === 'unchanged') return { ok: true, value: viewOf(current!) }
      if (verdict) return verdict
      const holder = await tx.productCopy.findUnique({ where: { locale_slug: { locale, slug: fields.slug } }, select: { productId: true } })
      if (holder && holder.productId !== productId) return slugTaken

      const data = {
        ...fields,
        state: 'DRAFT' as CopyState,
        origin,
        lockedByPerson: origin === 'person',
        stale: false,
        sourceHash: await currentSourceHash(tx, productId, locale),
        approvedById: null,
        approvedAt: null,
        updatedById: userId,
      }
      const saved = current
        ? await tx.productCopy.update({ where: { id: current.id }, data: { ...data, version: { increment: 1 } } })
        : await tx.productCopy.create({ data: { ...data, productId, locale } })
      if (locale === SOURCE_LOCALE && current && sourceHashOf(fieldsOf(current)) !== sourceHashOf(fields)) {
        await tx.productCopy.updateMany({ where: { productId, locale: { not: SOURCE_LOCALE } }, data: { stale: true, version: { increment: 1 } } })
      }
      return { ok: true, value: viewOf(saved) }
    })
  } catch (error) {
    // Another product took the slug between the check and the write: the two hold different product locks.
    if (isUniqueConstraintViolation(error) && (await db.productCopy.count({ where: { locale, slug: fields.slug, productId: { not: productId } } })) > 0) return slugTaken
    throw error
  }
}

/**
 * A person's or a machine's edit. `expectedVersion` is the version that was edited, 0 where there was no copy yet. A change to a field whose group WooCommerce still masters is refused.
 */
export async function saveCopyDraft(args: { productId: string; locale: ShopLocale; fields: CopyFields; expectedVersion: number; userId: string; origin?: 'person' | 'machine' }): Promise<CopyResult<ProductCopyView>> {
  const parsed = draftSchema.safeParse(args)
  if (!parsed.success) return invalid(parsed.error)
  const { productId, locale, fields, expectedVersion, userId, origin } = parsed.data
  const masters = await getProductMasterMap()
  return writeCopy({
    productId,
    locale,
    fields,
    userId,
    origin,
    judge: (current, changed) => {
      if (origin === 'machine' && current?.lockedByPerson) return refuse('conflict', 'A person has edited this copy, so a machine draft does not replace it.')
      if ((current?.version ?? 0) !== expectedVersion) return MOVED_ON
      const held = changed.filter((field) => masters[groupOfField(field, locale)!] === 'woo')
      return held.length > 0 ? refuse('not_master', `Not saved: WooCommerce is still the master of ${held.join(', ')}.`) : null
    },
  })
}

/**
 * THE IMPORT'S WAY IN, and nobody else's: no screen or action calls it. It writes what the shop holds, whoever masters the group, but never over a copy a person has edited. Run again with the
 * same input it writes nothing.
 */
export async function saveImportedCopy(args: { productId: string; locale: ShopLocale; fields: CopyFields; userId?: string }): Promise<CopyResult<ProductCopyView>> {
  const parsed = importSchema.safeParse(args)
  if (!parsed.success) return invalid(parsed.error)
  const { productId, locale, fields, userId } = parsed.data
  return writeCopy({
    productId,
    locale,
    fields,
    userId: userId ?? null,
    origin: 'imported',
    judge: (current, changed) => {
      if (current && changed.length === 0) return 'unchanged'
      return current?.lockedByPerson ? refuse('conflict', 'A person has edited this copy, so the import does not replace it.') : null
    },
  })
}

export async function setCopyState(args: { productId: string; locale: ShopLocale; to: 'IN_REVIEW' | 'APPROVED' | 'DRAFT'; expectedVersion: number; userId: string }): Promise<CopyResult<ProductCopyView>> {
  const parsed = stateSchema.safeParse(args)
  if (!parsed.success) return invalid(parsed.error)
  const { productId, locale, to, expectedVersion, userId } = parsed.data
  return db.$transaction(async (tx): Promise<CopyResult<ProductCopyView>> => {
    if (!(await lockProductRow(tx, productId))) return NO_PRODUCT
    const current = await copyOf(tx, productId, locale)
    if (!current) return refuse('not_found', 'There is no copy in this language yet.')
    if (current.version !== expectedVersion) return MOVED_ON
    const approving = to === 'APPROVED'
    if (current.state === to && !(approving && current.stale)) return { ok: true, value: viewOf(current) }
    const saved = await tx.productCopy.update({
      where: { id: current.id },
      data: {
        state: to,
        approvedById: approving ? userId : null,
        approvedAt: approving ? new Date() : null,
        updatedById: userId,
        version: { increment: 1 },
        ...(approving ? { stale: false, sourceHash: await currentSourceHash(tx, productId, locale) } : {}),
      },
    })
    return { ok: true, value: viewOf(saved) }
  })
}
