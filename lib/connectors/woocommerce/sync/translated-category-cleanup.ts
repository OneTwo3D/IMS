/**
 * Removes the IMS categories that the category mirror made from TRANSLATIONS of shop categories, before it took
 * the source language only. Deletes nothing it cannot show to be an unused copy of a translation. Reads the shop
 * with GET only. Run through scripts/cleanup-translated-wc-categories.ts.
 */

import { createHash } from 'node:crypto'
import type { Prisma } from '@/app/generated/prisma/client'
import { db } from '@/lib/db'
import { logActivityInTransaction } from '@/lib/activity-log'
import {
  buildProductCategoryPathMap,
  buildProductCategoryPathNormalized,
  cleanProductCategoryName,
} from '@/lib/products/categories'
import type { ConnectorCredentials } from '@/lib/connectors/types'
import {
  chainFor,
  fetchWcCategoryTree,
  sourceLanguageCategoryTree,
  splitWcCategoriesByLanguage,
  type WcCategory,
} from './category-mirror'
import { getWcSourceLanguage } from './shop-language'

/** A row whose last change is this much later than its creation has been changed since it was made. */
const UNTOUCHED_TOLERANCE_MS = 1000

export type TranslatedCategoryRow = {
  id: string
  path: string
  /** The languages of the shop terms that have this path. */
  languages: string[]
  /** The source-language name(s) of the category these terms translate. */
  sourceNames: string[]
  /** Why the row is kept. Empty: it is deleted (or would be, in a dry run). */
  keptBecause: string[]
}

export type TranslatedCategoryCleanupResult =
  | { ok: false; error: string }
  | { ok: true; applied: boolean; sourceLanguage: string; rows: TranslatedCategoryRow[]; /** Names exactly this list of categories to delete: `confirm` of the run that deletes them. */ digest: string }

class ListChangedError extends Error {}

/** The product form and the CSV imports create a category without logging it, so no check can tell such a row from the mirror's: a person reads the list. */
const digestOf = (rows: readonly TranslatedCategoryRow[]): string => createHash('sha256')
  .update(rows.filter((r) => r.keptBecause.length === 0).map((r) => `${r.id} ${r.path}`).sort().join('\n')).digest('hex').slice(0, 16)

type ShopTranslations = Map<string, { languages: Set<string>; sourceNames: Set<string> }>

/** The paths that only translated shop terms have, as the mirror built paths when it did not look at languages. */
function translatedOnlyPaths(
  categories: readonly WcCategory[],
  sourceLanguage: string,
  sourceIdOf: ReadonlyMap<number, number>,
): ShopTranslations {
  const byId = new Map(categories.map((c) => [c.id, c] as const))
  const pathOf = (id: number, tree: ReadonlyMap<number, WcCategory>): string | null => {
    const segments = chainFor(id, tree as Map<number, WcCategory>)
      .map((c) => cleanProductCategoryName(c.name))
      .filter((s): s is string => s !== null && s.length > 0)
    return segments.length === 0 ? null : buildProductCategoryPathNormalized(segments)
  }

  // Every path a source-language term (or a term without a language) has, under either way of building it.
  const keep = new Set<string>()
  for (const c of categories) {
    if (c.lang !== undefined && c.lang !== sourceLanguage) continue
    const path = pathOf(c.id, byId)
    if (path !== null) keep.add(path)
  }
  const sourceTree = new Map(sourceLanguageCategoryTree(categories, sourceIdOf).map((c) => [c.id, c] as const))
  for (const id of sourceTree.keys()) {
    const path = pathOf(id, sourceTree)
    if (path !== null) keep.add(path)
  }

  const paths: ShopTranslations = new Map()
  for (const c of categories) {
    if (c.lang === undefined || c.lang === sourceLanguage) continue
    const path = pathOf(c.id, byId)
    if (path === null || keep.has(path)) continue
    const entry = paths.get(path) ?? { languages: new Set<string>(), sourceNames: new Set<string>() }
    entry.languages.add(c.lang)
    const source = byId.get(sourceIdOf.get(c.id) ?? 0)
    const sourceName = source && cleanProductCategoryName(source.name)
    if (sourceName) entry.sourceNames.add(sourceName)
    paths.set(path, entry)
  }
  return paths
}

/** Every column of the database that points at a category, read from the database itself so that none is forgotten. */
async function categoryReferences(client: Prisma.TransactionClient): Promise<Array<{ table: string; column: string }>> {
  return client.$queryRaw<Array<{ table: string; column: string }>>`
    SELECT c.conrelid::regclass::text AS "table", a.attname::text AS "column"
    FROM pg_constraint c
    JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = c.conkey[1]
    WHERE c.contype = 'f' AND c.confrelid = 'product_categories'::regclass
      AND c.conrelid <> 'product_categories'::regclass`
}

