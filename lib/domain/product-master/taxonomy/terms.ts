import { z } from 'zod'

import type { Prisma } from '@/app/generated/prisma/client'
import { canonicalJson } from '@/lib/first-load/snapshot'
import { SHOP_LOCALES, SOURCE_LOCALE, type ShopLocale } from '../copy/types'
import { description, done, heldByWoo, id, invalid, lockRows, log, name as englishName, normalised, products, refuse, settle, slugSchema, taxonomyHeld, termSeo, EMPTY_TERM_SEO, oneLine, transaction, imsMaster, isImport, keptByIms, mastersIn, type Door, type TaxonomyResult } from './common'

/**
 * WHAT BRANDS AND TAGS SHARE: an English name, and a copy per language held as one JSON object (a language that a save does not name stays, null removes it). A tag's copy names the tag in the
 * other languages; a brand's name is the same in every language.
 */
export type TermSeo = { titleOverride: string | null; description: string | null; noindex: boolean; canonicalOverride: string | null; focusKeyphrase: string | null }
export type TermCopy = Partial<Record<ShopLocale, { name?: string; slug: string; description: string | null; seo: TermSeo }>>
export type TermCopyInput = Partial<Record<ShopLocale, { name?: string | null; slug: string; description?: string | null; seo?: TermSeo } | null>>

const entry = z.strictObject({
  name: z.string().nullable().optional(),
  slug: slugSchema,
  description: description.default(null),
  seo: termSeo.default(EMPTY_TERM_SEO),
}).transform(({ name, ...rest }, context) => {
  if (!name?.trim()) return rest
  const cleaned = oneLine.safeParse(name)
  if (cleaned.success) return { name: cleaned.data, ...rest }
  context.addIssue({ code: 'custom', path: ['name'], message: cleaned.error.issues[0]!.message })
  return z.NEVER
})

export const termCopySchema = z.partialRecord(z.enum(SHOP_LOCALES), entry.nullable()).default({})

export function mergeCopy(stored: TermCopy, named: z.output<typeof termCopySchema>): { copy: TermCopy; changed: ShopLocale[] } {
  const copy: TermCopy = { ...stored }
  const changed: ShopLocale[] = []
  for (const locale of SHOP_LOCALES) {
    const value = named[locale]
    if (value === undefined || canonicalJson(value) === canonicalJson(stored[locale] ?? null)) continue
    changed.push(locale)
    if (value === null) delete copy[locale]
    else copy[locale] = value
  }
  return { copy, changed }
}

/** The first language whose slug another brand (or tag) holds, or null. */
export async function takenSlug(tx: Prisma.TransactionClient, table: 'brands' | 'product_tags', copy: TermCopy, ownId: string | undefined): Promise<string | null> {
  for (const locale of SHOP_LOCALES) {
    const slug = copy[locale]?.slug
    if (!slug) continue
    const holders = await tx.$queryRawUnsafe<{ id: string }[]>(`SELECT id FROM "${table}" WHERE ("copy" -> '${locale}' ->> 'slug') = $1 AND id <> $2 LIMIT 1`, slug, ownId ?? '')
    if (holders.length > 0) return slug
  }
  return null
}

type Term = { id: string; name: string; nameNormalized: string; copy: Prisma.JsonValue }
type TermData = { name: string; nameNormalized: string; copy: Prisma.InputJsonValue }
type TermTable = {
  findUnique(args: { where: { id: string } | { nameNormalized: string } }): Promise<Term | null>
  create(args: { data: TermData }): Promise<Term>
  update(args: { where: { id: string }; data: TermData }): Promise<Term>
  delete(args: { where: { id: string } }): Promise<Term>
}
export type TermKind = {
  noun: 'brand' | 'tag'
  logged: 'brand' | 'product tag'
  table: 'brands' | 'product_tags'
  rows: (tx: Prisma.TransactionClient) => TermTable
  used: (tx: Prisma.TransactionClient, termId: string) => Promise<number>
}
export type TermInput = { id?: string; name: string; copy?: TermCopyInput }

/** The names a copy may not hold, because nothing reads them. */
const deadName = (kind: TermKind, copy: z.output<typeof termCopySchema>) =>
  SHOP_LOCALES.find((locale) => (copy[locale] as { name?: string } | null | undefined)?.name !== undefined && (kind.noun === 'brand' || locale === SOURCE_LOCALE))

const termSchema = z.object({ id: id.optional(), name: englishName, copy: termCopySchema })

