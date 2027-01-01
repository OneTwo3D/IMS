import { Prisma } from '@/app/generated/prisma/client'
import { barcodeTwinMessage, lockProductBarcodes } from '@/lib/products/barcode-lock'
import { barcodeVariants } from '@/lib/products/scan-code'
import { CATEGORY_DELETED, lockTargetCategories, movePrimaryCategories, readPrimaryCategories, STILL_IN_OTHER_CATEGORIES } from '@/lib/products/primary-category-link'
import { retryOnceOnDeadlock } from '@/lib/db/retry-deadlock'
import type { db as appDb } from '@/lib/db'
import { buildProductCategoryPathMap } from '@/lib/products/categories'
import { lockStatusFamilies, ownStatusOf, rederiveProducts, statusFamilyCategoryIds, type StatusChange } from '@/lib/products/status-inheritance'
import { kickShopStatusSync, queueShopStatusSync } from '@/lib/products/shop-status'
import { queueWmsDiscontinueSync } from '@/lib/domain/wms/product-discontinue'
import type { ProductCsvColumn } from '@/lib/products/csv-roundtrip/columns'
import type { FieldChange, PlanLookups, RoundTripProduct } from '@/lib/products/csv-roundtrip/plan'

/**
 * Everything the round trip reads from or writes to the database, behind one seam, so the orchestrator is testable
 * against a counting fake and the real implementation is the only place SQL is written.
 *
 * READS ARE BULK. A chunk of rows costs one product query by SKU (and one barcode query when a barcode column is in
 * play), never one per row. The supplier and category tables are read once per file.
 *
 * THE SYNC THE EDIT OWES IS RECORDED, NOT PERFORMED: each batch also inserts a product_sync_marks row per product in the same
 * transaction (see sync-sweep.ts for the drain).
 *
 * WRITES ARE BATCHED AND VERSIONED. {@link ProductCsvStore.writeBatch} applies a whole batch of products in ONE transaction and ONE
 * UPDATE ... FROM (VALUES ...) statement, so 20,000 edited variants are about eighty statements, not twenty thousand.
 * Only the columns the file carries are named in the statement, and each product only changes the fields its own row
 * changed (a per-field flag decides between the new value and the stored one), so a field the row did not change and a
 * column the file did not carry are never written. `updatedAt` moves, as it does for the editor.
 *
 * WHAT THIS DELIBERATELY DOES NOT TOUCH: sku, type, parent, components, the BOM recipe, stock and cost layers. Those
 * are the fields the editor's per-SKU and component-graph locks protect, and none of them is an editable column here.
 */

export type PlannedUpdate = {
  id: string
  sku: string
  /** The product's `updatedAt` as the plan read it. The statement only writes a row still carrying it. */
  expectedUpdatedAt: Date
  changes: FieldChange[]
}

export type ProductCsvLookupTables = Pick<PlanLookups, 'supplierIdByName' | 'supplierNameById' | 'categoryIdByPath' | 'categoryPathById'>

export interface ProductCsvStore {
  loadLookupTables(): Promise<ProductCsvLookupTables>
  findProductsBySku(skus: readonly string[]): Promise<RoundTripProduct[]>
  /** barcode -> id of the product that holds it. */
  findBarcodeOwners(barcodes: readonly string[]): Promise<Map<string, string>>
  /** One transaction. Throws if the batch could not be written, in which case none of it was. */
  writeBatch(updates: readonly PlannedUpdate[], columns: readonly ProductCsvColumn[], options?: { markWarehouse?: boolean }): Promise<{
    written: number
    staleIds: string[]
    /** Rows refused whole, each with why: a barcode another product holds, or a category emptied while the product is in other categories. */
    refusals?: Array<{ id: string; message: string }>
  }>
}

export type ProductCsvDb = Pick<typeof appDb, 'product' | 'supplier' | 'productCategory' | '$transaction'>

const PRODUCT_SELECT = {
  id: true, sku: true, name: true, description: true, barcode: true, mpn: true, countryOfOrigin: true,
  weight: true, widthCm: true, heightCm: true, depthCm: true, imageUrl: true,
  salesPriceBase: true, salePriceBase: true, salesPriceTaxInclusive: true, stockUnit: true, oversellAllowed: true, webshopPreorder: true, soldFree: true,
  preferredSupplierId: true, preferredSupplierLocked: true, categoryId: true, lifecycleStatus: true, ownLifecycleStatus: true, updatedAt: true,
} as const

