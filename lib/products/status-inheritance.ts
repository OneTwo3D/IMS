/**
 * A variation takes its parent's lifecycle status while the parent is not Active.
 *
 * `products.lifecycleStatus` is the EFFECTIVE status: what every list, filter and rule reads. `ownLifecycleStatus` is what
 * the product is set to itself; it is kept while the parent overrides it and applies again when the parent is Active.
 * NULL own reads as lifecycleStatus (a row written by older code).
 *
 * THIS MODULE IS THE ONLY WAY TO WRITE EITHER COLUMN (tests/product-lifecycle-writer-census.test.ts).
 *
 * LOCK ORDER: the parent row first, then its children by id (FOR NO KEY UPDATE, so rows that only reference a product are
 * not held up). A parent change and a variation edit therefore serialize on the parent row.
 */
import { Prisma, type ProductLifecycleStatus } from '@/app/generated/prisma/client'
import { deriveLegacyActiveFromLifecycleStatus } from '@/lib/products/lifecycle'
import { lockTargetCategories } from '@/lib/products/primary-category-link'

export function effectiveStatus(own: ProductLifecycleStatus, parentStatus: ProductLifecycleStatus | null): ProductLifecycleStatus {
  return parentStatus !== null && parentStatus !== 'ACTIVE' ? parentStatus : own
}

export function ownStatusOf(row: { lifecycleStatus: ProductLifecycleStatus; ownLifecycleStatus?: ProductLifecycleStatus | null }): ProductLifecycleStatus {
  return row.ownLifecycleStatus ?? row.lifecycleStatus
}

/** The three status columns of a product whose own status is `own` under a parent showing `parentStatus` (null: no parent). */
export function lifecycleFields(own: ProductLifecycleStatus, parentStatus: ProductLifecycleStatus | null) {
  const lifecycleStatus = effectiveStatus(own, parentStatus)
  return { ownLifecycleStatus: own, lifecycleStatus, active: deriveLegacyActiveFromLifecycleStatus(lifecycleStatus) }
}

export type StatusChange = {
  id: string
  sku: string
  parentId: string | null
  from: ProductLifecycleStatus
  to: ProductLifecycleStatus
}

type Tx = Prisma.TransactionClient

type LockedRow = {
  id: string
  lifecycleStatus: ProductLifecycleStatus
  ownLifecycleStatus: ProductLifecycleStatus | null
  /** IMS's claim on the status in the shop (lib/products/shop-status.ts), read under the same lock. */
  shopHiddenByImsAt?: Date | null
  shopStatusWrittenAt?: Date | null
  shopWriteUnconfirmedAt?: Date | null
}

/** Lock rows in id order and read their statuses in the same statement, so what is read is what is locked. */
async function lockRows(tx: Tx, ids: readonly string[]): Promise<LockedRow[]> {
  if (ids.length === 0) return []
  return tx.$queryRaw<LockedRow[]>(Prisma.sql`
    SELECT id, "lifecycleStatus"::text AS "lifecycleStatus", "ownLifecycleStatus"::text AS "ownLifecycleStatus",
      "shopHiddenByImsAt", "shopStatusWrittenAt", "shopWriteUnconfirmedAt"
    FROM "products" WHERE id IN (${Prisma.join([...ids])}) ORDER BY id FOR NO KEY UPDATE`)
}

/** Lock one product row and read the status it shows now. Null when there is no such row (or no id). */
export async function lockProductStatus(tx: Tx, productId: string | null): Promise<ProductLifecycleStatus | null> {
  if (!productId) return null
  const [row] = await lockRows(tx, [productId])
  return row?.lifecycleStatus ?? null
}

/** The status columns to write on a product under `parentId`; locks the parent row. Call BEFORE writing the product's row. */
export async function lifecycleFieldsFor(tx: Tx, parentId: string | null, own: ProductLifecycleStatus) {
  return lifecycleFields(own, await lockProductStatus(tx, parentId))
}

/** Lock several rows (in id order) and read their OWN statuses: what a writer that keeps or derives them must start from. */
export async function lockOwnStatuses(tx: Tx, ids: readonly string[]) {
  const rows = await lockRows(tx, ids)
  return new Map(rows.map((row) => [row.id, { own: ownStatusOf(row), shown: row.lifecycleStatus, shopHiddenByImsAt: row.shopHiddenByImsAt ?? null, shopStatusWrittenAt: row.shopStatusWrittenAt ?? null, shopWriteUnconfirmedAt: row.shopWriteUnconfirmedAt ?? null }]))
}

/** The variations of a parent as they show now, for {@link changesSince} after a writer that touches them itself. */
export async function snapshotChildren(tx: Tx, parentId: string) {
  return tx.product.findMany({ where: { parentId }, select: { id: true, sku: true, parentId: true, lifecycleStatus: true } })
}

export async function changesSince(tx: Tx, before: Awaited<ReturnType<typeof snapshotChildren>>): Promise<StatusChange[]> {
  if (before.length === 0) return []
  const rows = await tx.product.findMany({ where: { id: { in: before.map((row) => row.id) } }, select: { id: true, lifecycleStatus: true } })
  const now = new Map(rows.map((row) => [row.id, row.lifecycleStatus]))
  return before.flatMap((row) => {
    const to = now.get(row.id)
    return to && to !== row.lifecycleStatus ? [{ id: row.id, sku: row.sku, parentId: row.parentId, from: row.lifecycleStatus, to }] : []
  })
}