/** Why this category must stay. `removed` are the categories already deleted, or that a dry run would have. */
async function reasonsToKeep(
  client: Prisma.TransactionClient,
  id: string,
  removed: ReadonlySet<string>,
  references: ReadonlyArray<{ table: string; column: string }>,
): Promise<string[]> {
  const row = await client.productCategory.findUnique({
    where: { id },
    select: { createdAt: true, updatedAt: true, children: { select: { id: true } } },
  })
  if (!row) return ['it is no longer there']
  const reasons: string[] = []
  for (const { table, column } of references) {
    const [{ count }] = await client.$queryRawUnsafe<Array<{ count: number }>>(
      `SELECT count(*)::int AS count FROM ${table} WHERE "${column.replaceAll('"', '""')}" = $1`,
      id,
    )
    if (count > 0) reasons.push(table === 'products' ? `${count} product(s) are in it` : `${count} row(s) of ${table} point at it`)
  }
  const staying = row.children.filter((child) => !removed.has(child.id)).length
  if (staying > 0) reasons.push(`${staying} category(ies) under it stay`)
  // Settings that hold category ids (the purchase order minimum margin) are JSON text: look for the id in all of them.
  const settings = await client.setting.findMany({ where: { value: { contains: id } }, select: { key: true } })
  if (settings.length > 0) reasons.push(`the setting(s) ${settings.map((s) => s.key).join(', ')} name it`)
  // The category screens log what a person did to a category. The mirror logs nothing.
  const logged = await client.activityLog.findFirst({
    where: { entityType: 'SETTING', entityId: id, action: { in: ['created', 'updated'] } },
    select: { id: true },
  })
  if (logged) reasons.push('a person created or edited it (activity log)')
  else if (row.updatedAt.getTime() - row.createdAt.getTime() > UNTOUCHED_TOLERANCE_MS) reasons.push('it was changed after it was created')
  return reasons
}

export async function cleanupTranslatedWcCategories(options: {
  apply: boolean
  /** The digest of the dry run whose list a person has read. Deleting anything but that list is refused. */
  confirm?: string
  creds?: ConnectorCredentials | null
}): Promise<TranslatedCategoryCleanupResult> {
  const fetched = await fetchWcCategoryTree(options.creds)
  if (!fetched.ok) return { ok: false, error: `The shop's category list could not be read: ${fetched.error}` }
  const categories = [...new Map(fetched.categories.map((c) => [c.id, c] as const)).values()]
  if (categories.length === 0) return { ok: false, error: 'The shop answered with no category at all.' }
  if (fetched.declaredTotal !== undefined && categories.length < fetched.declaredTotal) {
    return { ok: false, error: `The shop's category list is incomplete: ${categories.length} read of ${fetched.declaredTotal}.` }
  }
  const sourceLanguage = await getWcSourceLanguage()
  const split = splitWcCategoriesByLanguage(categories, sourceLanguage)
  if (split.kind === 'wrong_source') {
    return { ok: false, error: `No shop category is in the source language "${sourceLanguage}" (the shop has: ${split.languages.join(', ')}).` }
  }
  const paths = translatedOnlyPaths(categories, sourceLanguage, split.sourceIdOf)

  const run = async (client: Prisma.TransactionClient): Promise<TranslatedCategoryRow[]> => {
    const all = await client.productCategory.findMany({ select: { id: true, name: true, parentId: true, nameNormalized: true } })
    const candidates = all.filter((c) => paths.has(c.nameNormalized))
    const byId = new Map(all.map((c) => [c.id, c] as const))
    const depth = (id: string): number => {
      const seen = new Set<string>()
      for (let at = byId.get(id); at?.parentId && !seen.has(at.id); at = byId.get(at.parentId)) seen.add(at.id)
      return seen.size
    }
    const display = buildProductCategoryPathMap(all)
    // Deepest first, so that a parent is judged after what is under it.
    candidates.sort((a, b) => depth(b.id) - depth(a.id) || a.nameNormalized.localeCompare(b.nameNormalized))
    if (options.apply && candidates.length > 0) {
      // Held until the end of the transaction: no product or child can be attached to a row between check and delete.
      for (const { id } of candidates) await client.$queryRaw`SELECT "id" FROM "product_categories" WHERE "id" = ${id} FOR UPDATE`
    }
    const references = await categoryReferences(client)
    const removed = new Set<string>()
    const rows: TranslatedCategoryRow[] = []
    for (const candidate of candidates) {
      const shop = paths.get(candidate.nameNormalized)!
      const row: TranslatedCategoryRow = {
        id: candidate.id,
        path: display.get(candidate.id) ?? candidate.name,
        languages: [...shop.languages].sort(),
        sourceNames: [...shop.sourceNames].sort(),
        keptBecause: await reasonsToKeep(client, candidate.id, removed, references),
      }
      rows.push(row)
      if (row.keptBecause.length > 0) continue
      removed.add(candidate.id)
      if (!options.apply) continue
      await client.productCategory.delete({ where: { id: candidate.id } })
      await logActivityInTransaction(client, {
        entityType: 'SETTING',
        entityId: candidate.id,
        action: 'deleted',
        tag: 'inventory',
        description: `Deleted the unused product category "${row.path}", a translation (${row.languages.join(', ')}) of a shop category`,
        metadata: { path: row.path, languages: row.languages, sourceNames: row.sourceNames },
        userId: null,
      })
    }
    // Thrown inside the transaction, so nothing stays deleted.
    if (options.apply && digestOf(rows) !== options.confirm) {
      throw new ListChangedError('The categories to delete are not the ones of the confirmed dry run. Run the dry run again and read its list.')
    }
    return rows
  }

  try {
    const rows = options.apply
      ? await db.$transaction(run, { timeout: 5 * 60_000, maxWait: 15_000 })
      : await run(db)
    return { ok: true, applied: options.apply, sourceLanguage, rows, digest: digestOf(rows) }
  } catch (error) {
    if (error instanceof ListChangedError) return { ok: false, error: error.message }
    throw error
  }
}