export function toRoundTripProduct(row: Record<string, unknown>): RoundTripProduct {
  const dec = (value: unknown): string | null => (value === null || value === undefined ? null : String(value))
  return {
    id: row.id as string,
    sku: row.sku as string,
    name: row.name as string,
    description: (row.description as string | null) ?? null,
    barcode: (row.barcode as string | null) ?? null,
    mpn: (row.mpn as string | null) ?? null,
    countryOfOrigin: (row.countryOfOrigin as string | null) ?? null,
    weight: dec(row.weight),
    widthCm: dec(row.widthCm),
    heightCm: dec(row.heightCm),
    depthCm: dec(row.depthCm),
    imageUrl: (row.imageUrl as string | null) ?? null,
    salesPriceBase: dec(row.salesPriceBase),
    salePriceBase: dec(row.salePriceBase),
    salesPriceTaxInclusive: row.salesPriceTaxInclusive as boolean,
    stockUnit: row.stockUnit as string,
    oversellAllowed: row.oversellAllowed as boolean,
    webshopPreorder: row.webshopPreorder as boolean,
    soldFree: row.soldFree as boolean,
    preferredSupplierId: (row.preferredSupplierId as string | null) ?? null,
    preferredSupplierLocked: row.preferredSupplierLocked as boolean,
    categoryId: (row.categoryId as string | null) ?? null,
    // The round trip carries a product's OWN status: exporting the one a parent imposes and importing it again would
    // overwrite the saved one.
    lifecycleStatus: ownStatusOf({
      lifecycleStatus: row.lifecycleStatus as RoundTripProduct['lifecycleStatus'],
      ownLifecycleStatus: row.ownLifecycleStatus as RoundTripProduct['lifecycleStatus'] | null | undefined,
    }),
    updatedAt: row.updatedAt as Date,
  }
}

const SQL_CAST: Record<string, string> = {
  text: 'text',
  decimal: 'numeric',
  boolean: 'boolean',
  country: 'text',
  supplier: 'text',
  category: 'text',
  lifecycle: '"ProductLifecycleStatus"',
}

/** Postgres allows 32,767 bind parameters per statement (the engine's limit); stay well inside it. */
const MAX_BIND_PARAMETERS = 24_000

/** How many products fit in one statement for this column set. */
export function writeBatchSizeFor(columns: readonly ProductCsvColumn[], ceiling: number): number {
  const perRow = 2 + columns.length * 2 + 1
  return Math.max(1, Math.min(ceiling, Math.floor(MAX_BIND_PARAMETERS / perRow)))
}

/** The statement for one batch. Exported so a test can read the SQL it produces. */
export function buildBatchUpdateSql(updates: readonly PlannedUpdate[], columns: readonly ProductCsvColumn[]): Prisma.Sql {
  const hasSupplier = columns.some((column) => column.kind === 'supplier')
  // Column and alias names come from the registry (constants), never from the file.
  const ident = (name: string) => Prisma.raw(`"${name.replace(/"/g, '""')}"`)

  // The lifecycle column writes the OWN status; writeBatch derives the shown status (and `active`) afterwards.
  const assignments: Prisma.Sql[] = columns.map((column, index) => {
    const field = column.kind === 'lifecycle' ? 'ownLifecycleStatus' : column.field
    return Prisma.sql`${ident(field)} = CASE WHEN v.${ident(`f${index}`)} THEN v.${ident(`v${index}`)} ELSE p.${ident(field)} END`
  })
  if (hasSupplier) {
    const index = columns.findIndex((column) => column.kind === 'supplier')
    assignments.push(Prisma.sql`"preferredSupplierUpdatedAt" = CASE WHEN v.${ident(`f${index}`)} THEN now() ELSE p."preferredSupplierUpdatedAt" END`)
  }
  assignments.push(Prisma.sql`"updatedAt" = now()`)

  const tuples = updates.map((update) => {
    const byColumn = new Map(update.changes.map((change) => [change.column, change]))
    const cells: Prisma.Sql[] = [Prisma.sql`${update.id}::text`, Prisma.sql`${update.expectedUpdatedAt}::timestamp`]
    for (const column of columns) {
      const change = byColumn.get(column.key)
      const cast = Prisma.raw(SQL_CAST[column.kind])
      cells.push(Prisma.sql`${change !== undefined}::boolean`)
      cells.push(Prisma.sql`${change === undefined ? null : change.value}::${cast}`)
    }
    return Prisma.sql`(${Prisma.join(cells)})`
  })

  const aliases = ['id', 'expected_updated_at', ...columns.flatMap((_, index) => [`f${index}`, `v${index}`])]
  return Prisma.sql`
    UPDATE "products" AS p
    SET ${Prisma.join(assignments)}
    FROM (VALUES ${Prisma.join(tuples)}) AS v(${Prisma.join(aliases.map((alias) => ident(alias)))})
    WHERE p."id" = v."id" AND p."updatedAt" = v."expected_updated_at"
    RETURNING p."id" AS "id"
  `
}