export async function saveTerm(kind: TermKind, input: TermInput, userId: string | undefined, door: Door = 'person'): Promise<TaxonomyResult<{ id: string; kept?: string[] }>> {
  const parsed = termSchema.safeParse(input)
  if (!parsed.success) return invalid(parsed.error)
  const data = parsed.data
  const dead = deadName(kind, data.copy)
  if (dead) return refuse('invalid', `copy.${dead}.name: a ${kind.noun} has no name of its own there`)
  const nameNormalized = normalised(data.name)
  let written: 'created' | 'updated' | null = null
  const result = await settle(() => transaction(async (tx): Promise<TaxonomyResult<{ id: string; kept?: string[] }>> => {
    written = null
    const masters = await mastersIn(tx)
    const rows = kind.rows(tx)
    if (data.id) await lockRows(tx, kind.table, [data.id], 'NO KEY UPDATE')
    let current = data.id ? await rows.findUnique({ where: { id: data.id } }) : null
    if (data.id && !current) return refuse('not_found', `There is no such ${kind.noun}.`)
    // A name that the IMS keeps is not the one to look for: what is not written refuses nothing.
    const lookedFor = isImport(door) && current && masters.taxonomy === 'ims' ? current.nameNormalized : nameNormalized
    const holder = await rows.findUnique({ where: { nameNormalized: lookedFor } })
    if (holder && holder.id !== current?.id) {
      // The same create sent again finds what it made. The import takes what has the name, whatever its spelling and texts.
      const same = (row: Term) => !data.id && (isImport(door) || (row.name === data.name && mergeCopy(row.copy as TermCopy, data.copy).changed.length === 0))
      const taken = () => refuse('name_taken', `There is already a ${kind.noun} named ${holder.name}.`)
      if (!same(holder)) return taken()
      // Taken by name: locked as a given id is, and read again, so that nothing is written over a save made meanwhile.
      await lockRows(tx, kind.table, [holder.id], 'NO KEY UPDATE')
      current = await rows.findUnique({ where: { id: holder.id } })
      if (!current || current.nameNormalized !== nameNormalized) return refuse('busy', `Not saved: the ${kind.noun} was changed in the meantime. The save can be repeated.`)
      if (!same(current)) return taken()
    }
    const named = { ...data.copy }
    if (isImport(door)) {
      // Search fields that the import does not give stay.
      for (const locale of SHOP_LOCALES) {
        const stored = (current?.copy as TermCopy | undefined)?.[locale]
        if (stored && named[locale] && input.copy?.[locale]?.seo === undefined) named[locale] = { ...named[locale]!, seo: stored.seo }
      }
    }
    const { copy, changed } = mergeCopy((current?.copy ?? {}) as TermCopy, named)
    const renamed = current?.name !== data.name
    if (current && !renamed && changed.length === 0) return { ok: true, value: { id: current.id } }
    let nameWritten = { name: data.name, nameNormalized }
    const kept: string[] = []
    if (!isImport(door)) {
      const held = heldByWoo(masters, !current || renamed, changed)
      if (held) return held
    } else {
      const ims = keptByIms(masters, !current || renamed, changed)
      if (ims.shared && !current) return imsMaster()
      if (ims.shared && renamed) {
        nameWritten = { name: current!.name, nameNormalized: current!.nameNormalized }
        kept.push('name')
      }
      for (const locale of ims.languages) {
        const stored = (current?.copy as TermCopy | undefined)?.[locale]
        if (stored) copy[locale] = stored
        else delete copy[locale]
        kept.push(locale)
      }
      // Nothing but what the IMS masters: the row is there to be used and linked, and nothing of it is written.
      if (current && nameWritten.name === current.name && ims.languages.length === changed.length) return { ok: true, value: { id: current.id, ...(kept.length > 0 ? { kept } : {}) } }
    }
    const slug = await takenSlug(tx, kind.table, copy, current?.id)
    if (slug) return refuse('slug_taken', `Another ${kind.noun} already uses the slug ${slug}.`)
    const values = { ...nameWritten, copy: copy as Prisma.InputJsonValue }
    const saved = current ? await rows.update({ where: { id: current.id }, data: values }) : await rows.create({ data: values })
    written = current ? 'updated' : 'created'
    return { ok: true, value: { id: saved.id, ...(kept.length > 0 ? { kept } : {}) } }
  }))
  if (result.ok && written) await log({ entityType: 'SETTING', entityId: result.value.id, action: written, description: `Saved ${kind.logged}: ${data.name}`, userId })
  return result
}

export async function deleteTerm(kind: TermKind, termId: string, userId: string): Promise<TaxonomyResult<void>> {
  const held = await taxonomyHeld()
  if (held) return held
  let deleted: string | null = null
  const result = await transaction(async (tx): Promise<TaxonomyResult<void>> => {
    deleted = null
    if ((await lockRows(tx, kind.table, [String(termId)], 'UPDATE')).length === 0) return done
    const used = await kind.used(tx, termId)
    if (used > 0) return refuse('in_use', `Not deleted: the ${kind.noun} is in use by ${products(used)}.`)
    deleted = (await kind.rows(tx).delete({ where: { id: termId } })).name
    return done
  })
  if (deleted !== null) await log({ entityType: 'SETTING', entityId: termId, action: 'deleted', description: `Deleted ${kind.logged}: ${deleted}`, userId })
  return result
}
