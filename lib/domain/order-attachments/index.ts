import { stat } from 'node:fs/promises'
import { Prisma } from '@/app/generated/prisma/client'
import { db } from '@/lib/db'
import { hasPermission, type Permission } from '@/lib/permissions'
import { removeOrderAttachmentFiles } from '@/lib/order-attachment-storage'
import { resolveOrderAttachmentFilePath } from '@/lib/upload-storage'
import {
  ORDER_ATTACHMENT_CATEGORIES,
  RECEIVING_ORDER_ATTACHMENT_CATEGORIES,
  isReceivingOrderAttachmentCategory,
  parseOrderAttachmentCategory,
  type OrderAttachmentCategoryValue,
} from '@/lib/order-attachment-types'

/**
 * ORDER ATTACHMENTS: the rows. The bytes are in lib/order-attachment-storage.ts; the HTTP surface is app/api/order-attachments/.
 *
 * Every read and write goes through a (kind, orderId, attachment id) triple, so an attachment id that belongs to another order is simply
 * not found. Nothing here takes a file name from a caller.
 */
export type OrderAttachmentKind = 'purchase' | 'sales'

export const ORDER_ATTACHMENT_PERMISSIONS: Readonly<Record<OrderAttachmentKind, { view: readonly Permission[]; edit: readonly Permission[] }>> = {
  // View is the module's own key. Edit is the key that creates and edits that order type, plus the key the warehouse holds for receiving (purchase)
  // or processing (sales), because packing lists and delivery notes are the warehouse's documents.
  //
  // PURCHASE attachments are gated PER DOCUMENT CATEGORY on top of this: receiving paperwork (packing list, delivery note, certificate) is open to
  // anyone with the keys above, while priced documents (supplier quote, pro-forma, OTHER, anything unknown) also need `inventory.prices`, the key that
  // hides purchase prices from Warehouse and Read-only. See canAccessOrderAttachmentCategory.
  purchase: { view: ['purchasing'], edit: ['purchasing.create', 'purchasing.receive'] },
  sales: { view: ['sales'], edit: ['sales.create', 'sales.process'] },
}

export { ORDER_ATTACHMENT_CATEGORIES, RECEIVING_ORDER_ATTACHMENT_CATEGORIES, parseOrderAttachmentCategory, isReceivingOrderAttachmentCategory }
export type { OrderAttachmentCategoryValue }

/** May this role open the attachments card of this order type at all (for a purchase order it then sees only the categories it may access). */
export function canViewOrderAttachments(role: string, kind: OrderAttachmentKind): boolean {
  return ORDER_ATTACHMENT_PERMISSIONS[kind].view.every((permission) => hasPermission(role, permission))
}

export function canEditOrderAttachments(role: string, kind: OrderAttachmentKind): boolean {
  return canViewOrderAttachments(role, kind) && ORDER_ATTACHMENT_PERMISSIONS[kind].edit.some((permission) => hasPermission(role, permission))
}

/**
 * May this role see, download, upload or delete an attachment of this category. Sales attachments carry no category gate. For a purchase order:
 * receiving paperwork yes; anything else (including an absent or unknown category) only with `inventory.prices`.
 */
export function canAccessOrderAttachmentCategory(role: string, kind: OrderAttachmentKind, category: unknown): boolean {
  if (kind === 'sales') return true
  return isReceivingOrderAttachmentCategory(category) || hasPermission(role, 'inventory.prices')
}

/** The categories a purchase-order list may show this role, or null for no restriction (sales, or a role holding `inventory.prices`). */
export function visibleOrderAttachmentCategories(role: string, kind: OrderAttachmentKind): readonly OrderAttachmentCategoryValue[] | null {
  if (kind === 'sales' || hasPermission(role, 'inventory.prices')) return null
  return RECEIVING_ORDER_ATTACHMENT_CATEGORIES
}

/** The categories this role may choose on upload (empty for sales: no category is chosen there). */
export function uploadableOrderAttachmentCategories(role: string, kind: OrderAttachmentKind): readonly OrderAttachmentCategoryValue[] {
  if (kind === 'sales') return []
  return ORDER_ATTACHMENT_CATEGORIES.filter((c) => canAccessOrderAttachmentCategory(role, kind, c))
}

export type OrderAttachmentView = {
  id: string
  originalFilename: string
  mimeType: string
  byteSize: number
  uploadedAt: string
  uploadedByName: string | null
  category: OrderAttachmentCategoryValue
}

function parentWhere(kind: OrderAttachmentKind, orderId: string): Prisma.OrderAttachmentWhereInput {
  return kind === 'purchase' ? { purchaseOrderId: orderId } : { salesOrderId: orderId }
}