/** Mark products as owing a sync (insert, or reset an existing mark so a re-edit is not lost to a drain already in flight). */
export function buildSyncMarkSql(productIds: readonly string[], markWarehouse: boolean, options: { storefront?: boolean } = {}): Prisma.Sql {
  return Prisma.sql`
    INSERT INTO "product_sync_marks" ("productId", "storefrontPending", "warehousePending", "attempts", "claimedAt", "lastError", "createdAt", "updatedAt")
    SELECT id, ${options.storefront !== false}::boolean, ${markWarehouse}::boolean, 0, NULL, NULL, now(), now() FROM unnest(${[...productIds]}::text[]) AS t(id)
    ON CONFLICT ("productId") DO UPDATE SET
      "storefrontPending" = "product_sync_marks"."storefrontPending" OR EXCLUDED."storefrontPending",
      "warehousePending" = "product_sync_marks"."warehousePending" OR EXCLUDED."warehousePending",
      "attempts" = 0, "claimedAt" = NULL, "lastError" = NULL, "updatedAt" = now()
  `
}

export function createProductCsvStore(client: ProductCsvDb): ProductCsvStore {
  // Variations that followed a parent changed in an earlier batch of this run got a new `updatedAt` from us, not from
  // another editor: their own later row must not be refused as stale. Keyed `id@updatedAt before`.
  const movedByUs = new Map<string, Date>()
  return {
    async loadLookupTables() {
      const [suppliers, categories] = await Promise.all([
        client.supplier.findMany({ select: { id: true, name: true } }),
        client.productCategory.findMany({ select: { id: true, name: true, nameNormalized: true, parentId: true } }),
      ])
      const pathById = buildProductCategoryPathMap(categories.map((c) => ({ id: c.id, name: c.name, parentId: c.parentId })))
      return {
        supplierIdByName: new Map(suppliers.map((s) => [s.name.trim().toLocaleLowerCase('en-US'), s.id])),
        supplierNameById: new Map(suppliers.map((s) => [s.id, s.name])),
        categoryIdByPath: new Map(categories.map((c) => [c.nameNormalized, c.id])),
        categoryPathById: new Map(categories.map((c) => [c.id, pathById.get(c.id) ?? c.name])),
      }
    },

    async findProductsBySku(skus) {
      if (skus.length === 0) return []
      const rows = await client.product.findMany({ where: { sku: { in: [...skus] } }, select: PRODUCT_SELECT })
      return rows.map((row) => toRoundTripProduct(row))
    },

    async findBarcodeOwners(barcodes) {
      if (barcodes.length === 0) return new Map()
      const rows = await client.product.findMany({ where: { barcode: { in: barcodes.flatMap(barcodeVariants) } }, select: { id: true, barcode: true } })
      const owners = new Map(rows.map((row) => [row.barcode as string, row.id]))
      // The holder of a code in either spelling; the exact spelling first.
      return new Map(barcodes.flatMap((code) => {
        const owner = barcodeVariants(code).map((spelling) => owners.get(spelling)).find(Boolean)
        return owner ? [[code, owner] as const] : []
      }))
    },

    async writeBatch(updates, columns, options) {
      if (updates.length === 0) return { written: 0, staleIds: [] }
      const barcodeOf = (update: PlannedUpdate) => {
        const value = update.changes.find((change) => change.column === 'barcode')?.value
        return typeof value === 'string' && value ? value : null
      }
      let refusals: Array<{ id: string; message: string }> = []
      let inherited: StatusChange[] = []
      let shopQueued: string[] = []
      const moved: Array<[string, Date]> = []
      // Tried once more after a deadlock: the batch is one transaction with nothing outside it.
      const returned = await retryOnceOnDeadlock(() => client.$transaction(async (tx) => {
        refusals = []
        inherited = []
        moved.length = 0
        const wanted = updates.map(barcodeOf).filter((code): code is string => code !== null)
        if (wanted.length > 0) {
          // All the batch's codes, before any row is written.
          await lockProductBarcodes(tx, wanted)
          const holders = await tx.product.findMany({
            where: { barcode: { in: wanted.flatMap(barcodeVariants) } },
            select: { id: true, sku: true, barcode: true },
          })
          for (const update of updates) {
            const code = barcodeOf(update)
            if (!code) continue
            const spellings = barcodeVariants(code)
            const holder = holders.find((row) => row.id !== update.id && spellings.includes(row.barcode as string))
            if (holder) refusals.push({ id: update.id, message: barcodeTwinMessage(code, { id: holder.id, sku: holder.sku, barcode: holder.barcode as string }) })
          }
        }
        const categorised = columns.some((column) => column.field === 'categoryId')
        const targets = updates.flatMap((update) => update.changes.filter((change) => change.column === 'category').map((change) => change.value))
        const statusWanted = updates.filter((update) => update.changes.some((change) => change.column === 'lifecycleStatus')).map((update) => update.id)
        // With the targets, in one statement, the categories a status change can take a lock on (status-inheritance). A target deleted since the plan read it refuses its own rows, not the batch.
        const held = statusWanted.length > 0 ? await statusFamilyCategoryIds(tx, statusWanted) : []
        const gone = new Set<unknown>(categorised || held.length > 0 ? await lockTargetCategories(tx, [...targets, ...held]) : [])
        for (const update of updates) {
          if (update.changes.some((change) => change.column === 'category' && gone.has(change.value))) refusals.push({ id: update.id, message: CATEGORY_DELETED })
        }
        // Parents before their variations (status-inheritance), after the categories and before the primary-category read locks the rows of the batch by id.
        if (statusWanted.length > 0) await lockStatusFamilies(tx, statusWanted)
        const primaryBefore = categorised ? await readPrimaryCategories(tx, updates.map((update) => update.id), targets.filter((target) => !gone.has(target))) : []
        for (const row of primaryBefore) {
          const clears = updates.find((update) => update.id === row.id)?.changes.some((change) => change.column === 'category' && change.value === null)
          if (clears && row.from && row.others > 0) refusals.push({ id: row.id, message: STILL_IN_OTHER_CATEGORIES })
        }
        const refused = new Set(refusals.map((conflict) => conflict.id))
        const allowed = updates.filter((update) => !refused.has(update.id))
        if (allowed.length === 0) return []
        const lifecycleIds = allowed.filter((update) => update.changes.some((change) => change.column === 'lifecycleStatus')).map((update) => update.id)
        const current = allowed.map((update) => {
          const expectedUpdatedAt = movedByUs.get(`${update.id}@${update.expectedUpdatedAt.getTime()}`)
          return expectedUpdatedAt ? { ...update, expectedUpdatedAt } : update
        })
        const rows = await tx.$queryRaw<Array<{ id: string }>>(buildBatchUpdateSql(current, columns))
        const writtenIds = new Set(rows.map((row) => row.id))
        const statusIds = lifecycleIds.filter((id) => writtenIds.has(id))
        if (statusIds.length > 0) {
          // The children's `updatedAt` as they were, so a later batch of this run can still write them.
          const before = await tx.product.findMany({ where: { parentId: { in: statusIds } }, select: { id: true, updatedAt: true } })
          inherited = (await rederiveProducts(tx, statusIds)).inherited
          shopQueued = await queueShopStatusSync(tx, statusIds)
          await queueWmsDiscontinueSync(tx, statusIds, { warehouse: options?.markWarehouse === true })
          const changed = new Set(inherited.map((change) => change.id))
          if (changed.size > 0) {
            const after = await tx.product.findMany({ where: { id: { in: [...changed] } }, select: { id: true, updatedAt: true } })
            const updatedAt = new Map(after.map((row) => [row.id, row.updatedAt]))
            for (const row of before) {
              const next = updatedAt.get(row.id)
              if (next) moved.push([`${row.id}@${row.updatedAt.getTime()}`, next])
            }
          }
        }
        // The sync the edit owes, recorded in the SAME transaction: the edit and the obligation commit or roll back together,
        // and nothing is pushed to a vendor from here. The product-sync-marks cron drains these in small batches.
        await movePrimaryCategories(tx, primaryBefore.filter((row) => writtenIds.has(row.id)))
        if (rows.length > 0) await tx.$executeRaw(buildSyncMarkSql(rows.map((row) => row.id), options?.markWarehouse === true))
        return rows
      }, { timeout: 60_000, maxWait: 10_000 }))
      for (const [key, updatedAt] of moved) movedByUs.set(key, updatedAt)
      await kickShopStatusSync(shopQueued)
      if (inherited.length > 0) {
        // Loaded here: the side effects reach the shop facade, which this module's readers do not need.
        const { runStatusChangeSideEffects } = await import('@/lib/products/status-change-effects')
        await runStatusChangeSideEffects(inherited, { warehouse: options?.markWarehouse === true })
      }
      const written = new Set(returned.map((row) => row.id))
      // A row the statement did not return was edited by someone else since the plan read it (or deleted): not written.
      const refused = new Set(refusals.map((conflict) => conflict.id))
      return {
        written: written.size,
        staleIds: updates.filter((update) => !written.has(update.id) && !refused.has(update.id)).map((update) => update.id),
        refusals,
      }
    },
  }
}
