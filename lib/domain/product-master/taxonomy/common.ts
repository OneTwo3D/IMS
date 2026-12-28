import { z } from 'zod'

import type { Prisma } from '@/app/generated/prisma/client'
import { logActivity } from '@/lib/activity-log'
import { db } from '@/lib/db'
import { isDeadlock, retryOnceOnDeadlock } from '@/lib/db/retry-deadlock'
import { isUniqueConstraintViolation } from '@/lib/db/prisma-unique-violation'
import { normalizeProductCategoryName } from '@/lib/products/category-name'
import { copyFieldsSchema, oneLineOfAtMost } from '../copy/service'
import { IMPORT_DOOR } from '../import/door'
import { SHOP_LOCALES, SOURCE_LOCALE, type CopyResult, type ShopLocale } from '../copy/types'
import { parseProductMasterMap, type ProductMasterMap } from '../groups'
import { getProductMasterMap, PRODUCT_MASTER_SETTING } from '../settings'

/**
 * WHAT THE TAXONOMY SERVICES SHARE (brands, tags, categories, attributes). Text is cleaned by the rules of the product's own copy (copy/service.ts): one line, the description sanitiser, the
 * address rule. Names compare without case and accents (lib/products/category-name.ts).
 *
 * LOCK ORDER: the rows of the things assigned (brand, tag, category, attribute, value), then the product. A delete locks its row FOR UPDATE and counts afterwards, so that what comes into use at
 * the same moment is either counted or refused.
 */
export type TaxonomyCode = Extract<CopyResult<never>, { ok: false }>['code'] | 'name_taken' | 'in_use' | 'variation_guard' | 'ims_master' | 'busy'
/**
 * Two codes say that something stood in the way. `busy`: repeat it, as it is (a deadlock, a serialisation failure, a lock not to be had, a row changed or a product moved in the meantime).
 * `conflict`: a person must look (a term of the shop linked to another row, a list of terms that is not complete); a repeat answers the same.
 */
export type TaxonomyResult<T> = { ok: true; value: T } | { ok: false; code: TaxonomyCode; message: string }
type Refusal = Extract<TaxonomyResult<never>, { ok: false }>

export const refuse = (code: TaxonomyCode, message: string): Refusal => ({ ok: false, code, message })
export const invalid = (error: z.ZodError): Refusal => refuse('invalid', error.issues.map((issue) => `${issue.path.join('.')}: ${issue.message}`).join('; '))
export const done = { ok: true, value: undefined } as const

const shape = copyFieldsSchema.shape
export const oneLine = shape.name
export const slugSchema = shape.slug
export const description = shape.description
/** The search fields of a brand, tag or category page: those of a product's copy, without the share picture. */
export const termSeo = shape.seo.omit({ shareImageMediaId: true })
export const EMPTY_TERM_SEO = { titleOverride: null, description: null, noindex: false, canonicalOverride: null, focusKeyphrase: null }
export const id = z.string().min(1).max(200)
export const idList = z.array(id).max(1000)

export const name = shape.name.pipe(z.string().refine((value) => normalizeProductCategoryName(value) !== '', 'give a name'))
export const normalised = normalizeProductCategoryName

const perLanguage = (max: number) =>
  z.partialRecord(z.enum(SHOP_LOCALES), z.string()).transform((value, context) => {
    const result: Partial<Record<ShopLocale, string>> = {}
    const text = oneLineOfAtMost(max).pipe(z.string().min(1))
    for (const locale of SHOP_LOCALES) {
      if (!value[locale]?.trim()) continue
      const cleaned = text.safeParse(value[locale])
      if (cleaned.success) result[locale] = cleaned.data
      else context.addIssue({ code: 'custom', path: [locale], message: cleaned.error.issues[0]!.message })
    }
    return result
  })

/** A label per language: English is required, an empty one is left out. */
export const labels = perLanguage(500).refine((value) => value[SOURCE_LOCALE], { path: [SOURCE_LOCALE], message: 'the English text is required' })
/** The text of a text attribute: one line per language, at least one language. */
export const attributeText = perLanguage(2000).refine((value) => Object.keys(value).length > 0, 'give a text in at least one language')

/**
 * Who masters it (groups.ts): what a product holds and everything English is `taxonomy`; the other languages are `translations`. `languages` names the languages a save changes, `shared`
 * whether it changes anything that has no language.
 */
export function heldByWoo(masters: ProductMasterMap, shared: boolean, languages: readonly ShopLocale[] = []): Refusal | null {
  const held = new Set<string>()
  if ((shared || languages.includes(SOURCE_LOCALE)) && masters.taxonomy === 'woo') held.add('brands, categories, tags and attributes')
  if (languages.some((locale) => locale !== SOURCE_LOCALE) && masters.translations === 'woo') held.add('translations')
  return held.size > 0 ? refuse('not_master', `Not saved: WooCommerce is still the master of ${[...held].join(' and ')}.`) : null
}