/** Live (not deleted) attachments of one order, newest first. */
export async function listOrderAttachments(kind: OrderAttachmentKind, orderId: string, options: { categories?: readonly OrderAttachmentCategoryValue[] | null } = {}): Promise<OrderAttachmentView[]> {
  const rows = await db.orderAttachment.findMany({
    where: { ...parentWhere(kind, orderId), deletedAt: null, ...(options.categories ? { category: { in: [...options.categories] } } : {}) },
    orderBy: [{ uploadedAt: 'desc' }, { id: 'desc' }],
    select: { id: true, originalFilename: true, mimeType: true, byteSize: true, uploadedAt: true, uploadedByUserId: true, category: true },
  })
  const userIds = [...new Set(rows.map((r) => r.uploadedByUserId))]
  const users = userIds.length > 0 ? await db.user.findMany({ where: { id: { in: userIds } }, select: { id: true, name: true } }) : []
  const names = new Map(users.map((u) => [u.id, u.name]))
  return rows.map((r) => ({
    id: r.id,
    originalFilename: r.originalFilename,
    mimeType: r.mimeType,
    byteSize: r.byteSize,
    uploadedAt: r.uploadedAt.toISOString(),
    uploadedByName: names.get(r.uploadedByUserId) ?? null,
    category: r.category,
  }))
}

export type CreateOrderAttachmentInput = {
  kind: OrderAttachmentKind
  orderId: string
  storedName: string
  originalFilename: string
  mimeType: string
  byteSize: number
  sha256: string
  uploadedByUserId: string
  /** Purchase orders only; a sales attachment is stored as OTHER whatever is passed. */
  category?: OrderAttachmentCategoryValue
}

export type CreateOrderAttachmentResult =
  | { ok: true; id: string }
  | { ok: false; reason: 'ORDER_NOT_FOUND' | 'ORDER_ERASED' | 'RESERVATION_LOST' }

/**
 * Insert the row UNDER A SHARED LOCK ON THE ORDER ROW. A personal-data erasure locks the order FOR UPDATE and sets erasedAt, then deletes its
 * attachments; taking FOR SHARE here makes an upload either wholly before the erasure (and is then deleted by it) or wholly after it (and is
 * then refused), never interleaved, so an erased order cannot acquire a new file.
 */
export async function createOrderAttachment(input: CreateOrderAttachmentInput): Promise<CreateOrderAttachmentResult> {
  return db.$transaction(async (tx): Promise<CreateOrderAttachmentResult> => {
    if (input.kind === 'sales') {
      const locked = await tx.$queryRaw<Array<{ erasedAt: Date | null }>>`SELECT "erasedAt" FROM "sales_orders" WHERE id = ${input.orderId} FOR SHARE`
      if (locked.length === 0) return { ok: false, reason: 'ORDER_NOT_FOUND' }
      if (locked[0]!.erasedAt) return { ok: false, reason: 'ORDER_ERASED' }
    } else {
      const locked = await tx.$queryRaw<Array<{ id: string }>>`SELECT id FROM "purchase_orders" WHERE id = ${input.orderId} FOR SHARE`
      if (locked.length === 0) return { ok: false, reason: 'ORDER_NOT_FOUND' }
    }
    // CLAIM THE RESERVATION ATOMICALLY AGAINST THE DRAIN: lock its row first. The drain holds this same row lock (FOR UPDATE SKIP LOCKED) from its claim check
    // through the unlink and the delete, so either it runs wholly before this (the reservation is gone and the upload is refused: the file may already be
    // unlinked) or wholly after the commit (it then finds the row naming the file and leaves it alone). Never a row pointing at an unlinked file.
    const reservation = await tx.$queryRaw<Array<{ stored_name: string }>>`SELECT stored_name FROM "order_attachment_file_deletions" WHERE stored_name = ${input.storedName} FOR UPDATE`
    if (reservation.length === 0) return { ok: false, reason: 'RESERVATION_LOST' }
    // The reservation exists, but a drain whose transaction rolled back AFTER it unlinked the file leaves the entry and no file: never commit a row for a missing file.
    const filePath = resolveOrderAttachmentFilePath(input.storedName)
    if (!filePath || !(await stat(filePath).then((st) => st.isFile(), () => false))) return { ok: false, reason: 'RESERVATION_LOST' }
    const row = await tx.orderAttachment.create({
      data: {
        ...(input.kind === 'purchase' ? { purchaseOrderId: input.orderId } : { salesOrderId: input.orderId }),
        storedName: input.storedName,
        originalFilename: input.originalFilename,
        mimeType: input.mimeType,
        byteSize: input.byteSize,
        sha256: input.sha256,
        uploadedByUserId: input.uploadedByUserId,
        category: input.kind === 'purchase' ? (input.category ?? 'OTHER') : 'OTHER',
      },
      select: { id: true },
    })
    // The row now names the file: the upload's reservation is released in the SAME transaction, so the file is either claimed by this row or still reserved.
    await tx.orderAttachmentFileDeletion.deleteMany({ where: { storedName: input.storedName } })
    return { ok: true, id: row.id }
  })
}

