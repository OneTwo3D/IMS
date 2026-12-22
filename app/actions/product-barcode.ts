'use server'

import { revalidatePath } from 'next/cache'
import { z } from 'zod'
import { db } from '@/lib/db'
import { PRODUCT_BARCODE_LOCK_NAMESPACE } from '@/lib/db/advisory-locks'
import { logActivity } from '@/lib/activity-log'
import { requirePermission } from '@/lib/auth/server'
import { hasPermission } from '@/lib/permissions'
import { enqueueStockSync, pushProductMetadata } from '@/lib/shopping'
import { isAnyWmsConnectorEnabled, scheduleWmsProductSync } from '@/lib/domain/wms/product-sync-dispatch'
import { uniqueViolationTargetsField } from '@/lib/db/prisma-unique-violation'
import { barcodeVariants, gtinCheck, normaliseScan } from '@/lib/products/scan-code'

export type SetBarcodeResult =
  | { ok: true; barcode: string; warning?: string }
  | { ok: false; code: 'conflict'; message: string; owner: { productId: string; sku: string; name: string } }
  | { ok: false; code: 'refused'; message: string }

const inputSchema = z.object({
  productId: z.string().min(1),
  barcode: z.string().max(100),
  moveFromProductId: z.string().min(1).optional(),
})

const ownerSelect = { id: true, sku: true, name: true, barcode: true } as const

function conflict(owner: { id: string; sku: string; name: string }, code: string): SetBarcodeResult {
  return {
    ok: false,
    code: 'conflict',
    message: `Barcode ${code} already belongs to ${owner.sku} (${owner.name}). Nothing was changed.`,
    owner: { productId: owner.id, sku: owner.sku, name: owner.name },
  }
}

/**
 * Attach a barcode to a product, or move it from the product that holds it (`moveFromProductId` must name that product).
 * Setting the barcode a product already has changes nothing and succeeds, so a repeated request is safe.
 */
export async function setProductBarcode(input: { productId: string; barcode: string; moveFromProductId?: string }): Promise<SetBarcodeResult> {
  const session = await requirePermission('inventory.edit')
  const parsed = inputSchema.safeParse(input)
  if (!parsed.success) return { ok: false, code: 'refused', message: 'Invalid barcode request.' }
  const { productId, moveFromProductId } = parsed.data
  const code = normaliseScan(parsed.data.barcode)
  if (!code) return { ok: false, code: 'refused', message: 'Scan or type a barcode.' }

  const warning = gtinCheck(code) === 'invalid' ? `The check digit of ${code} is wrong. Saved anyway; check the label.` : undefined
  const success: SetBarcodeResult = { ok: true, barcode: code, ...(warning ? { warning } : {}) }

  const holders = () => db.product.findMany({
    where: { barcode: { in: barcodeVariants(code) }, id: { not: productId } },
    select: ownerSelect,
    orderBy: { sku: 'asc' },
  })

  let changed: Array<{ id: string; sku: string; from: string | null; to: string | null }>
  try {
    const outcome = await db.$transaction(async (tx) => {
      // FIRST, before any read: two claims of one code (in either spelling) run one after the other.
      const [lockKey] = barcodeVariants(code).slice().sort()
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(${PRODUCT_BARCODE_LOCK_NAMESPACE}::int4, hashtext(${lockKey})::int4)`
      const product = await tx.product.findUnique({ where: { id: productId }, select: ownerSelect })
      if (!product) return { result: { ok: false, code: 'refused', message: 'Product not found.' } as SetBarcodeResult, changes: [] }
      if (product.barcode === code) return { result: success, changes: [] }
      const owners = await tx.product.findMany({
        where: { barcode: { in: barcodeVariants(code) }, id: { not: productId } },
        select: ownerSelect,
        orderBy: { sku: 'asc' },
      })
      const other = owners.find((owner) => owner.id !== moveFromProductId)
      if (other) return { result: conflict(other, code), changes: [] }
      const changes: Array<{ id: string; sku: string; from: string | null; to: string | null }> = []
      for (const owner of owners) {
        await tx.product.update({ where: { id: owner.id }, data: { barcode: null } })
        changes.push({ id: owner.id, sku: owner.sku, from: owner.barcode, to: null })
      }
      await tx.product.update({ where: { id: productId }, data: { barcode: code } })
      changes.push({ id: productId, sku: product.sku, from: product.barcode, to: code })
      return { result: success, changes }
    })
    if (outcome.changes.length === 0) return outcome.result
    changed = outcome.changes
  } catch (error) {
    // Another product took the same barcode between the read and the write.
    if (uniqueViolationTargetsField(error, 'barcode')) {
      const [owner] = await holders()
      if (owner) return conflict(owner, code)
    }
    throw error
  }

  const wmsPush = hasPermission(session.user.role, 'sync') && await isAnyWmsConnectorEnabled()
  for (const product of changed) {
    await logActivity({
      entityType: 'PRODUCT',
      entityId: product.id,
      action: 'barcode_changed',
      tag: 'inventory',
      description: product.to
        ? `Barcode of ${product.sku} set to ${product.to}${product.from ? ` (was ${product.from})` : ''}`
        : `Barcode ${product.from} removed from ${product.sku}: moved to another product`,
      metadata: { sku: product.sku, from: product.from, to: product.to, productIds: changed.map((c) => c.id) },
    })
    // The same pushes updateProduct makes. Each is best-effort and has its own retry path.
    try {
      await pushProductMetadata(product.id)
    } catch (syncError) {
      console.error(syncError)
    }
    try {
      await enqueueStockSync([product.id], 'IMS_CHANGE')
    } catch (syncError) {
      console.error(syncError)
    }
    if (wmsPush) scheduleWmsProductSync(product.id)
    revalidatePath(`/inventory/${product.id}`)
  }
  revalidatePath('/inventory')
  return success
}