export async function taxonomyHeld(): Promise<Refusal | null> {
  return heldByWoo(await getProductMasterMap(), true)
}

/**
 * ONE SETTER, TWO DOORS. A person (the default) is refused what WooCommerce masters (`heldByWoo`). The import is the other way round: it is refused what the IMS masters, and of a save that
 * has parts of both it writes the rest and names what it kept (`keptByIms`). Everything else (validation, locks, guards) is the same for both.
 */
export type Door = 'person' | typeof IMPORT_DOOR

/** The mark and nothing else is the import: any other value is asked as a person is. */
export const isImport = (door: Door): boolean => door === IMPORT_DOOR

/**
 * The map as a save judges by it: read inside its transaction, the row held against a change until the save commits. A map that was never stored has no row to hold; it reads as WooCommerce
 * mastering everything.
 */
export async function mastersIn(tx: Prisma.TransactionClient): Promise<ProductMasterMap> {
  const rows = await tx.$queryRaw<{ value: string }[]>`SELECT "value" FROM "settings" WHERE "key" = ${PRODUCT_MASTER_SETTING} FOR SHARE`
  return parseProductMasterMap(rows[0]?.value)
}

/** Of what a save would change, what the IMS masters. */
export function keptByIms(masters: ProductMasterMap, shared: boolean, languages: readonly ShopLocale[] = []): { shared: boolean; languages: ShopLocale[] } {
  return {
    shared: (shared || languages.includes(SOURCE_LOCALE)) && masters.taxonomy === 'ims',
    languages: languages.filter((locale) => masters[locale === SOURCE_LOCALE ? 'taxonomy' : 'translations'] === 'ims'),
  }
}

export const imsMaster = () => refuse('ims_master', 'Not imported: the IMS is the master of what would change.')

/** For what has no language (what a product holds): a person is refused `now`; the import only where something would change (`onChange`), so that a repeat that changes nothing is no refusal. */
export async function taxonomyGate(door: Door): Promise<{ now: Refusal | null; onChange: (tx: Prisma.TransactionClient) => Promise<Refusal | null> }> {
  if (!isImport(door)) return { now: await taxonomyHeld(), onChange: async () => null }
  return { now: null, onChange: async (tx) => ((await mastersIn(tx)).taxonomy === 'ims' ? imsMaster() : null) }
}

export async function lockRows(tx: Prisma.TransactionClient, table: 'brands' | 'product_tags' | 'product_categories' | 'product_attributes' | 'product_attribute_values' | 'products', ids: readonly string[], mode: 'UPDATE' | 'NO KEY UPDATE' | 'SHARE' | 'KEY SHARE'): Promise<string[]> {
  if (ids.length === 0) return []
  const rows = await tx.$queryRawUnsafe<{ id: string }[]>(`SELECT id FROM "${table}" WHERE id = ANY($1::text[]) ORDER BY id FOR ${mode}`, [...ids])
  return rows.map((row) => row.id)
}

export const products = (count: number) => `${count} product${count === 1 ? '' : 's'}`

let writes = 0
/** How many writes the setters have logged in this process: the import's script reads it around a call to tell a write from a repeat that changed nothing. */
export const taxonomyWrites = () => writes

export async function log(args: { entityType: 'PRODUCT' | 'SETTING'; entityId: string; action: 'created' | 'updated' | 'deleted'; description: string; userId: string | undefined }): Promise<void> {
  writes += 1
  await logActivity({ ...args, tag: 'inventory', resolveUser: false })
}

/** A save whose unique index was taken between check and write answers with the code of the check, not with a crash. */
export async function settle<T>(save: () => Promise<TaxonomyResult<T>>): Promise<TaxonomyResult<T>> {
  try {
    return await save()
  } catch (error) {
    if (!isUniqueConstraintViolation(error)) throw error
    // The other save has committed: the checks of this one see it now.
    return save()
  }
}

/** A lock that was not to be had in time (`lock_timeout`, NOWAIT). */
const lockNotAvailable = (error: unknown): boolean => {
  const record = error as { code?: unknown; meta?: { code?: unknown; driverAdapterError?: { cause?: { originalCode?: unknown } } } } | null
  return [record?.code, record?.meta?.code, record?.meta?.driverAdapterError?.cause?.originalCode].includes('55P03')
}

/** Tried once more after a deadlock: a save here does nothing outside its transaction. One that the database ends again, or for a lock, answers `busy`. */
export async function transaction<T>(work: (tx: Prisma.TransactionClient) => Promise<TaxonomyResult<T>>): Promise<TaxonomyResult<T>> {
  try {
    return await retryOnceOnDeadlock(() => db.$transaction(work))
  } catch (error) {
    if (!isDeadlock(error) && !lockNotAvailable(error)) throw error
    return refuse('busy', 'Not saved: another change got in the way. The save can be repeated.')
  }
}