export type OrderAttachmentFile = { id: string; storedName: string; originalFilename: string; mimeType: string; byteSize: number; category: OrderAttachmentCategoryValue }

/** One live attachment of THIS order, or null (another order's id, a deleted row and an unknown id are all the same answer). */
export async function findOrderAttachment(kind: OrderAttachmentKind, orderId: string, id: string): Promise<OrderAttachmentFile | null> {
  return db.orderAttachment.findFirst({
    where: { id, ...parentWhere(kind, orderId), deletedAt: null },
    select: { id: true, storedName: true, originalFilename: true, mimeType: true, byteSize: true, category: true },
  })
}

/**
 * Soft-delete one live attachment of this order. Conditional on deletedAt IS NULL, so two deletes cannot both claim it. Returns the stored name
 * so the caller can remove the file, or null when there was nothing to delete.
 */
export async function softDeleteOrderAttachment(kind: OrderAttachmentKind, orderId: string, id: string, now: Date = new Date()): Promise<{ storedName: string; mimeType: string; byteSize: number } | null> {
  return db.$transaction(async (tx) => {
    const row = await tx.orderAttachment.findFirst({
      where: { id, ...parentWhere(kind, orderId), deletedAt: null },
      select: { storedName: true, mimeType: true, byteSize: true },
    })
    if (!row) return null
    const claimed = await tx.orderAttachment.updateMany({ where: { id, deletedAt: null }, data: { deletedAt: now } })
    return claimed.count === 1 ? row : null
  })
}

/**
 * Rows of sales orders in a transaction that is already erasing them: deleted outright (live and soft-deleted alike), and THE FILES OWED A DELETION ARE RECORDED IN
 * THE SAME TRANSACTION (order_attachment_file_deletions). A file cannot be rolled back, so it is removed after the commit by drainOrderAttachmentFileDeletions; because
 * the obligation commits with the row deletion, a crash or a failed unlink leaves a queue entry that a later drain retries, never a customer file nobody points at.
 * Returns the stored names.
 */
export async function deleteSalesOrderAttachmentsInTx(tx: Prisma.TransactionClient, orderIds: string[]): Promise<string[]> {
  const rows = await tx.orderAttachment.findMany({ where: { salesOrderId: { in: orderIds } }, select: { id: true, storedName: true } })
  if (rows.length === 0) return []
  await tx.orderAttachment.deleteMany({ where: { id: { in: rows.map((r) => r.id) } } })
  await tx.orderAttachmentFileDeletion.createMany({ data: rows.map((r) => ({ storedName: r.storedName })), skipDuplicates: true })
  return rows.map((r) => r.storedName)
}

/** How long an upload's reservation stays in the future (the file is in flight until then); past it the drain treats the file as abandoned. */
export const UPLOAD_RESERVATION_MS = 15 * 60 * 1000

/**
 * RESERVE A FILE NAME BEFORE THE FILE IS WRITTEN (upload step 1). The entry is due UPLOAD_RESERVATION_MS ahead, so a concurrent drain leaves the in-flight file alone;
 * createOrderAttachment deletes it when the row commits. If the upload is rejected or the process dies, the entry survives and becomes due: the file is never
 * untracked, however an erasure or a crash interleaves with the upload.
 */
export async function reserveOrderAttachmentFile(storedName: string): Promise<void> {
  // queued_at is TIMESTAMP(3) WITHOUT time zone holding UTC wall time, stamped from the DATABASE clock so the drain's due-check compares one clock to itself.
  await db.$executeRaw`INSERT INTO "order_attachment_file_deletions" (stored_name, queued_at) VALUES (${storedName}, (clock_timestamp() AT TIME ZONE 'UTC') + make_interval(secs => ${UPLOAD_RESERVATION_MS / 1000}))`
}

/** A reserved upload that did not become a row: make its entry due now and drain, so the file (if it was written) goes at once. */
export async function releaseReservedOrderAttachmentFile(storedName: string): Promise<{ removed: number; failed: string[] }> {
  await db.$executeRaw`UPDATE "order_attachment_file_deletions" SET queued_at = clock_timestamp() AT TIME ZONE 'UTC' WHERE stored_name = ${storedName}`
  return drainOrderAttachmentFileDeletions()
}