type StatusRow = {
  id: string
  sku: string
  parentId: string | null
  lifecycleStatus: ProductLifecycleStatus
  ownLifecycleStatus: ProductLifecycleStatus | null
}

const STATUS_SELECT = { id: true, sku: true, parentId: true, lifecycleStatus: true, ownLifecycleStatus: true } as const

/** Write the effective status of rows that differ from it. Rows that already show it are left alone. */
async function writeEffective(tx: Tx, rows: readonly StatusRow[], parentStatusOf: (row: StatusRow) => ProductLifecycleStatus | null): Promise<StatusChange[]> {
  const changes: StatusChange[] = []
  const groups = new Map<string, { own: ProductLifecycleStatus; parentStatus: ProductLifecycleStatus | null; ids: string[] }>()
  for (const row of rows) {
    const own = ownStatusOf(row)
    const parentStatus = parentStatusOf(row)
    const to = effectiveStatus(own, parentStatus)
    if (to === row.lifecycleStatus) continue
    changes.push({ id: row.id, sku: row.sku, parentId: row.parentId, from: row.lifecycleStatus, to })
    const key = `${own}:${to}`
    const group = groups.get(key) ?? { own, parentStatus, ids: [] }
    group.ids.push(row.id)
    groups.set(key, group)
  }
  // The own status is written with it: it may still be NULL, and would then be read from the column being overwritten.
  for (const group of groups.values()) {
    await tx.product.updateMany({ where: { id: { in: group.ids } }, data: lifecycleFields(group.own, group.parentStatus) })
  }
  return changes
}

/**
 * Bring every variation of `parentId` in line with the status the parent shows now. The caller has already written (and so
 * locked) the parent in this transaction. Returns the variations whose shown status changed.
 */
export async function rederiveChildren(tx: Tx, parentId: string): Promise<StatusChange[]> {
  const parentStatus = await lockProductStatus(tx, parentId)
  await tx.$queryRaw(Prisma.sql`SELECT id FROM "products" WHERE "parentId" = ${parentId} ORDER BY id FOR NO KEY UPDATE`)
  const children = await tx.product.findMany({ where: { parentId }, select: STATUS_SELECT, orderBy: { id: 'asc' } })
  return writeEffective(tx, children, () => parentStatus)
}

/** Lock products and, first, their parents. For a writer about to change the status of several rows at once. */
export async function lockStatusFamilies(tx: Tx, ids: readonly string[]): Promise<void> {
  const rows = await tx.product.findMany({ where: { id: { in: [...ids] } }, select: { id: true, parentId: true } })
  await lockRows(tx, [...new Set(rows.map((row) => row.parentId ?? row.id))].sort())
  await lockRows(tx, rows.filter((row) => row.parentId).map((row) => row.id).sort())
}

/**
 * The categories of the named products, their parents and their variations: what a change of their status can take a foreign-key lock on, because a
 * row updated twice in one transaction has its category checked again. Lock them (`lockTargetCategories`) BEFORE any product row: taken after, the
 * change deadlocks with the deletion of the category, which locks the category first (lib/products/primary-category-link.ts).
 */
export async function statusFamilyCategoryIds(tx: Tx, ids: readonly string[]): Promise<string[]> {
  const rows = await tx.product.findMany({
    where: { OR: [{ id: { in: [...ids] } }, { parentId: { in: [...ids] } }, { variants: { some: { id: { in: [...ids] } } } }] },
    select: { categoryId: true },
  })
  return [...new Set(rows.flatMap((row) => (row.categoryId ? [row.categoryId] : [])))]
}

/**
 * Re-derive the named products (their own status has just been written) and then the variations of any that are parents.
 * `self` holds the named products whose shown status changed, `inherited` the variations that changed with a parent.
 */
export async function rederiveProducts(tx: Tx, ids: readonly string[]): Promise<{ self: StatusChange[]; inherited: StatusChange[] }> {
  await lockStatusFamilies(tx, ids)
  const rows = await tx.product.findMany({ where: { id: { in: [...ids] } }, select: STATUS_SELECT, orderBy: { id: 'asc' } })
  // Parents first: a variation named together with its parent reads the parent's new status.
  const tops = rows.filter((row) => !row.parentId)
  const self = await writeEffective(tx, tops, () => null)
  const children = rows.filter((row) => row.parentId)
  const parents = await tx.product.findMany({
    where: { id: { in: [...new Set(children.map((row) => row.parentId!))] } },
    select: { id: true, lifecycleStatus: true },
  })
  const parentStatus = new Map(parents.map((parent) => [parent.id, parent.lifecycleStatus]))
  self.push(...await writeEffective(tx, children, (row) => parentStatus.get(row.parentId!) ?? null))
  const inherited: StatusChange[] = []
  for (const change of self.filter((entry) => !entry.parentId)) inherited.push(...await rederiveChildren(tx, change.id))
  return { self, inherited }
}

/** Set the own status of several products (deactivate, bulk deactivate). */
export async function setOwnStatus(tx: Tx, ids: readonly string[], own: ProductLifecycleStatus) {
  await lockTargetCategories(tx, await statusFamilyCategoryIds(tx, ids))
  await lockStatusFamilies(tx, ids)
  // `active` follows the SHOWN status; an override keeps the row's shown status, so only the own column moves here.
  await tx.product.updateMany({ where: { id: { in: [...ids] } }, data: { ownLifecycleStatus: own } })
  return rederiveProducts(tx, ids)
}