/**
 * Queue the files of every attachment row about to be deleted with its orders (the reset), inside the transaction that deletes them. `scope` picks the order type
 * whose rows go in that transaction.
 */
export async function queueOrderAttachmentFilesInTx(tx: Prisma.TransactionClient, scope: 'sales' | 'purchase'): Promise<number> {
  // LOCK THE ORDERS BEFORE READING THE ROWS. An upload takes its order FOR SHARE and commits its row under it; taking FOR UPDATE on every order first waits out any upload
  // in flight, and from then on a new upload blocks (and, once this transaction deletes the order, is refused as ORDER_NOT_FOUND). The read below therefore sees every row
  // the order delete will cascade, so each deleted attachment row has its file queued.
  if (scope === 'sales') await tx.$queryRaw`SELECT id FROM "sales_orders" FOR UPDATE`
  else await tx.$queryRaw`SELECT id FROM "purchase_orders" FOR UPDATE`
  const rows = await tx.orderAttachment.findMany({ where: scope === 'sales' ? { salesOrderId: { not: null } } : { purchaseOrderId: { not: null } }, select: { storedName: true } })
  if (rows.length === 0) return 0
  await tx.orderAttachmentFileDeletion.createMany({ data: rows.map((r) => ({ storedName: r.storedName })), skipDuplicates: true })
  return rows.length
}

/**
 * Remove the files in the deletion queue, oldest first, and clear each entry only after its file is gone (already gone counts). A file that cannot be removed keeps
 * its entry (attempts raised) for the next drain. Safe to run concurrently (unlink and the entry delete are both idempotent). Returns what it removed and the names still owed.
 */
export async function drainOrderAttachmentFileDeletions(limit = 500): Promise<{ removed: number; failed: string[]; settled?: number }> {
  // ONE TRANSACTION holding a row lock on every entry it handles. Due-ness uses the database clock (clock_timestamp() AT TIME ZONE 'UTC', the column being UTC wall time without a zone, and not an app instance's clock), and an entry is only taken
  // if it is still there and unlocked (SKIP LOCKED: an upload mid-claim keeps its reservation). Before any unlink it re-checks that no attachment row (live or soft-deleted)
  // names the file; a claimed name is not unlinked, its stale entry is just dropped. An upload claiming a reservation locks the same row, so it cannot interleave.
  return db.$transaction(
    async (tx) => {
      const due = await tx.$queryRaw<Array<{ stored_name: string }>>`
        SELECT stored_name FROM "order_attachment_file_deletions" WHERE queued_at <= (clock_timestamp() AT TIME ZONE 'UTC') ORDER BY queued_at ASC LIMIT ${limit} FOR UPDATE SKIP LOCKED`
      if (due.length === 0) return { removed: 0, failed: [] as string[], settled: 0 }
      const dueNames = due.map((q) => q.stored_name)
      const claimed = new Set((await tx.orderAttachment.findMany({ where: { storedName: { in: dueNames } }, select: { storedName: true } })).map((r) => r.storedName))
      const names = dueNames.filter((n) => !claimed.has(n))
      const result = names.length > 0 ? await removeOrderAttachmentFiles(names) : { removed: 0, failed: [] as string[] }
      const failed = new Set(result.failed)
      const done = dueNames.filter((n) => !failed.has(n))
      if (done.length > 0) await tx.orderAttachmentFileDeletion.deleteMany({ where: { storedName: { in: done } } })
      if (failed.size > 0) await tx.orderAttachmentFileDeletion.updateMany({ where: { storedName: { in: [...failed] } }, data: { attempts: { increment: 1 } } })
      return { removed: result.removed, failed: [...failed], settled: done.length }
    },
    { timeout: 600_000, maxWait: 30_000 },
  )
}

/**
 * Drain EVERYTHING due, in bounded batches (one short transaction each), so a large queue (the reset) never rides one long transaction. Stops when a batch settles
 * nothing (empty, or only entries whose unlink keeps failing).
 */
export async function drainAllDueOrderAttachmentFileDeletions(batch = 500): Promise<{ removed: number; failed: string[] }> {
  let removed = 0
  const failed = new Set<string>()
  for (;;) {
    const r = await drainOrderAttachmentFileDeletions(batch)
    removed += r.removed
    for (const f of r.failed) failed.add(f)
    if (!r.settled) break
  }
  return { removed, failed: [...failed] }
}
